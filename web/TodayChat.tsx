import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DiscoveryButton } from './Discovery'
import type { Activity } from '../server/chat-activity'
import { ActivitySteps, MarkdownReply, SearchSources } from './ChatReply'
import { chatStream, type ChatFrame } from './chat-stream'
import { chatScroll } from './chat-scroll'
import { chatRequest } from './chat-request'
import { ChatOperations } from './ChatOperations'
import { useFollowupChat } from './Followups'
import {
  encodeAttachments,
  LocalAttachments,
  MessageAttachments,
  useChatAttachments,
} from './ChatAttachments'
import type { ChatAttachment } from '../server/contracts'
import {
  ArrowUp,
  ArrowDown,
  ChevronRight,
  FolderPlus,
  CalendarCheck,
  RotateCcw,
  Square,
  Sparkles,
  NotebookPen,
} from 'lucide-react'
import type { TodayMessage } from '../server/today'
import { url } from './ui'
import { useUI, type Popup } from './common'
import './today-chat.css'

type History = { messages: TodayMessage[]; hasMore: boolean; expiresAt: number | null }
type StreamEvent = {
  activities?: Activity[]
  sources?: TodayMessage['sources']
  delta?: string
  mood?: string
  done?: boolean
  stopped?: boolean
  userId?: number
  replyId?: number
  memo?: TodayMessage['memo']
  error?: string
}

async function checked(response: Response) {
  if (response.status === 401) window.dispatchEvent(new Event('expired'))
  if (!response.ok) {
    const err = await response.json().catch(() => null)
    throw Object.assign(Error(err?.message || '对话连接失败，请稍后重试。'), { code: err?.code })
  }
  return response
}

function ProjectChoice({
  action,
  text,
  attachments,
  memoDraft,
}: {
  action: 'memo' | 'dispatch'
  text: string
  attachments?: ChatAttachment[]
  memoDraft?: Popup['memoDraft']
}) {
  const { data, open, notify } = useUI()
  const [pid, choose] = useState('')
  const [loading, setLoading] = useState(false)
  async function forward() {
    setLoading(true)
    try {
      const files =
        attachments &&
        (await Promise.all(
          attachments.map(async (file) => {
            const response = await checked(await fetch(url('/attachments/' + file.id)))
            return new File([await response.blob()], file.name, { type: file.mime })
          }),
        ))
      open({
        type: 'quick',
        pid,
        query: text,
        files,
        memoDraft,
        action: action === 'memo' ? 'memo' : 'chat',
      })
    } catch {
      notify('附件读取失败，请重试。原消息仍在今日对话中。')
    } finally {
      setLoading(false)
    }
  }
  if (!data.projects.length)
    return (
      <button className="chatAction" onClick={() => open({ type: 'project' })}>
        创建项目
        <ChevronRight size={14} />
      </button>
    )
  return (
    <div className="today-chat-project">
      <select
        aria-label="选择归属项目"
        disabled={loading}
        value={pid}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="">选择项目</option>
        {data.projects.map((p) => (
          <option value={p.id} key={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <button className="chatAction" disabled={!pid || loading} onClick={forward}>
        {loading ? '正在读取附件…' : action === 'memo' ? '核对备忘' : '拟定任务'}
        <ChevronRight size={14} />
      </button>
    </div>
  )
}

type TimelineMessage = Pick<TodayMessage, 'id' | 'role'> & Partial<TodayMessage> & ChatFrame

const TodayBubble = memo(function TodayBubble({
  m,
  previous,
  files,
  syncHistory,
}: {
  m: TimelineMessage
  previous?: TodayMessage
  files?: File[]
  syncHistory: () => void
}) {
  const { data, open } = useUI()
  const memo = m.memo
  const source = m.memoDraft ?? (previous?.role === 'user' ? previous : undefined)
  if (m.role === 'system') return <div className="today-chat-boundary">{m.text}</div>
  return (
    <div
      className={'bubble ' + m.role}
      title={
        m.createdAt
          ? new Date(m.createdAt).toLocaleString('zh-CN', { timeZone: data.settings.timezone })
          : undefined
      }
    >
      {m.role === 'assistant' ? (
        <>
          <ActivitySteps items={m.activities || []} live={m.id < 0 && !m.text} />
          {m.text && <MarkdownReply text={m.text} fades={m.fades} sources={m.sources} />}
          {m.sources && <SearchSources sources={m.sources} />}
          <ChatOperations operations={m.operations} scope="today" onRefresh={syncHistory} />
        </>
      ) : (
        <>
          {files ? <LocalAttachments files={files} /> : <MessageAttachments files={m.attachments} />}
          {m.text}
        </>
      )}
      {m.role === 'assistant' && memo && data.memories.some((entry) => entry.id === memo.memoryId) && (
        <button
          className="chatAction max-w-full"
          onClick={() => open({ type: 'memory', id: memo.memoryId })}
        >
          <NotebookPen size={14} />
          <span className="truncate">查看 {memo.projectName} 备忘</span>
          <ChevronRight size={14} />
        </button>
      )}
      {m.role === 'assistant' && !memo && m.action && source && (
        <ProjectChoice
          action={m.action}
          text={source.text}
          attachments={source.attachments}
          memoDraft={m.memoDraft ? { id: m.id, onSaved: syncHistory } : undefined}
        />
      )}
      {m.role === 'assistant' && m.config && !m.operations?.length && (
        <a className="chatAction" href="#settings">
          核对变更
          <ChevronRight size={14} />
        </a>
      )}
    </div>
  )
})

export function TodayChat({ onSent }: { onSent: () => void }) {
  const { data, express, open, refresh, notify } = useUI()
  const endpoint = url('/chat')
  const [history, update] = useState<History>()
  const [draft, type] = useState('')
  const [activities, track] = useState<Activity[]>([])
  const [sources, setSources] = useState<TodayMessage['sources']>()
  const [scrolled, setScrolled] = useState(false)
  const [pending, setPending] = useState<{
    key: string
    reset: boolean
    text: string
    files: File[]
  } | null>(null)
  // Keep the reader's activity disclosure open when history arrives.
  const [localKeys, setLocalKeys] = useState<Record<number, string>>({})
  const attachments = useChatAttachments(false, data.connected, draft)
  const [reply, stream] = useState<ChatFrame>({ text: '' })
  const [error, report] = useState('')
  const [credential, setCredential] = useState(false)
  const [loadingOlder, paging] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const turns = useRef<HTMLDivElement>(null)
  const rail = useRef<HTMLDivElement>(null)
  const viewport = useRef<ReturnType<typeof chatScroll> | null>(null)
  const read = useRef<AbortController | null>(null)
  const turn = useRef<ReturnType<typeof chatRequest> | null>(null)
  const anchor = useRef<number | null>(null)
  const messages = history?.messages ?? []
  const timeline: TimelineMessage[] =
    pending && !pending.reset
      ? [
          ...messages,
          { id: -1, role: 'user', text: pending.text },
          { id: -2, role: 'assistant', ...reply, activities, sources },
        ]
      : messages
  const handoff = useFollowupChat(
    'today',
    log,
    timeline,
    attachments,
    draft,
    type,
    !!pending,
    !!history,
    scrolled,
  )

  // Only one fetch updates the timeline at a time. Prepending
  // history preserves the current viewport instead of jumping to the bottom.
  async function load(before?: number, finished?: AbortSignal) {
    read.current?.abort()
    const controller = (read.current = new AbortController())
    paging(!!before)
    try {
      const res = await checked(
        await fetch(endpoint + (before ? '?before=' + before : ''), { signal: controller.signal }),
      )
      const page: History = await res.json()
      if (controller.signal.aborted) return
      if (before && log.current) anchor.current = log.current.scrollHeight - log.current.scrollTop
      update((previous) => {
        if (!previous || !page.messages.length)
          return before && previous ? { ...previous, hasMore: false } : page
        if (before)
          return { ...previous, messages: [...page.messages, ...previous.messages], hasMore: page.hasMore }
        const older = previous.messages.filter((m) => m.id < page.messages[0].id)
        // A long absence can leave a gap. Drop the old slice rather than
        // pretend that two non-overlapping pages form a continuous history.
        if (!older.length || older.length === previous.messages.length) return page
        return { ...page, messages: [...older, ...page.messages], hasMore: previous.hasMore }
      })
    } catch (e) {
      if (!controller.signal.aborted) report((e as Error).message)
    } finally {
      if (!controller.signal.aborted) {
        read.current = null
        paging(false)
        if (finished && finished === turn.current?.signal) {
          turn.current = null
          setPending(null)
          stream({ text: '' })
        }
      }
    }
  }

  useEffect(() => {
    void load()
    function sync() {
      if (!document.hidden && !turn.current && !read.current) void load()
    }
    const timer = setInterval(sync, 15000)
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
      turn.current?.abort()
      turn.current = null
      read.current?.abort()
    }
  }, [endpoint])
  useLayoutEffect(() => {
    viewport.current = chatScroll(log.current!, turns.current!, rail.current!, setScrolled)
    return viewport.current.disconnect
  }, [])
  useLayoutEffect(() => {
    // A short answer can replace a taller activity while the banner is
    // resizing. Record the browser's clamped scrollTop in this commit,
    // before the next frame could mistake it for scrolling up by hand.
    viewport.current?.sync(anchor.current, !!pending)
    anchor.current = null
  }, [history, pending, reply, activities, sources, handoff.key])

  async function stop() {
    const controller = turn.current
    if (!controller || !pending || pending.reset) return
    const message = await controller.stop()
    if (message && turn.current === controller) notify(message)
  }

  async function submit(resetButton = false) {
    // Guard all entry points synchronously, including /reset and double clicks.
    if (turn.current || pending) return
    const text = resetButton ? '/reset' : draft.trim()
    const reset = resetButton || (!attachments.isNote && text.toLowerCase() === '/reset')
    if ((!text && !attachments.files.length) || (!reset && handoff.stale)) return
    const { files, ...request } = attachments.take(text, reset, handoff.ref)
    handoff.clear()
    read.current?.abort()
    paging(false)
    const controller = (turn.current = chatRequest(request.requestId))
    const signal = controller.signal
    viewport.current?.latest()
    track([])
    setSources(undefined)
    report('')
    setCredential(false)
    setPending({ key: request.requestId, text, reset, files })
    stream({ text: '' })
    if (!resetButton) type('')
    if (!reset) express('thinking')
    const output = chatStream(signal, stream)
    let complete = false
    try {
      const payload = await encodeAttachments(files)
      if (signal.aborted) return
      const res = await checked(await controller.post({ ...request, attachments: payload }))
      if (!res.body) throw Error('未收到回复，请刷新查看历史。')
      if (signal.aborted) return
      if (!reset) onSent()
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (signal.aborted) return
        buffer += done ? '\n' : value
        const chunks = buffer.split('\n')
        buffer = chunks.pop()!
        for (const line of chunks) {
          if (!line.trim()) continue
          const item: StreamEvent = JSON.parse(line)
          if (item.error) throw Error(item.error)
          if (item.delta) output.append(item.delta)
          if (item.activities) track(item.activities)
          if (item.sources) setSources(item.sources)
          if (item.mood) express(item.mood)
          if (item.done) {
            controller.finish(item.stopped)
            if (item.stopped) return
            complete = true
            const { userId, replyId } = item
            if (userId && replyId)
              setLocalKeys((previous) => ({
                ...previous,
                [userId]: request.requestId + 'user',
                [replyId]: request.requestId + 'assistant',
              }))
          }
        }
        if (done) break
      }
      if (!complete) throw Error('回复中断，请先核对历史记录。')
      await output.drain()
      if (signal.aborted) return
      attachments.sent()
      void refresh().catch(() => notify('暂时无法刷新工作台，请稍后重试。'))
    } catch (e) {
      if (signal.aborted) return
      setCredential((e as { code?: string }).code === 'credential')
      report((e as Error).message)
      if (!reset) handoff.restoreDraft()
    } finally {
      output.stop()
      if (turn.current === controller) {
        if (signal.aborted) {
          express('idle')
          if (!controller.submitted && !reset) handoff.restoreDraft()
          attachments.sent()
          void refresh().catch(() => notify('暂时无法刷新工作台，请稍后重试。'))
        }
        await load(undefined, signal)
      }
    }
  }

  const expired = history?.expiresAt != null && history.expiresAt <= data.now
  const syncHistory = useCallback(() => {
    if (!turn.current && !read.current) void load()
  }, [endpoint])
  const suggest = (text: string, memo = false) => {
    attachments.memo(memo)
    type(text)
    attachments.input.current?.focus()
  }
  return (
    <section
      className={'today-chat' + (attachments.dragging ? ' fileDrop' : '')}
      aria-label="白龙对话"
      {...attachments.events}
    >
      <div
        ref={log}
        role="log"
        aria-label="今日对话记录"
        aria-busy={!!pending}
        className="today-chat-log"
        tabIndex={0}
        onClickCapture={(e) => {
          // Leave the reader at the top of the content they just revealed.
          if (
            (e.target as Element).closest(
              '.foldToggle, .chatSteps summary, .followupCard summary, .followupCard [aria-expanded]',
            )
          )
            viewport.current?.pauseForCard()
        }}
      >
        <div className="chatScrollLayer" aria-hidden="true">
          <div className="chatScrollRail" ref={rail}>
            <div className="chatScrollThumb" />
          </div>
        </div>
        <div className="turns" ref={turns}>
          {history?.hasMore && (
            <button
              className="textBtn older"
              disabled={loadingOlder || !!pending}
              onClick={() => load(messages[0].id)}
            >
              {loadingOlder ? '正在加载…' : '查看更早的消息'}
            </button>
          )}
          {!messages.length && !pending && !error && (
            <div className="today-chat-empty">
              {!history ? (
                '正在读取对话…'
              ) : (
                <>
                  <h2>想从哪里开始？</h2>
                  <div className="starterActions">
                    <button onClick={() => suggest('今天有哪些事情需要优先推进？')}>
                      <CalendarCheck />
                      安排今天
                    </button>
                    {data.projects.length ? (
                      <button onClick={() => suggest('', true)}>
                        <NotebookPen />
                        记个备忘
                      </button>
                    ) : (
                      <button onClick={() => open({ type: 'project' })}>
                        <FolderPlus />
                        创建第一个项目
                      </button>
                    )}
                    {data.projects.length ? (
                      <button onClick={() => suggest('帮我回顾一下最近的项目进展')}>
                        <Sparkles />
                        回顾进展
                      </button>
                    ) : (
                      <DiscoveryButton />
                    )}
                  </div>
                </>
              )}
            </div>
          )}
          {timeline.flatMap((m, i) => [
            handoff.at(i),
            <TodayBubble
              key={m.id < 0 ? pending!.key + m.role : localKeys[m.id] || m.id}
              m={m}
              previous={messages[i - 1]}
              files={m.id === -1 ? pending?.files : undefined}
              syncHistory={syncHistory}
            />,
          ])}
          {handoff.at(timeline.length)}
          {expired && !pending && (
            <div className="today-chat-boundary">已闲置 24 小时，下一条消息将开始新的上下文</div>
          )}
        </div>
      </div>
      <div className="todayComposer">
        {scrolled && (
          <button aria-label="回到最新消息" className="goLatest" onClick={() => viewport.current?.latest()}>
            <ArrowDown size={17} />
          </button>
        )}
        {error && (
          <div role="alert" className="danger today-chat-error">
            {error}
            {credential && (
              <a className="textBtn" href="#settings/connection">
                设置连接
              </a>
            )}
            <button
              type="button"
              className="textBtn"
              onClick={() => {
                report('')
                syncHistory()
              }}
            >
              刷新记录
            </button>
          </div>
        )}
        <div className="today-chat-compose">
          {handoff.marker}
          {attachments.preview}
          <textarea
            {...attachments.textarea(type, submit)}
            aria-label="今日消息"
            placeholder={
              handoff.placeholder ?? (attachments.isNote ? '写下项目名和备忘内容…' : '给白龙发消息…')
            }
            rows={1}
            maxLength={handoff.maxLength}
          />
          <div className="composerActions">
            {!handoff.ref?.followupAction && attachments.picker}
            {!handoff.ref && attachments.memoButton}
            <div
              className="modelName"
              title={
                attachments.isNote
                  ? '本地备忘'
                  : data.connected
                    ? data.settings.model || 'ChatGPT'
                    : '本地模式'
              }
            >
              <i className="dot" />
              {attachments.isNote
                ? '本地备忘'
                : data.connected
                  ? data.settings.model || 'ChatGPT'
                  : '本地模式'}
            </div>
            {pending && !pending.reset ? (
              <button
                type="button"
                className="textBtn reset"
                aria-label="停止生成"
                title="停止生成，已完成的操作不会撤销"
                onClick={stop}
              >
                <Square size={14} fill="currentColor" />
                停止
              </button>
            ) : (
              <button
                type="button"
                className="textBtn reset"
                aria-label="重置上下文"
                title="重置上下文并保留聊天记录"
                disabled={!!pending || !history?.expiresAt || expired}
                onClick={() => submit(true)}
              >
                <RotateCcw size={14} />
                重置
              </button>
            )}
            <button
              type="button"
              className="send"
              aria-label="发送今日消息"
              disabled={!!pending || handoff.stale || (!draft.trim() && !attachments.files.length)}
              onClick={() => submit()}
            >
              <ArrowUp size={21} />
            </button>
          </div>
        </div>
        <p className="today-chat-hint">
          闲置 24 小时或发送 <code>/reset</code> 后重置上下文，保留历史。
        </p>
      </div>
    </section>
  )
}
