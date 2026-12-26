import { z } from 'zod'
import { modelError } from './agent-auth.ts'
import { responseEvents } from './response-events.ts'
import type { ActivityLog, FinishActivity } from './chat-activity.ts'

export const moods = ['idle', 'happy', 'thinking', 'concerned', 'celebrate', 'working'] as const
const moodLabels = {
  idle: '待命',
  happy: '开心',
  thinking: '思考',
  concerned: '关注',
  celebrate: '庆祝',
  working: '工作',
}
const moodPayload = z.object({ mood: z.enum(moods) }).strict()

const id = z.string().min(1).max(256)
const startedCall = z.object({
  type: z.literal('function_call'),
  namespace: z.literal('mybrain').optional(),
  name: z.string().min(1).max(64),
  id: id.optional(),
  call_id: id.optional(),
})
const functionCall = startedCall.extend({
  arguments: z.string().max(24_000),
  status: z.literal('completed').optional(),
})
type Call = z.infer<typeof functionCall>
type Started = z.infer<typeof startedCall>

const encrypted = z.object({
  type: z.literal('reasoning'),
  id: id.optional(),
  encrypted_content: z.string().min(1).max(1_000_000),
})
const assistant = z.object({
  type: z.literal('message'),
  role: z.literal('assistant'),
  phase: z.enum(['commentary', 'final_answer']).nullish(),
  id: id.optional(),
  content: z.array(z.object({ type: z.literal('output_text'), text: z.string() })),
})
type ReplyItem = { type: string; [key: string]: unknown }

function malformed(): never {
  throw Error('ChatGPT 工具调用不完整或不一致，请重试。')
}
function matches(first: Started, final: Call) {
  return (
    first.name === final.name &&
    (first.call_id === undefined || first.call_id === final.call_id) &&
    (first.id === undefined || first.id === final.id)
  )
}

function parseCall(item: unknown): Call {
  const parsed = functionCall.safeParse(item)
  if (!parsed.success || (!parsed.data.call_id && parsed.data.name !== 'set_mood')) malformed()
  return parsed.data
}

// Keep only the opaque continuation and the assistant's public text. Never
// copy upstream reasoning text, summaries, annotations or arbitrary roles.
function replayItem(item: unknown): ReplyItem | undefined {
  const reasoning = encrypted.safeParse(item)
  if (reasoning.success) return { ...reasoning.data, summary: [] }
  const answer = assistant.safeParse(item)
  if (answer.success)
    return { ...answer.data, content: answer.data.content.map((c) => ({ ...c, annotations: [] })) }
}

export type Advertised = Map<string, string>
type Pending = { call: Call; finish: FinishActivity }
type StartedItem = { call: Started; finish: FinishActivity }

function argumentsFor(call: Call) {
  try {
    const parsed: unknown = JSON.parse(call.arguments)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // The error message could quote sensitive tool parameters.
  }
}

export async function streamReply(
  response: Response,
  activity: ActivityLog,
  thinking: FinishActivity,
  names: Advertised,
  used: Set<string>,
  remaining: number,
  delta?: (text: string) => void,
  onMood?: (mood: string) => void,
) {
  if (!response.ok) throw modelError(response.status)
  let done = false,
    mood = '',
    final = false
  const workbench = names.size > 0
  const started = new Map<number, StartedItem>()
  const seen = new Set<string>()
  const buffered: string[] = []
  const calls: (Pending & { index: number })[] = []
  const streamed: { item: ReplyItem; index: number }[] = []
  let completed: unknown[] | undefined
  const start = (name: string) =>
    activity.start({
      kind: 'tool',
      tool: 'mybrain.' + name,
      label: name === 'set_mood' ? '调整白龙表情' : names.get(name)!,
      detail:
        name === 'set_mood'
          ? '正在检查表情参数'
          : name === 'web_search'
            ? '正在核查公开资料'
            : '正在核对工具请求',
    })
  function record(call: Call, finish?: FinishActivity, index = calls.length) {
    if (call.name === 'set_mood' ? !onMood : !names.has(call.name)) malformed()
    if (call.call_id) {
      if (seen.has(call.call_id) || used.has(call.call_id)) malformed()
      seen.add(call.call_id)
    }
    if (calls.length >= 32) malformed()
    calls.push({ call, finish: finish ?? start(call.name), index })
  }
  for await (const event of responseEvents(response)) {
    if (
      event.type === 'response.output_item.added' &&
      event.item?.type === 'message' &&
      event.item.role === 'assistant' &&
      event.item.phase === 'final_answer'
    ) {
      if (workbench && !final) buffered.length = 0
      final = true
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      if (!workbench || final) {
        if (event.delta.trim()) thinking('done', '已开始生成回复')
        delta?.(event.delta)
      }
      buffered.push(event.delta)
    }
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item = event.item
      if (item?.type === 'function_call') {
        // Dream and the legacy expression-only path cannot execute workbench actions.
        if (!workbench && (!onMood || item.name !== 'set_mood')) continue
        const parsed = startedCall.safeParse(item)
        if (!parsed.success) malformed()
        const call = parsed.data
        if (call.name === 'set_mood' ? !onMood : !names.has(call.name)) malformed()
        const index = event.output_index ?? 0
        if (!Number.isSafeInteger(index) || index < 0) malformed()
        if (event.type === 'response.output_item.added') {
          if (started.has(index) || started.size >= 32) malformed()
          started.set(index, { call, finish: start(call.name) })
        } else {
          const completedCall = parseCall(item)
          const begin = started.get(index)
          if (begin && !matches(begin.call, completedCall)) malformed()
          started.delete(index)
          record(completedCall, begin?.finish, event.output_index)
          if (completedCall.call_id)
            streamed.push({ item: completedCall, index: event.output_index ?? streamed.length })
        }
      } else if (workbench && event.type === 'response.output_item.done') {
        const replay = replayItem(item)
        if (replay) streamed.push({ item: replay, index: event.output_index ?? streamed.length })
      }
    }
    if (event.type === 'response.completed') {
      if (event.response?.status !== undefined && event.response.status !== 'completed') malformed()
      if (event.response?.output !== undefined) {
        if (!Array.isArray(event.response.output)) malformed()
        completed = event.response.output
      }
      done = true
      break
    }
    if (['response.failed', 'response.incomplete', 'error'].includes(event.type))
      throw new Error('ChatGPT 未完成响应，请检查用量与模型权限')
  }
  if (!done) throw new Error('ChatGPT 响应中断，请重试')
  if (started.size) malformed()

  // Parallel calls can finish out of order. Use the model's output order
  // both for budget admission and for the stateless replay.
  calls.sort((a, b) => a.index - b.index)
  let replay = streamed.sort((a, b) => a.index - b.index).map((entry) => entry.item)
  // Some providers only include the complete items on response.completed.
  // When both representations exist, require them to agree before any effect.
  // The subscription endpoint can send all items separately followed by
  // response.completed with output: []. Only compare a populated snapshot.
  if (workbench && completed?.length) {
    replay = []
    const fromStream = calls.length > 0
    let index = 0
    for (const item of completed) {
      if (item && typeof item === 'object' && 'type' in item && item.type === 'function_call') {
        const call = parseCall(item)
        if (!fromStream) record(call)
        const prior = calls[index++]?.call
        if (
          !prior ||
          !matches(prior, call) ||
          prior.arguments !== call.arguments ||
          prior.call_id !== call.call_id
        )
          malformed()
        if (call.call_id) replay.push(call)
      } else {
        const entry = replayItem(item)
        if (entry) replay.push(entry)
      }
    }
    if (index !== calls.length) malformed()
  }
  const hasActions = calls.some((c) => c.call.name !== 'set_mood')
  if (final && hasActions) malformed()
  for (const callId of seen) used.add(callId)

  // Reserve slots in model order, including expressions. Even a declined
  // parallel call needs a matching output for the tool-free continuation.
  const actions: (Pending & { args: object })[] = []
  const outputs = new Map<string, unknown>()
  for (const { call, finish } of calls) {
    const args = argumentsFor(call)
    if (!remaining || !args) {
      const error = remaining
        ? '参数必须是有效的 JSON 对象。该调用未执行。'
        : '本轮工具调用额度已用完，该调用未执行。'
      finish('error', error)
      if (call.call_id) outputs.set(call.call_id, { error })
      continue
    }
    if (call.name !== 'set_mood') {
      remaining--
      actions.push({ call, finish, args })
      continue
    }
    const valid = moodPayload.safeParse(args)
    if (valid.success) {
      remaining--
      mood = valid.data.mood
      onMood?.(mood)
      finish('done', '已切换为「' + moodLabels[valid.data.mood] + '」')
    } else finish('error', '表情参数无效')
    if (call.call_id) outputs.set(call.call_id, { ok: valid.success })
  }
  let result = buffered.join('')
  if (hasActions) thinking('done', '已核对工具请求')
  else {
    if (!result && completed) {
      const responses = completed.map((v) => assistant.safeParse(v))
      const answer = responses.findLast((r) => r.success && r.data.phase !== 'commentary')
      if (answer?.success) {
        result = answer.data.content.map((c) => c.text).join('')
        if (result) delta?.(result)
      }
    }
    if (mood || result.trim()) thinking('done', mood ? '已收到表情指令' : '已收到回复')
    if (workbench && !final) for (const chunk of buffered) delta?.(chunk)
  }
  return { result, mood, hasActions, actions, replay, outputs, remaining }
}
