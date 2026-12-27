import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  renameSync,
  existsSync,
  rmSync,
  statSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
  copyFileSync,
} from 'node:fs'
import TOML from '@iarna/toml'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SignJWT, generateKeyPair, exportJWK } from 'jose'
import { chat, connected, discard, execute } from '../server/agent.ts'
import { hostTools } from '../server/host-toolchain.ts'
import { codexTurn } from '../server/agent-codex.ts'
import { beginLogin, logout, accessToken } from '../server/agent-auth.ts'
import { all, defaults, openSpace, saveSettings, write } from '../server/db.ts'
import { chatTools } from '../server/chat-tools.ts'
import { previewGit } from '../server/task-git.ts'
import { act, details, propose, runNext } from '../server/tasks.ts'
import type { AgentRequest, Repo, Run, Space } from '../server/contracts.ts'
import type { Activity } from '../server/chat-activity.ts'

let root: string, ctx: Space, repo: Repo, run: Run
const scope = 'offline_access resource.invoke chatgpt.tokens.use.direct'
const key = 'mock-subscription-do-not-log'
const messages = [{ role: 'user', text: '分析近期进展' }] as const
function credentials(expires = Date.now() + 1_200_000) {
  writeFileSync(
    join(ctx.dir, 'credentials', 'siwc.json'),
    JSON.stringify({
      sub: 'tester',
      clientId: 'oaiapp_demo',
      tokens: { access: key, refresh: 'mock-refresh', scopes: scope.split(' '), expires },
    }),
  )
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-test-'))
  // Even the opt-in real CLI test must never load the developer's Codex
  // configuration, credentials, extensions or session history.
  vi.stubEnv('HOME', join(root, 'user'))
  vi.stubEnv('CODEX_HOME', undefined)
  mkdirSync(join(root, 'user', '.codex'), { recursive: true })
  ctx = openSpace('work', root)
  repo = { id: 'repo', projectId: 'project', slug: 'demo/test', path: join(root, 'source') }
  run = {
    id: 'run-1',
    repoId: repo.id,
    projectId: repo.projectId,
    issueId: 'issue',
    status: 'running',
    threadId: null,
    worktree: null,
    title: 'modify',
    goal: 'modify',
    acceptance: 'test',
    diff: '',
    summary: '',
    createdAt: 0,
    updatedAt: 0,
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  ctx.db.close()
  rmSync(root, { force: true, recursive: true })
})

it('performs loopback OAuth with PKCE, validated identity, scoped private registration and revocation', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const issuer = 'https://auth.openai.com'
  const clientId = 'oaiapp_test'
  let url: URL
  const mock = vi.fn(async (address: string, options: RequestInit) => {
    const params = options.body as URLSearchParams
    switch (String(address)) {
      case issuer + '/api/accounts/oauth/token': {
        expect(params.get('client_id')).toEqual(clientId)
        expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toEqual(
          url.searchParams.get('code_challenge'),
        )
        const jwt = await new SignJWT({ nonce: url.searchParams.get('nonce') })
          .setProtectedHeader({ alg: 'RS256' })
          .setAudience(clientId)
          .setIssuer(issuer)
          .setExpirationTime('5m')
          .setSubject('test-user')
          .sign(privateKey)
        return Response.json({
          id_token: jwt,
          scope,
          access_token: key,
          refresh_token: 'refresh',
          expires_in: 3600,
        })
      }
      case issuer + '/.well-known/openid-configuration':
        return Response.json({
          issuer,
          jwks_uri: issuer + '/jwks',
          revocation_endpoint: issuer + '/revoke',
        })
      case issuer + '/jwks':
        return Response.json({ keys: [await exportJWK(publicKey)] })
      case issuer + '/revoke':
        expect(params.get('token')).toBe('refresh')
        return new Response('')
      default:
        throw Error('Unexpected request')
    }
  })
  vi.stubGlobal('fetch', mock)
  const redirect = 'http://127.0.0.1:4317/auth/callback'
  const attempt = beginLogin(ctx, redirect)
  url = new URL(attempt.url)
  expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client')
  expect(url.searchParams.get('redirect_uri')).toBe(redirect)
  const callback = new URLSearchParams({
    code: 'code',
    state: url.searchParams.get('state')!,
    client_id: clientId,
  })
  await attempt.complete(callback, () => true)
  expect(connected(ctx)).toBe(true)
  expect(statSync(join(ctx.dir, 'credentials', 'siwc.json')).mode & 0o777).toBe(0o600)
  expect(await logout(ctx)).toBe(true)
  expect(connected(ctx)).toBe(false)
})

it('serializes refresh and preserves replacement token across concurrent callers', async () => {
  credentials(1)
  const send = vi.fn(async () =>
    Response.json({ scope, access_token: 'new', refresh_token: 'rotated', expires_in: 3600 }),
  )
  vi.stubGlobal('fetch', send)
  expect(await Promise.all([accessToken(ctx), accessToken(ctx)])).toEqual(['new', 'new'])
  expect(send).toHaveBeenCalledTimes(1)
  expect(readFileSync(join(ctx.dir, 'credentials', 'siwc.json'), 'utf8')).toContain('rotated')
})

function stream(...events: object[]) {
  return new Response(
    events.map((x) => 'event: response\r\ndata: ' + JSON.stringify(x) + '\r\n\r\n').join(''),
  )
}
const complete = { type: 'response.completed' }
const text = (delta: string) => ({ type: 'response.output_text.delta', delta })
const expression = (mood: string) => ({
  type: 'response.output_item.done',
  item: {
    namespace: 'mybrain',
    type: 'function_call',
    name: 'set_mood',
    arguments: JSON.stringify({ mood }),
  },
})
it('streams assistant deltas and dispatches only completed, valid mood calls', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        models: [
          { visibility: 'hide', slug: 'hidden' },
          { visibility: 'list', slug: 'visible' },
        ],
      }),
    )
    .mockResolvedValueOnce(stream(expression('bad'), text('从'), expression('happy'), text('前'), complete))
  vi.stubGlobal('fetch', send)
  const delta = vi.fn(),
    mood = vi.fn()
  expect(await chat(ctx, '', 'instructions', [...messages], delta, mood)).toBe('从前')
  expect(delta.mock.calls).toEqual([['从'], ['前']])
  expect(mood.mock.calls).toEqual([['happy']])
  const [url, init] = send.mock.calls[1]
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(init.headers.Authorization).toBe('Bearer ' + key)
  expect(JSON.parse(init.body)).toMatchObject({
    model: 'visible',
    stream: true,
    store: false,
    tools: [{ type: 'namespace', name: 'mybrain', tools: [{ name: 'set_mood' }] }],
  })
})

it('publishes only bounded application activity while streaming, including tool duration and rejected calls', async () => {
  credentials()
  const updates: Activity[][] = []
  const start = {
    type: 'response.output_item.added',
    item: { type: 'function_call', name: 'set_mood', namespace: 'mybrain' },
  }
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        stream(
          { type: 'response.reasoning_text.delta', delta: 'sensitive-data' },
          { type: 'response.reasoning_summary_text.delta', delta: 'sensitive-data' },
          { type: 'response.output_item.done', item: { type: 'reasoning', summary: 'sensitive-data' } },
          { type: 'response.output_item.added', item: { type: 'function_call', name: 'sensitive-data' } },
          start,
          expression('sensitive-data'),
          start,
          expression('happy'),
          text('回复'),
          complete,
        ),
      ),
  )
  const mood = vi.fn()
  expect(
    await chat(ctx, 'demo', 'secret instructions', [...messages], undefined, mood, (a) => updates.push(a)),
  ).toBe('回复')
  expect(mood.mock.calls).toEqual([['happy']])
  expect(updates[0]).toMatchObject([{ kind: 'thinking', status: 'running' }])
  expect(updates[1].at(-1)).toMatchObject({ tool: 'mybrain.set_mood', status: 'running' })
  expect(updates.at(-1)).toMatchObject([
    { kind: 'thinking', status: 'done' },
    { kind: 'tool', status: 'error' },
    { kind: 'tool', status: 'done', detail: expect.stringContaining('开心') },
  ])
  for (const step of updates.at(-1)!) expect(step.endedAt!).toBeGreaterThanOrEqual(step.startedAt)
  expect(JSON.stringify(updates)).not.toMatch(
    /sensitive-data|secret instructions|分析近期进展|mock-subscription/,
  )
})
it('marks all outstanding operations failed on a malformed stream without revealing event payloads', async () => {
  credentials()
  const events: Activity[][] = []
  const init = { type: 'response.output_item.added', item: { type: 'function_call', name: 'set_mood' } }
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response('data: ' + JSON.stringify(init) + '\n\ndata: secret-payload-not-json\n\n'),
      ),
  )
  await expect(
    chat(ctx, 'demo', '', [...messages], undefined, vi.fn(), (a) => events.push(a)),
  ).rejects.toThrow('数据流格式异常')
  expect(events.at(-1)).toMatchObject([{ status: 'error' }, { status: 'error' }])
  expect(JSON.stringify(events)).not.toContain('secret-payload')
})
it('requests at most one tool-free followup for an expression-only response', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(expression('concerned'), complete))
    .mockResolvedValueOnce(stream(text('稍后核对。'), complete))
  vi.stubGlobal('fetch', send)
  expect(await chat(ctx, 'example', '', [...messages], undefined, vi.fn())).toBe('稍后核对。')
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.parse(send.mock.calls[1][1].body).tools).toBeUndefined()
})

const memoSummary = '演示应用 PR #42 正在调整，书签已同步。'

const definitions = ['lookup_project', 'save_memo'].map((name) => ({
  type: 'function' as const,
  name,
  label: name === 'save_memo' ? '保存备忘' : '查看项目',
  description: '测试工具',
  strict: true,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['summary'],
    properties: { summary: { type: 'string' } },
  },
}))
function toolCall(name = 'save_memo', call_id = 'call_1', args: unknown = { summary: memoSummary }) {
  return {
    type: 'response.output_item.done',
    item: {
      namespace: 'mybrain',
      type: 'function_call',
      name,
      call_id,
      arguments: JSON.stringify(args),
    },
  }
}
it('can look up a project then propose a memo using only completed calls, returning results under the original call ids', async () => {
  credentials()
  const lookup = toolCall('lookup_project', 'call_project', { summary: '项目甲' })
  const note = toolCall()
  const moodCall = toolCall('set_mood', 'call_mood', { mood: 'happy' })
  const thought = {
    type: 'reasoning',
    id: 'rs_01',
    encrypted_content: 'opaque-continuation',
    summary: ['do-not-expose'],
    content: ['do-not-expose'],
  }
  const preface = {
    type: 'message',
    role: 'assistant',
    phase: 'commentary',
    content: [{ type: 'output_text', text: '我会查找项目。' }],
  }
  const first = stream(
    { type: 'response.output_item.done', item: thought },
    { type: 'response.output_item.done', item: preface },
    { ...lookup, type: 'response.output_item.added' },
    lookup,
    { ...complete, response: { status: 'completed', output: [thought, preface, lookup.item] } },
  )
  const send = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(stream(text('已经提交'), moodCall, note, complete))
    .mockResolvedValueOnce(stream(text('待确认。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ projectId: 'p1' })
    .mockResolvedValueOnce({ state: 'pending' })
  const delta = vi.fn(),
    mood = vi.fn()
  const steps: Activity[][] = []
  const answer = await chat(ctx, 'demo', '', [...messages], delta, mood, (s) => steps.push(s), {
    definitions,
    invoke,
  })
  expect(answer).toBe('待确认。')
  expect(delta.mock.calls).toEqual([['待确认。']])
  expect(mood.mock.calls).toEqual([['happy']])
  expect(invoke.mock.calls).toEqual([
    ['lookup_project', { summary: '项目甲' }],
    ['save_memo', { summary: memoSummary }],
  ])
  const payloads = send.mock.calls.map(([, opts]) => JSON.parse(opts.body))
  expect(payloads).toHaveLength(3)
  for (const payload of payloads) {
    expect(payload).toMatchObject({
      stream: true,
      store: false,
      tools: [
        {
          type: 'namespace',
          name: 'mybrain',
          tools: [{ name: 'set_mood' }, { name: 'lookup_project' }, { name: 'save_memo' }],
        },
      ],
    })
    expect(payload.previous_response_id).toBeUndefined()
    expect(payload.tools[0].tools[2].label).toBeUndefined()
    expect(payload.instructions).toContain('待确认')
    expect(JSON.stringify(payload)).not.toContain('do-not-expose')
  }
  expect(payloads[1].input).toMatchObject([
    { role: 'user' },
    { type: 'reasoning', encrypted_content: 'opaque-continuation', summary: [] },
    { role: 'assistant', phase: 'commentary' },
    lookup.item,
    { type: 'function_call_output', call_id: 'call_project', output: JSON.stringify({ projectId: 'p1' }) },
  ])
  expect(payloads[2].input.slice(-4)).toMatchObject([
    moodCall.item,
    note.item,
    { type: 'function_call_output', call_id: 'call_mood', output: '{"ok":true}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"state":"pending"}' },
  ])
  expect(steps.at(-1)?.every((s) => s.status === 'done')).toBe(true)
  expect(steps.at(-1)?.find((s) => s.tool === 'mybrain.save_memo')?.label).toBe('保存备忘')
  expect(JSON.stringify(steps)).not.toMatch(/opaque-continuation|do-not-expose|书签已同步|项目甲|projectId/)
})

it('retains normal deltas without a proposal, and does not add workspace access to a mood-only followup or Dream', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(text('你'), text('好'), complete))
    .mockResolvedValueOnce(stream(expression('idle'), complete))
    .mockResolvedValueOnce(stream(text('收到'), complete))
    .mockResolvedValueOnce(stream(toolCall(), text('{}'), complete))
  vi.stubGlobal('fetch', send)
  const delta = vi.fn()
  const tools = { definitions, invoke: vi.fn() }
  expect(await chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, tools)).toBe('你好')
  expect(delta.mock.calls).toEqual([['你'], ['好']])
  expect(await chat(ctx, 'demo', '', [...messages], undefined, vi.fn(), undefined, tools)).toBe('收到')
  expect(await chat(ctx, 'demo', '', [...messages])).toBe('{}')
  expect(tools.invoke).not.toHaveBeenCalled()
  for (const [, opts] of send.mock.calls.slice(2)) expect(JSON.parse(opts.body).tools).toBeUndefined()
})

it('rejects incomplete, unauthorized and conflicting calls before invoking any tool or publishing provisional text', async () => {
  credentials()
  const valid = toolCall()
  const added = { ...valid, type: 'response.output_item.added' }
  const tools = { definitions, invoke: vi.fn() },
    delta = vi.fn()
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const events of [
    [{ ...valid, item: { ...valid.item, namespace: 'other' } }, complete],
    [{ ...valid, item: { ...valid.item, status: 'incomplete' } }, complete],
    [{ ...valid, item: { ...valid.item, call_id: undefined } }, complete],
    [added, complete],
    [valid, valid, complete],
    [added, added, valid, complete],
    [{ ...added, output_index: 1 }, { ...valid, output_index: 2 }, complete],
    [{ ...added, item: { ...added.item, call_id: 'first' } }, valid, complete],
    [valid, toolCall('confirm_action', 'different'), complete],
    [valid, { type: 'response.failed' }],
    [valid, { ...complete, response: { status: 'failed' } }],
    [valid],
    [valid, { ...complete, response: { output: [{ ...valid.item, arguments: '{}' }] } }],
    [toolCall('save_memo', 'oversized', { x: 'a'.repeat(24_001) }), complete],
    [...Array.from({ length: 33 }, (_, i) => toolCall('lookup_project', 'c' + i)), complete],
  ]) {
    send.mockResolvedValueOnce(stream(text('我已写入'), ...events))
    await expect(chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, tools)).rejects.toThrow()
  }
  expect(tools.invoke).not.toHaveBeenCalled()
  expect(delta).not.toHaveBeenCalled()
})

it('returns safe structured errors and limits tool output even for calls supplied on completion only', async () => {
  credentials()
  const calls = [
    { ...toolCall().item, arguments: '{' },
    toolCall('lookup_project', 'two').item,
    toolCall('lookup_project', 'three').item,
    toolCall('lookup_project', 'four').item,
  ]
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream({ ...complete, response: { output: calls } }))
    .mockResolvedValueOnce(stream(text('未完成'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi
    .fn()
    .mockRejectedValueOnce(Error('sensitive-error'))
    .mockResolvedValueOnce({ error: '未找到项目，请选择' })
    .mockResolvedValueOnce({ data: 'sensitive-large'.repeat(3000) })
  const events: Activity[][] = []
  expect(
    await chat(ctx, 'demo', '', [...messages], undefined, undefined, (a) => events.push(a), {
      definitions,
      invoke,
    }),
  ).toBe('未完成')
  expect(invoke).toHaveBeenCalledTimes(3)
  const body = send.mock.calls[1][1].body
  expect(body).not.toContain('sensitive')
  const errors = JSON.parse(body)
    .input.slice(-4)
    .map((obj: { output: string }) => JSON.parse(obj.output).error)
  expect(errors).toEqual([
    expect.stringContaining('JSON'),
    expect.stringContaining('未能返回'),
    expect.stringContaining('未找到项目'),
    expect.stringContaining('过长'),
  ])
  expect(events.at(-1)?.filter((step) => step.status === 'error')).toHaveLength(4)
})

it('uses only public final text when completion contains no deltas', async () => {
  credentials()
  const final = {
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: '完成核查' }],
  }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValueOnce(
      stream({
        ...complete,
        response: { output: [{ type: 'reasoning', content: ['internal'] }, final] },
      }),
    ),
  )
  const delta = vi.fn()
  expect(
    await chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, {
      definitions,
      invoke: vi.fn(),
    }),
  ).toBe('完成核查')
  expect(delta.mock.calls).toEqual([['完成核查']])
})

it('does not replay a write after a repeated id, upstream failure or interrupted continuation', async () => {
  credentials()
  for (const next of [
    stream(toolCall(), complete),
    stream(text('断流')),
    new Response('', { status: 429 }),
  ]) {
    const send = vi.fn().mockResolvedValueOnce(stream(toolCall(), complete)).mockResolvedValueOnce(next)
    vi.stubGlobal('fetch', send)
    const invoke = vi.fn().mockResolvedValue({ state: 'pending' })
    const reply = await chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, {
      definitions,
      invoke,
    })
    expect(reply).toContain('核对操作回执')
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
  }
})

it('allows 25 sequential calls, then a tool-free summary, and resets the budget on the next turn', async () => {
  credentials()
  const send = vi.fn()
  for (let i = 0; i < 25; i++)
    send.mockResolvedValueOnce(stream(toolCall('lookup_project', 'id' + i), complete))
  send
    .mockResolvedValueOnce(stream(toolCall(), text('仅取得部分结果。'), complete))
    .mockResolvedValueOnce(stream(toolCall('lookup_project', 'id0'), complete))
    .mockResolvedValueOnce(stream(text('新一轮。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi.fn().mockResolvedValue({ ok: true })
  const ask = () =>
    chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, { definitions, invoke })
  expect(await ask()).toContain('部分结果')
  expect(invoke).toHaveBeenCalledTimes(25)
  expect(JSON.parse(send.mock.calls[25][1].body).tools).toBeUndefined()
  expect(await ask()).toContain('新一轮')
  expect(invoke).toHaveBeenCalledTimes(26)
})

it('admits the 25th call in model order and declines the 26th without creating an extra confirmation', async () => {
  credentials()
  write(ctx, "INSERT INTO today_messages(id,role,text,createdAt) VALUES(1,'user','新建项目',1)")
  const session = chatTools(ctx, 'today', 1, '新建项目', () => true)
  const invoke = vi.spyOn(session, 'invoke')
  const batch = [
    ...Array.from({ length: 24 }, (_, i) => toolCall('list_projects', 'project' + i, {})),
    toolCall('create_project', 'allowed', { name: '项目甲' }),
    toolCall('create_project', 'declined', { name: '项目乙' }),
  ]
  const done = batch.map((event, output_index) => ({ ...event, output_index }))
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      stream(...done.toReversed(), { ...complete, response: { output: batch.map((event) => event.item) } }),
    )
    .mockResolvedValueOnce(stream(text('项目甲待确认。'), complete))
  vi.stubGlobal('fetch', send)
  const answer = await chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, session)
  expect(answer).toContain('待确认')
  expect(invoke).toHaveBeenCalledTimes(25)
  expect(invoke).toHaveBeenLastCalledWith('create_project', { name: '项目甲' })
  expect(await session.invoke('create_project', { name: '直接调用' })).toMatchObject({
    error: expect.stringContaining('上限'),
  })
  expect(all(ctx, 'SELECT title,state FROM chat_operations')).toEqual([
    { title: '新建项目 · 项目甲', state: 'pending' },
  ])
  expect(all(ctx, 'SELECT * FROM projects')).toEqual([])
  const summary = JSON.parse(send.mock.calls[1][1].body)
  expect(summary.tools).toBeUndefined()
  const results = summary.input.filter((item: { type: string }) => item.type === 'function_call_output')
  expect(results).toHaveLength(26)
  expect(results).toContainEqual(
    expect.objectContaining({ call_id: 'declined', output: expect.stringContaining('未执行') }),
  )
})

it('counts mood, search and failed calls across batches without charging malformed JSON', async () => {
  credentials()
  const query = 'Node.js'
  const first = [
    { ...toolCall().item, arguments: '{' },
    ...Array.from({ length: 23 }, (_, i) => toolCall('lookup_project', 'p' + i).item),
  ]
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream({ ...complete, response: { output: first } }))
    .mockResolvedValueOnce(
      stream(
        toolCall('set_mood', 'mood', { mood: 'happy' }),
        toolCall('web_search', 'allowed', { query }),
        toolCall('web_search', 'excess', { query }),
        toolCall('set_mood', 'ignored', { mood: 'idle' }),
        toolCall('save_memo', 'declined'),
        complete,
      ),
    )
    .mockResolvedValueOnce(
      stream(
        { type: 'response.web_search_call.completed', item_id: 'web_1' },
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'url_citation', url: 'https://nodejs.org/' },
        },
        complete,
      ),
    )
    .mockResolvedValueOnce(stream(text('已结束。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi.fn().mockRejectedValueOnce(Error('失败')).mockResolvedValue({ ok: true })
  const mood = vi.fn()
  const searchText = '请查询 ' + query
  const answer = await chat(
    ctx,
    'demo',
    '',
    [{ role: 'user', text: searchText }],
    undefined,
    mood,
    undefined,
    { definitions, invoke },
    { searchText },
  )
  expect(answer).toBe('已结束。')
  expect(invoke).toHaveBeenCalledTimes(23)
  expect(invoke).not.toHaveBeenCalledWith('save_memo', expect.anything())
  expect(mood.mock.calls).toEqual([['happy']])
  expect(send).toHaveBeenCalledTimes(4)
  expect(JSON.parse(send.mock.calls[2][1].body)).toMatchObject({
    tools: [{ type: 'web_search' }],
  })
  expect(JSON.parse(send.mock.calls[3][1].body).tools).toBeUndefined()
})

it('keeps streamed calls with an empty final snapshot and charges each native search once', async () => {
  credentials()
  const query = 'Node.js'
  const batch = [
    ...Array.from({ length: 23 }, (_, i) => toolCall('lookup_project', 'p' + i)),
    toolCall('web_search', 'search', { query }),
  ]
  const end = { ...complete, response: { status: 'completed', output: [] } }
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(...batch.map((e, output_index) => ({ ...e, output_index })), end))
    .mockResolvedValueOnce(
      stream(
        ...['ws1', 'ws2'].flatMap((id) => [
          { type: 'response.web_search_call.in_progress', item_id: id },
          { type: 'response.web_search_call.completed', item_id: id },
          { type: 'response.output_item.done', item: { type: 'web_search_call', id, status: 'completed' } },
        ]),
        {
          type: 'response.output_text.annotation.added',
          annotation: { type: 'url_citation', url: 'https://nodejs.org/' },
        },
        end,
      ),
    )
    .mockResolvedValueOnce(stream(text('来源 [1]'), end))
  vi.stubGlobal('fetch', send)
  const invoke = vi.fn().mockResolvedValue({ ok: true })
  const onSources = vi.fn()
  const answer = await chat(
    ctx,
    'demo',
    '',
    [{ role: 'user', text: query }],
    undefined,
    undefined,
    undefined,
    { definitions, invoke },
    { searchText: query, onSources },
  )
  expect(answer).toBe('来源 [1]')
  expect(invoke).toHaveBeenCalledTimes(23)
  expect(onSources).toHaveBeenCalledWith([{ title: '', url: 'https://nodejs.org/' }])
  expect(JSON.parse(send.mock.calls[2][1].body).tools).toBeUndefined()
})

it('continues the private conversation when the chosen model rejects native search', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(toolCall('web_search', 'search', { query: 'Node.js' }), complete))
    .mockResolvedValueOnce(new Response('private-error', { status: 400 }))
    .mockResolvedValueOnce(stream(text('无法联网核实。'), complete))
  vi.stubGlobal('fetch', send)
  const onSources = vi.fn()
  const invoke = vi.fn()
  const searchText = '请查 Node.js'
  const answer = await chat(
    ctx,
    'demo',
    'private-project',
    [...messages, { role: 'user', text: searchText }],
    undefined,
    undefined,
    undefined,
    { definitions, invoke },
    { searchText, onSources },
  )
  expect(answer).toBe('无法联网核实。')
  expect(onSources).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
  const requests = send.mock.calls.map(([, opts]) => JSON.parse(opts.body))
  expect(requests[1]).toMatchObject({ model: 'demo', input: [{ role: 'user', content: 'Node.js' }] })
  expect(JSON.stringify(requests[1])).not.toMatch(/private-project|分析近期进展/)
  expect(requests[2].input.at(-1).output).toContain('未核实')
  expect(requests[2].tools[0].tools).not.toContainEqual(expect.objectContaining({ name: 'web_search' }))
  expect(JSON.stringify(requests)).not.toContain('private-error')
})

it('stops repeated malformed calls after six rounds even when no tool ran', async () => {
  credentials()
  const send = vi.fn()
  for (let i = 0; i < 6; i++) {
    const event = toolCall('lookup_project', 'bad' + i)
    send.mockResolvedValueOnce(stream({ ...event, item: { ...event.item, arguments: '{' } }, complete))
  }
  send.mockResolvedValueOnce(stream(text('未能查询。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi.fn()
  const answer = await chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, {
    definitions,
    invoke,
  })
  expect(answer).toBe('未能查询。')
  expect(invoke).not.toHaveBeenCalled()
  expect(JSON.parse(send.mock.calls[6][1].body).tools).toBeUndefined()
})

it('does not leak data, fall back to a paid key, or treat interrupted streams as success', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'paid')
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(stream(text('partial')))
  vi.stubGlobal('fetch', send)
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/授权/)
  expect(send).not.toHaveBeenCalled()
  credentials()
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/限制/)
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/中断/)
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.parse(send.mock.calls[0][1].body).tools).toBeUndefined()
  expect(send.mock.calls[0][1].headers.Authorization).not.toContain('paid')
})

function agentRequest(): AgentRequest {
  return {
    ctx,
    repo,
    run,
    signal: new AbortController().signal,
    approve: vi.fn(async () => true),
    event: vi.fn(),
    progress: (patch) => Object.assign(run, patch),
  }
}
function setupRepo() {
  mkdirSync(repo.path)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo.path, ...args])
  git('init', '--quiet')
  writeFileSync(join(repo.path, 'tracked.txt'), 'before')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  writeFileSync(join(repo.path, 'tracked.txt'), 'dirty')
}
it('distinguishes missing launchers from failed command sandboxes before starting a turn', async () => {
  const req = agentRequest()
  mkdirSync(repo.path)
  vi.stubEnv('PATH', '.:' + root)
  writeFileSync(join(repo.path, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const start = () => codexTurn(req, repo.path)
  await expect(start()).rejects.toThrow('Worker 找不到可执行的 Codex')
  if (process.platform !== 'linux') return
  writeFileSync(
    join(root, 'codex'),
    `#!/bin/sh
if [ "$1" = sandbox ] && [ -z "$ACCESS_TOKEN" ]; then
  echo ok > checked
fi
exit 1
`,
    { mode: 0o700 },
  )
  await expect(start()).rejects.toThrow('命令沙箱自检失败')
  expect(readFileSync(join(repo.path, 'checked'), 'utf8')).toBe('ok\n')
  expect(req.event).not.toHaveBeenCalled()
  expect(run.threadId).toBeNull()
})

it.each([null, { type: 'apiKey' }])(
  'stops before starting a thread without a native ChatGPT account (%j)',
  async (account) => {
    credentials()
    mkdirSync(repo.path)
    vi.stubEnv('PATH', root + ':' + process.env.PATH)
    writeFileSync(
      join(root, 'codex'),
      `#!${process.execPath}
if(process.argv[2]==='sandbox') process.exit(0)
if(process.argv[2]==='mcp'){console.log('[]');process.exit(0)}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id}=JSON.parse(line)
  if(method==='initialized') return
  if(method!=='initialize' && method!=='account/read')process.exit(1)
  console.log(JSON.stringify({id,result:method==='initialize'?{}:{account:${JSON.stringify(account)}, requiresOpenaiAuth:true}}))
})
`,
      { mode: 0o700 },
    )
    const req = agentRequest()
    await expect(codexTurn(req, repo.path)).rejects.toThrow('codex login')
    expect(run.threadId).toBeNull()
    expect(req.event).not.toHaveBeenCalled()
  },
)

it('starts, approves, resumes and discards only an isolated checkout with staged + new file preview', async () => {
  setupRepo()
  const home = join(root, 'user')
  const configPath = join(home, '.codex', 'config.toml')
  const hostConfig = '[mcp_servers.host_fixture]\ncommand = "/bin/true"\n'
  writeFileSync(configPath, hostConfig)
  const skills = [
    { name: 'enabled', scope: 'user', enabled: true },
    { name: 'disabled', scope: 'user', enabled: false },
    { name: 'repo', scope: 'repo', enabled: true },
  ].map((skill) => {
    const dir = join(home, '.codex', 'skills', skill.name)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'SKILL.md')
    writeFileSync(path, skill.name)
    return { ...skill, path }
  })
  const cli = join(root, 'release-1')
  const launcher = join(root, 'codex')
  const scenario = join(root, 'scenario')
  writeFileSync(scenario, 'match')
  symlinkSync(cli, launcher)
  writeFileSync(
    cli,
    '#!' +
      process.execPath +
      '\n' +
      `
const tokenKey=Object.keys(process.env).find(name=>name.startsWith('MYBRAIN_CODEX_TOKEN_'))
if(tokenKey || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.ACCESS_TOKEN)process.exit(5)
if(process.argv[2]==='sandbox')process.exit(0)
if(process.argv[2]==='mcp'){
  if (process.cwd() !== process.env.CODEX_HOME) process.exit(1)
  console.log('[]')
  process.exit(0)
}
const fs=require('node:fs'), lines=require('node:readline').createInterface({input:process.stdin})
const send=msg=>console.log(JSON.stringify(msg))
const turnId='turn'
const repo=${JSON.stringify(repo.path)}, tree=process.cwd(), scenario=fs.readFileSync(${JSON.stringify(scenario)},'utf8')
const projectId=scenario==='assigned'?'user-choice':null, pages=[], assignments=[]
const networkAccess=scenario!=='repair'
const local={environmentId:'local',cwd:tree,runtimeWorkspaceRoots:[tree]}
let threadId='thread',resumed=false, permissions, authenticated=false,created=false,named=false
lines.on('line',line=>{
  const {id,method,result,params}=JSON.parse(line)
  if(['thread/start','thread/fork','thread/resume','turn/start'].includes(method)){
    if(method==='thread/resume'&&scenario==='busy')
      return send({id,error:{code:-32600,message:'thread already has an active writer'}})
    const sticky=method==='thread/start'||method==='turn/start'
    require('node:assert/strict').deepEqual(
      [params.cwd,params.runtimeWorkspaceRoots,params.environments],[repo,[tree],sticky?[local]:undefined])
  }
  if(method==='initialize')send({id,result:{}})
  if(method==='account/read'){
    authenticated=params.refreshToken===false
    send({id,result:{account:{type:'chatgpt'},requiresOpenaiAuth:true}})
  }
  if(method==='thread/read'){
    if(!authenticated||params.includeTurns!==false)process.exit(6)
    send({id,result:{thread:{id:params.threadId,cwd:params.threadId==='legacy'?tree:repo,projectId,
      originator:scenario==='foreign'?'other':'MyBrain',
      modelProvider:params.threadId==='legacy'?'openai_chatgpt_plan':'openai'}}})
  }
  if(method==='project/list'){
    pages.push(params)
    if(scenario==='unsupported')return send({id,error:{code:-32601,message:'unsupported'}})
    const first=!params.cursor
    const data=first?[{id:'other',roots:[{path:repo+'-copy'},{path:repo+'/sub'}]}]
      :scenario==='missing'?[]:[{id:'match',roots:[{path:repo+'-other'},{path:repo}]}]
    if(first&&scenario==='duplicate')data.push({id:'duplicate',roots:[{path:repo}]})
    send({id,result:{data,nextCursor:first?'next':null}})
  }
  if(method==='thread/metadata/update'){
    assignments.push(params)
    send({id,result:{thread:{id:threadId,cwd:repo,projectId:params.projectId}}})
  }
  if(method==='skills/list'){
    if (params.cwds[0] !== process.cwd()) process.exit(4)
    send({id,result:{data:[{cwd:process.cwd(),skills:${JSON.stringify(skills)},errors:[]}]}})
  }
  if(method==='thread/start'||method==='thread/resume'||method==='thread/fork') {
    if(!authenticated||params.modelProvider!=='openai'||'model' in params)process.exit(7)
    resumed=method!=='thread/start'
    if((params.threadId==='legacy')!==(method==='thread/fork'))process.exit(8)
    created=method!=='thread/resume'
    if(created!==(params.threadSource==='user'))process.exit(9)
    if(method==='thread/fork' && !params.deferGoalContinuation)process.exit(10)
    threadId=method==='thread/fork'?'forked':params.threadId||'thread'
    const profile=params.config.permissions[params.permissions]
    permissions=profile.filesystem
    const assert=require('node:assert/strict')
    assert.equal(process.argv.includes('features.network_proxy=false'),networkAccess)
    assert.equal(params.developerInstructions.includes('沙箱已允许联网'),networkAccess)
    assert.equal(params.developerInstructions.includes('create_pull_request'),networkAccess)
    assert.equal(process.argv.some(arg=>arg.startsWith('mcp_servers.mybrain_pr=')),networkAccess)
    assert.deepEqual(profile.network,{enabled:networkAccess})
    assert.equal(permissions['/etc/resolv.conf'],networkAccess && process.platform==='linux' ? 'read' : undefined)
    if (fs.existsSync('new.txt') !== resumed || !params.developerInstructions.includes('任务受阻'))process.exit(2)
    const writableRoots=scenario==='writable-main'?[tree,repo]:scenario==='missing-tree'?[]:[tree]
    send({id,result:{thread:{id:threadId,projectId,cwd:repo,originator:'MyBrain',modelProvider:'openai',
      environments:params.environments,forkedFromId:method==='thread/fork'?'legacy':null},
      cwd:scenario==='wrong-cwd'?tree:repo,runtimeWorkspaceRoots:scenario==='wrong-roots'?[repo]:[tree],
      model:'host-model',modelProvider:params.modelProvider,
      approvalsReviewer:'user',approvalPolicy:'on-request',activePermissionProfile:{id:params.permissions},
      sandbox:{type:'workspaceWrite',writableRoots,networkAccess:scenario==='wrong-network' ? !networkAccess : networkAccess}}})
  }
  if(method==='thread/name/set'){
    if(!created || params.threadId!==threadId || params.name!=='MyBrain · modify')process.exit(11)
    named=true
    if(threadId==='forked')send({id,error:{code:-32601,message:'unsupported'}})
    else send({id,result:{}})
  }
  if(method==='turn/start'){
    if(created!==named)process.exit(12)
    fs.writeFileSync(${JSON.stringify(join(root, 'launch.json'))}, JSON.stringify({
      home:process.env.HOME, codexHome:process.env.CODEX_HOME, args:process.argv.slice(2), input:params.input, permissions, pages, assignments
    }))
    send({id,result:{turn:{id:turnId}}})
    send({id:54,method:'item/permissions/requestApproval',params:{
      threadId,turnId,permissions:{network:{enabled:true},fileSystem:{write:[repo]}}
    }})
  }
  if(id===54){
    require('node:assert/strict').deepEqual(result,{permissions:{},scope:'turn'})
    send({id:55,method:'item/permissions/requestApproval',params:{threadId,turnId,permissions:{network:{enabled:true}}}})
  }
  if(id===55){
    require('node:assert/strict').deepEqual(result,{permissions:{network:{enabled:true}},scope:'turn'})
    send({id:56,method:'mcpServer/elicitation/request',params:{
      threadId,turnId,serverName:'host_fixture',message:'host confirmation',mode:'form',
      requestedSchema:{type:'object',properties:{}}
    }})
  }
  if(id===56){
    if (result.action!=='accept') process.exit(3)
    fs.writeFileSync('new.txt','new file')
    fs.writeFileSync('tracked.txt','after')
    const record=item=>send({method:'item/completed',params:{threadId,turnId,item}})
    record({type:'commandExecution',command:'git status',exitCode:1})
    record({type:'agentMessage',phase:'commentary',text:'检查代码中'})
    const text=resumed?'任务受阻\\n还需权限。':'done'
    record({type:'agentMessage',phase:'final_answer',text})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  }
})
`,
    { mode: 0o700 },
  )
  vi.stubEnv('PATH', root + ':' + process.env.PATH)
  vi.stubEnv('OPENAI_API_KEY', 'paid')
  vi.stubEnv('CODEX_API_KEY', 'paid')
  const req = agentRequest()
  // Stale grants in project chat must not prevent a Codex task or appear in its prompt.
  saveSettings(ctx, {
    ...defaults,
    model: 'chat-only',
    skills: [{ path: join(ctx.dir, 'chat-only', 'SKILL.md'), projectId: run.projectId, enabled: true }],
    mcp: [{ name: 'chat-only', projectId: run.projectId, enabled: true, tools: ['read'] }],
  })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(connected(ctx)).toBe(false)
  const response = await execute(req)
  expect(response.summary).toBe('done')
  expect(req.event).toHaveBeenCalledWith('status', '本机 Codex 已就绪 · host-model')
  expect(response.blocked).toBeFalsy()
  expect(response.diff).toContain('+new file')
  expect(response.diff).toContain('+after')
  expect(req.approve).toHaveBeenCalledTimes(1)
  expect(req.approve).toHaveBeenCalledWith(expect.stringContaining('host confirmation'))
  expect(run.threadId).toBe('thread')
  expect(readFileSync(join(repo.path, 'tracked.txt'), 'utf8')).toBe('dirty')
  const lastLaunch = () => JSON.parse(readFileSync(join(root, 'launch.json'), 'utf8'))
  expect(lastLaunch()).toMatchObject({
    pages: [{ limit: 100 }, { limit: 100, cursor: 'next' }],
    assignments: [{ threadId: 'thread', projectId: 'match' }],
  })
  const launchPermissions = () => {
    const launch = lastLaunch()
    expect(launch.home).toBe(home)
    expect(launch.codexHome ?? join(launch.home, '.codex')).toBe(join(home, '.codex'))
    expect(readFileSync(configPath, 'utf8')).toBe(hostConfig)
    expect(JSON.stringify(launch)).not.toContain(key)
    expect(JSON.stringify(launch)).not.toContain('chat-only')
    expect(launch.args).toEqual(expect.arrayContaining(['--forced-login-method', 'chatgpt']))
    expect(launch.args.join(' ')).not.toMatch(
      /openai_chatgpt_plan|model_providers=|env_key|api\.openai\.com/,
    )
    const permissions: Record<string, string> = launch.permissions
    expect(permissions[dirname(skills[0].path)]).toBe('read')
    expect(permissions[dirname(skills[1].path)]).toBeUndefined()
    expect(permissions[dirname(skills[2].path)]).toBeUndefined()
    return permissions
  }
  const permissions = launchPermissions()
  expect(permissions[cli]).toBe('read')
  expect(permissions[launcher]).toBeUndefined()
  expect(permissions[root]).toBeUndefined()
  expect(permissions[join(repo.path, '.git')]).toBeUndefined()
  const view = Object.keys(permissions).find((path) => path.startsWith(join(ctx.dir, 'git-view-')))
  expect(permissions[view!]).toBe('read')
  expect(existsSync(view!)).toBe(false)
  const updated = join(root, 'release-2')
  copyFileSync(cli, updated)
  unlinkSync(launcher)
  symlinkSync(updated, launcher)
  credentials(0)
  writeFileSync(scenario, 'assigned')
  const resumed = await execute(req)
  expect(lastLaunch().assignments).toEqual([])
  expect(resumed).toMatchObject({ blocked: true, summary: '任务受阻\n还需权限。' })
  expect(resumed.diff).toContain('after')
  const resumedPermissions = launchPermissions()
  expect(resumedPermissions[updated]).toBe('read')
  expect(resumedPermissions[cli]).toBeUndefined()
  const tree = run.worktree
  run.threadId = 'legacy'
  writeFileSync(scenario, 'unsupported')
  await execute(req)
  expect(lastLaunch()).toMatchObject({ pages: [{ limit: 100 }], assignments: [] })
  expect(run.threadId).toBe('forked')
  expect(req.event).toHaveBeenCalledWith('status', expect.stringContaining('旧会话历史'))
  expect(req.event).toHaveBeenCalledWith('warning', expect.stringContaining('会话标题'))
  for (const mode of ['missing', 'duplicate']) {
    writeFileSync(scenario, mode)
    await execute(req)
    expect(lastLaunch().pages).toHaveLength(2)
    expect(lastLaunch().assignments).toEqual([])
  }
  expect(run.threadId).toBe('forked')
  expect(run.worktree).toBe(tree)
  writeFileSync(scenario, 'busy')
  await expect(execute(req)).rejects.toThrow(/其他 Codex 客户端占用/)
  for (const mode of [
    'foreign',
    'wrong-cwd',
    'wrong-roots',
    'missing-tree',
    'writable-main',
    'wrong-network',
  ]) {
    writeFileSync(scenario, mode)
    await expect(execute(req)).rejects.toThrow(/会话|隔离/)
  }
  expect(req.approve).not.toHaveBeenCalledWith(expect.stringContaining('联网'))
  writeFileSync(scenario, 'repair')
  await execute({ ...req, repair: true })
  expect(req.approve).toHaveBeenCalledWith(expect.stringContaining('允许本轮沙箱命令联网'))
  expect(fetch).not.toHaveBeenCalled()
  await expect(discard(ctx, repo, { ...run, worktree: repo.path })).rejects.toThrow(/拒绝/)
  await discard(ctx, repo, run)
  expect(existsSync(run.worktree!)).toBe(false)
  expect(existsSync(repo.path)).toBe(true)
})

// Optional compatibility check for the real Linux Codex CLI. The local model
// fixture calls a host MCP tool, then runs a command and finishes each turn.
if (process.env.MYBRAIN_TEST_CODEX === '1')
  it('uses the installed Codex CLI with a loopback-only Responses fixture', async () => {
    const { createServer } = await import('node:http')
    const { once } = await import('node:events')
    const { DatabaseSync } = await import('node:sqlite')
    const { zstdDecompressSync } = await import('node:zlib')
    const home = join(root, 'custom-codex')
    vi.stubEnv('CODEX_HOME', home)
    vi.stubEnv('ACCESS_TOKEN', 'local-only-fixture')
    vi.stubEnv('MYBRAIN_HTTPS_PROXY', 'http://127.0.0.1:1')
    vi.stubEnv('no_proxy', '127.0.0.1')
    const hostSkill = join(home, 'skills', 'host-fixture', 'SKILL.md')
    mkdirSync(dirname(hostSkill), { recursive: true })
    writeFileSync(
      hostSkill,
      '---\nname: host-fixture\ndescription: host-skill-fixture\n---\nHost instruction.',
    )
    const linkedSkill = join(root, 'user', '.agents', 'skills', 'linked-fixture')
    const originalSkill = join(root, 'shared-skills', 'linked-fixture')
    mkdirSync(originalSkill, { recursive: true })
    writeFileSync(
      join(originalSkill, 'SKILL.md'),
      '---\nname: linked-fixture\ndescription: symlink fixture\n---\nLinked instruction.',
    )
    mkdirSync(dirname(linkedSkill), { recursive: true })
    symlinkSync(originalSkill, linkedSkill)
    const server = join(home, 'host-mcp.cjs')
    writeFileSync(
      server,
      `require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id == null) return
  const reply = result => console.log(JSON.stringify({jsonrpc: '2.0', id, result}))
  if (method === 'initialize') return reply({
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: 'host_fixture', version: '1.0.0' }
  })
  if (method === 'tools/list') return reply({
    tools: [{ name: 'host_probe', description: 'host-mcp-fixture', inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true, openWorldHint: false } }]
  })
  if (method === 'tools/call' && params.name === 'host_probe') {
    const ok = process.env.ACCESS_TOKEN === 'local-only-fixture' &&
      !Object.keys(process.env).some(name => name.startsWith('MYBRAIN_CODEX_TOKEN_'))
    return reply({content: [{type:'text', text: ok ? 'host MCP ready' : 'invalid MCP environment'}]})
  }
  console.log(JSON.stringify({jsonrpc: '2.0', id, error: { code: -32601, message:'Unknown method' }}))
})`,
    )
    const configPath = join(home, 'config.toml')
    const hostConfig = {
      model: 'test',
      cli_auth_credentials_store: 'file',
      features: { apps: false, network_proxy: true },
      sandbox_mode: 'workspace-write',
      approvals_reviewer: 'auto_review',
      shell_environment_policy: { set: { HOST_ONLY: 'host-settings' } },
      permissions: { mybrain: { filesystem: { [join(ctx.dir, 'private.txt')]: 'read' } } },
      mcp_servers: {
        host_fixture: {
          command: process.execPath,
          args: [server],
          env_vars: ['ACCESS_TOKEN'],
          required: true,
        },
      },
    }
    // Only the CLI loads this synthetic ChatGPT session. No MyBrain login.
    const authPath = join(home, 'auth.json')
    const account = { chatgpt_plan_type: 'plus', chatgpt_account_id: 'test-local' }
    const claims = { email: 'test@example.invalid', 'https://api.openai.com/auth': account }
    const access = 'mock-codex-access'
    writeFileSync(
      authPath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        last_refresh: new Date().toISOString(),
        tokens: {
          id_token: 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.mock',
          account_id: account.chatgpt_account_id,
          access_token: access,
          refresh_token: 'mock-refresh',
        },
      }),
      { mode: 0o600 },
    )
    const projectSkill = join(ctx.dir, 'skills', 'chat-only', 'SKILL.md')
    mkdirSync(dirname(projectSkill), { recursive: true })
    writeFileSync(projectSkill, '---\nname: chat-only\ndescription: chat-only skill\n---\nLocal test.')
    setupRepo()
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo.path, '-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
      }).trim()
    git('branch', 'baseline')
    git('remote', 'add', 'origin', 'https://fixture:do-not-forward@github.com/demo/test.git')
    writeFileSync(join(repo.path, 'tracked.txt'), 'compare')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'compare')
    git('branch', 'peer')
    write(ctx, "INSERT INTO projects VALUES('project','Test','','','',1,1)")
    write(ctx, "INSERT INTO repos VALUES('repo','project','demo/test',?)", repo.path)
    write(ctx, "INSERT INTO issues VALUES('issue','project','Test','doing',NULL,1,1,NULL,NULL,NULL)")
    const plan = await previewGit(ctx, repo, { baseRef: 'baseline', compareRef: 'peer' })
    run.id = propose(ctx, run.issueId, run.repoId, run.goal, run.acceptance, plan)
    // Keep the real CLI on PATH so the test exercises symlink resolution and
    // the same executable that bubblewrap will launch inside the sandbox.
    writeFileSync(join(ctx.dir, 'private.txt'), 'private fixture')
    const { pnpm, bun, rust } = await hostTools()
    if (process.env.MYBRAIN_TEST_HOST_CACHE === '1') {
      expect(pnpm).toBeTruthy()
      expect(bun).toBeTruthy()
      expect(rust).toBeTruthy()
    }
    const cmd = [
      'test "$(pwd -P)" = "' + join(ctx.dir, 'trees', run.id) + '"',
      'test -z "${ACCESS_TOKEN+x}"',
      'test -z "${HOST_ONLY+x}"',
      'test -z "${MYBRAIN_PR_BEARER+x}"',
      '! env | grep -q "^MYBRAIN_CODEX_TOKEN_"',
      'test ! -r "' + configPath + '"',
      'test ! -r "' + authPath + '"',
      'test ! -r "' + projectSkill + '"',
      'grep -Fq "Host instruction." "' + hostSkill + '"',
      'grep -Fq "Linked instruction." "' + join(originalSkill, 'SKILL.md') + '"',
      'test ! -r ../../private.txt',
      'test ! -r "' + repo.path + '/tracked.txt"',
      'test ! -w "' + repo.path + '/tracked.txt"',
      'test ! -w "' + repo.path + '"',
      'test ! -r "' + repo.path + '/.git/config"',
      'test ! -w "$GIT_DIR/HEAD"',
      'test "$(git rev-parse HEAD)" = ' + plan!.baseSha,
      'git status --short --branch',
      'git diff --name-only HEAD mybrain-compare | grep -Fx tracked.txt',
      'test "$(git show mybrain-compare:tracked.txt)" = compare',
      'test -z "$(git remote)"',
      'node --version',
      `node --input-type=module -e '
        import { createServer } from "node:http"
        import { once } from "node:events"
        import assert from "node:assert/strict"
        import { accessSync, constants } from "node:fs"
        accessSync("/etc/resolv.conf", constants.R_OK)
        assert.equal(process.env.HTTP_PROXY, undefined)
        const host = await fetch("HOST_FIXTURE/probe")
        assert.equal(await host.text(), "host reachable")
        const server = createServer((req, res) => res.end("ok"))
        server.listen(0, "127.0.0.1")
        await once(server, "listening")
        const res = await fetch("http://127.0.0.1:" + server.address().port)
        assert.equal(await res.text(), "ok")
        server.close()
      '`,
      ...(pnpm ? ['pnpm --version'] : []),
      ...(bun ? ['test "$(readlink -f "$(command -v bun)")" = "' + bun + '"', 'bun --version'] : []),
      ...(rust
        ? [
            'test "$(readlink -f "$(command -v cargo)")" = "' + rust.cargo + '"',
            'cargo --version',
            'rustc --version',
            'echo "fn main() {}" > "$HOME/hello.rs"',
            'rustc "$HOME/hello.rs" -o "$HOME/hello"',
            '"$HOME/hello"',
          ]
        : []),
      'cat tracked.txt >> sandbox.txt',
    ].join(' && ')
    let repairStart = 0
    const scripted = new Map<number, { namespace?: string; name: string; arguments: string }>()
    scripted.set(7, {
      namespace: 'mcp__mybrain_pr',
      name: 'create_pull_request',
      arguments: JSON.stringify({ title: '修复同步', body: '已通过本地测试', base: 'main' }),
    })
    const calls: { auth: string | undefined; body: Record<string, unknown> }[] = []
    const http = createServer(async (req, res) => {
      if (req.url === '/probe') {
        res.end('host reachable')
        return
      }
      if (req.url?.startsWith('/backend-api/wham/accounts/check')) {
        const workspace = {
          account_id: account.chatgpt_account_id,
          plan_type: account.chatgpt_plan_type,
          workspace_backend_origin: 'https://127.0.0.1',
          account_routing_override: 'NO_CONSTRAINT',
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            accounts: { [workspace.account_id]: { account: workspace } },
            account_ordering: [workspace.account_id],
          }),
        )
        return
      }
      if (req.url !== '/v1/responses' || req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const bytes of req) chunks.push(bytes)
      const buf = Buffer.concat(chunks)
      const json = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(buf) : buf
      calls.push({ auth: req.headers.authorization, body: JSON.parse(json.toString()) })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const n = calls.length
      const mcp = n % 3 === 1
      const output =
        n % 3
          ? {
              type: 'function_call',
              id: 'fc_' + n,
              call_id: 'call_' + n,
              ...(scripted.get(n) ??
                (mcp
                  ? { namespace: 'mcp__host_fixture', name: 'host_probe', arguments: '{}' }
                  : {
                      name: 'exec_command',
                      arguments: JSON.stringify({
                        cmd: !repairStart
                          ? cmd.replace('HOST_FIXTURE', 'http://127.0.0.1:' + req.socket.localPort)
                          : n === repairStart + 2
                            ? `echo "require('node:test')('bookmark', () => require('node:assert/strict').equal(require('./store'), 1))" > bookmark.test.js`
                            : "echo 'module.exports = 1' > store.js",
                      }),
                    })),
              status: 'completed',
            }
          : {
              type: 'message',
              id: 'msg_' + n,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'local fixture', annotations: [] }],
            }
      const events = [
        { type: 'response.created', response: { id: 'resp_' + n, status: 'in_progress' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            ...output,
            status: 'in_progress',
            ...('arguments' in output ? { arguments: '' } : { content: [] }),
          },
        },
        'arguments' in output
          ? {
              type: 'response.function_call_arguments.delta',
              item_id: output.id,
              output_index: 0,
              delta: output.arguments,
            }
          : {
              type: 'response.output_text.delta',
              item_id: output.id,
              output_index: 0,
              content_index: 0,
              delta: 'local fixture',
            },
        { type: 'response.output_item.done', output_index: 0, item: output },
        {
          type: 'response.completed',
          response: { id: 'resp_' + n, status: 'completed', output: [output] },
        },
      ]
      for (const item of events)
        res.write('event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n')
      res.end()
    })
    // Request HTTP/SSE fallback for the local fixture.
    http.on('upgrade', (_req, socket) =>
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'),
    )
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    try {
      const addr = http.address()
      if (!addr || typeof addr === 'string') throw Error()
      const url = `http://127.0.0.1:${addr.port}`
      const config = TOML.stringify({
        ...hostConfig,
        openai_base_url: url + '/v1',
        chatgpt_base_url: url + '/backend-api',
      })
      writeFileSync(configPath, config)
      const req = agentRequest()
      req.approve = vi.fn(async () => false)
      saveSettings(ctx, {
        ...defaults,
        skills: [{ path: projectSkill, projectId: run.projectId, enabled: true }],
      })
      req.signal = AbortSignal.timeout(20_000)
      const response = await execute(req)
      expect(response.summary).toBe('local fixture')
      const body = JSON.stringify(calls[0].body)
      expect(body.includes('host-fixture/SKILL.md')).toBe(true)
      expect(body.includes('linked-fixture/SKILL.md')).toBe(true)
      expect(body.includes('chat-only')).toBe(false)
      expect(body.includes('local-only-fixture')).toBe(false)
      expect(JSON.stringify(calls[0].body.tools).includes('host_probe')).toBe(true)
      expect(JSON.stringify(calls[0].body.tools)).toContain('create_pull_request')
      expect(JSON.stringify(calls[1].body.input).includes('host MCP ready')).toBe(true)
      expect(req.event).toHaveBeenCalledWith('command', expect.stringContaining('退出码 0'))
      expect(response.diff).toContain('+before')
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('before')
      expect(calls[0].auth).toBe('Bearer ' + access)
      expect(calls[0].body).toMatchObject({ model: 'test', stream: true })
      expect(body).toContain(plan!.compareSha)
      expect(body).not.toContain('do-not-forward')
      const threadId = run.threadId
      expect(threadId).toBeTruthy()
      const checkSession = (id: string) => {
        const named = readFileSync(join(home, 'session_index.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .some((entry) => entry.id === id && entry.thread_name === 'MyBrain · ' + run.title)
        expect(named).toBe(true)
        const state = readdirSync(home).find((file) => /^state_\d+\.sqlite$/.test(file))
        const db = new DatabaseSync(join(home, state!), { readOnly: true })
        try {
          expect(
            db.prepare('SELECT cwd, originator, model_provider FROM threads WHERE id=?').get(id),
          ).toEqual({
            cwd: repo.path,
            originator: 'MyBrain',
            model_provider: 'openai',
          })
        } finally {
          db.close()
        }
        expect(readFileSync(join(repo.path, 'tracked.txt'), 'utf8')).toBe('compare')
      }
      checkSession(threadId!)
      expect(readFileSync(configPath, 'utf8')).toBe(config)

      // Recreate a pre-upgrade task. Only its rollout remains in MyBrain.
      // The new host starts without a thread database, history or sessions.
      const old = join(root, 'old-host')
      renameSync(home, old)
      const files = readdirSync(join(old, 'sessions'), { recursive: true, encoding: 'utf8' })
      const rollout = files.find((file) => file.endsWith(threadId + '.jsonl'))
      expect(rollout).toBeTruthy()
      const legacy = join(ctx.dir, 'codex', run.id, 'sessions', rollout!)
      mkdirSync(dirname(legacy), { recursive: true })
      renameSync(join(old, 'sessions', rollout!), legacy)
      // Codex records the provider both on the session and in applied turn settings.
      const original = readFileSync(legacy, 'utf8')
        .replace(/"(model_provider(?:_id)?)":"openai"/g, '"$1":"openai_chatgpt_plan"')
        .replace(/^[^\n]+/, (line) => {
          const header = JSON.parse(line)
          expect(header.payload.cwd).toBe(repo.path)
          header.payload.cwd = run.worktree
          return JSON.stringify(header)
        })
      expect(original).toContain('"model_provider":"openai_chatgpt_plan"')
      writeFileSync(legacy, original)
      mkdirSync(dirname(hostSkill), { recursive: true })
      for (const file of [configPath, authPath, hostSkill, server])
        copyFileSync(join(old, relative(home, file)), file)

      req.signal = AbortSignal.timeout(20_000)
      expect((await execute(req)).summary).toBe('local fixture')
      expect(run.threadId).not.toBe(threadId)
      const fork = run.threadId!
      checkSession(fork)
      const migrated = join(home, 'sessions', rollout!)
      expect(readFileSync(migrated, 'utf8')).toBe(original)
      expect(JSON.stringify(calls[3].body.input)).toContain('local fixture')
      expect(JSON.stringify(calls[3].body.tools)).toContain('create_pull_request')
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('beforebefore')
      expect(req.approve).not.toHaveBeenCalled()
      // Exercise a real resumed CLI tool call without using any external GitHub account.
      git('remote', 'set-url', 'origin', 'https://github.com/demo/test.git')
      write(ctx, "UPDATE runs SET status='running',worktree=? WHERE id=?", run.worktree, run.id)
      const heads = vi
        .spyOn(await import('../server/task-remote.ts'), 'remoteHeads')
        .mockResolvedValue({ 'refs/heads/main': plan!.baseSha })
      const publish = vi
        .spyOn(await import('../server/pr-remote.ts'), 'publishPull')
        .mockResolvedValue('https://github.com/demo/test/pull/42')
      req.approve = vi.fn(async () => true)
      req.signal = AbortSignal.timeout(20_000)
      expect((await execute(req)).summary).toBe('local fixture')
      expect(run.threadId).toBe(fork)
      checkSession(fork)
      expect(calls.every((call) => call.auth === 'Bearer ' + access)).toBe(true)
      expect(readFileSync(legacy, 'utf8')).toBe(original)
      expect(readFileSync(configPath, 'utf8')).toBe(config)
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('beforebeforebefore')
      expect(JSON.stringify(calls[7].body.input)).toContain('https://github.com/demo/test/pull/42')
      expect(req.approve).toHaveBeenCalledTimes(1)
      expect(req.approve).toHaveBeenCalledWith(
        expect.stringContaining('sandbox.txt'),
        expect.any(AbortSignal),
      )
      expect(publish).toHaveBeenCalledTimes(1)
      await discard(ctx, repo, run)
      write(ctx, "UPDATE runs SET status='discarded' WHERE id=?", run.id)

      // An authorized task can only draft during its turn. The Worker publishes
      // once after the final response and leaves acceptance to the user.
      const start = calls.length
      const draft = { title: '修复断线重连', body: '已验证重连后的同步结果。' }
      scripted.set(start + 1, {
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'echo restored > reconnect.txt' }),
      })
      scripted.set(start + 2, {
        namespace: 'mcp__mybrain_pr',
        name: 'prepare_pull_request',
        arguments: JSON.stringify(draft),
      })
      const prUrl = 'https://github.com/demo/test/pull/43'
      const postedAt: number[] = []
      publish.mockClear().mockImplementation(async () => {
        postedAt.push(calls.length)
        return prUrl
      })
      write(ctx, "INSERT INTO issues VALUES('auto','project','重连','todo',NULL,1,1,NULL,NULL,NULL)")
      const task = propose(
        ctx,
        'auto',
        repo.id,
        '修复重连',
        '验证同步',
        await previewGit(ctx, repo, { baseRef: 'origin/main' }),
        '重连',
        'pr',
      )
      act(ctx, task, 'confirm')
      const approve = vi.fn(async () => false)
      await runNext(ctx, (request) =>
        execute({
          ...request,
          approve,
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
        }),
      )
      const delivered = details(ctx, task).run
      expect(delivered.status, delivered.summary).toBe('review')
      expect(delivered).toMatchObject({ delivery: 'pr', prUrl, summary: expect.stringContaining(prUrl) })
      const tools = JSON.stringify(calls[start].body.tools)
      expect(tools).toContain('prepare_pull_request')
      expect(tools).not.toContain('create_pull_request')
      expect(JSON.stringify(calls[start + 2].body.input)).toContain('已记录 PR 草稿')
      expect(approve).not.toHaveBeenCalled()
      expect(postedAt).toEqual([start + 3])
      const publication = publish.mock.calls[0][1]
      expect(publication).toMatchObject({
        ...draft,
        base: 'main',
        head: 'mybrain/' + task,
        parent: plan!.baseSha,
      })
      expect(git('show', publication.revision + ':reconnect.txt')).toBe('restored')
      expect(all(ctx, "SELECT prUrl,status FROM issues WHERE id='auto'")).toEqual([
        { prUrl, status: 'review' },
      ])
      heads.mockRestore()
      publish.mockRestore()
      await discard(ctx, repo, delivered)
      write(ctx, "UPDATE runs SET status='discarded' WHERE id=?", task)

      // Same host app-server, account, skills and MCP, fresh autonomous
      // thread, real Git tree and an independent, offline Linux test runner.
      if (process.env.MYBRAIN_TEST_HOST_CACHE === '1') {
        const { setFollowupProject, followupSnapshot } = await import('../server/followups.ts')
        const { setRepairPolicy, repairSnapshot, repairDetails, messageRepair } =
          await import('../server/repair-policy.ts')
        const { runNextRepair } = await import('../server/repair-worker.ts')
        const projectId = repo.projectId
        setFollowupProject(ctx, { projectId, enabled: true })
        writeFileSync(join(repo.path, 'store.js'), 'module.exports = 0\n')
        writeFileSync(
          join(repo.path, 'baseline.test.js'),
          "require('node:test')('baseline',()=>require('node:assert')(require('./store')>=0))\n",
        )
        writeFileSync(
          join(repo.path, 'package.json'),
          JSON.stringify({ name: 'bookmarks', scripts: { test: 'node --test' } }),
        )
        writeFileSync(
          join(repo.path, 'pnpm-lock.yaml'),
          "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
        )
        git('add', '--', 'store.js', 'baseline.test.js', 'package.json', 'pnpm-lock.yaml')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'bookmark')
        const base = git('rev-parse', 'HEAD')
        await setRepairPolicy(ctx, {
          projectId,
          repoId: repo.id,
          mode: 'auto',
          generation: null,
          branch: git('branch', '--show-current'),
          recipe: 'pnpm',
          commands: ['pnpm test'],
          download: false,
        })
        const input = '离线重启后所有书签丢了'
        write(ctx, "INSERT INTO messages VALUES('report',?,'user',?,?)", projectId, input, Date.now())
        messageRepair(ctx, projectId, 'report', input)
        repairStart = calls.length
        expect(await runNextRepair(ctx)).toBe(true)
        const [row] = repairSnapshot(ctx).repairs
        const repaired = repairDetails(ctx, row.id, projectId)
        expect(row.status, JSON.stringify([row.summary, repaired.receipts])).toBe('review')
        expect(repaired.threadId).toBeTruthy()
        expect(repaired.threadId).not.toBe(run.threadId)
        expect(repaired.receipts.map((t) => t.code)).toEqual([0, 0, 1, 1, 0, 0])
        expect(calls.slice(repairStart)).toHaveLength(6)
        expect(JSON.stringify(calls[repairStart].body.tools)).not.toContain('create_pull_request')
        expect(JSON.stringify(calls[repairStart].body)).toContain('阶段一')
        expect(JSON.stringify(calls[repairStart + 3].body)).toContain('阶段二')
        expect(JSON.stringify(calls[repairStart + 3].body)).toContain('local fixture')
        expect(JSON.stringify(calls[repairStart + 4].body.input)).toContain('host MCP ready')
        expect(git('rev-parse', 'HEAD')).toBe(base)
        expect(git('rev-parse', row.branch)).toBe(row.tip)
        expect(readFileSync(configPath, 'utf8')).toBe(config)
        expect(followupSnapshot(ctx).followups[0]).toMatchObject({
          repairId: row.id,
          kind: 'repair',
          hasDiff: true,
        })
      }
    } finally {
      http.closeAllConnections()
      http.close()
    }
  }, 45_000)
