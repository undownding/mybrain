import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  ArrowUpRight,
  BellRing,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  Ellipsis,
  FileCheck2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Link2,
  MessageSquareReply,
  ShieldQuestion,
  X,
} from 'lucide-react'
import type { Followup, FollowupRef, Project, RepairSummary } from '../server/contracts'
import { ago, useUI } from './common'
import type { useChatAttachments } from './ChatAttachments'
import { FeedbackButtons, InterventionPreferences } from './InterventionPreferences'
import { RepairSettings } from './RepairSettings'
import './followups.css'

const kinds = {
  repair: ['自主修复', FileCheck2],
  approval: ['等待审批', ShieldQuestion],
  blocked: ['任务受阻', CircleAlert],
  failed: ['执行失败', CircleAlert],
  interrupted: ['意外中断', CircleAlert],
  review: ['等你验收', FileCheck2],
  merged: ['合并后复测', GitPullRequest],
  progress: ['备忘有进展', Link2],
  integration: ['待整合', GitMerge],
  conflict: ['决策待核对', CircleAlert],
} as const
function kindInfo(card: Followup, repair?: RepairSummary) {
  if (card.kind === 'repair' && repair) {
    if (repair.status === 'review') return ['修复完成 · 等你验收', FileCheck2] as const
    if (repair.status === 'quiet') return [repair.stage, CircleAlert] as const
    return ['自主修复 · ' + repair.stage, CircleAlert] as const
  }
  if (card.kind === 'progress' && card.issueId) return ['事项有进展', Link2] as const
  return kinds[card.kind]
}
type Action = FollowupRef['followupAction']
const actionName = { continue: '补充并继续', integrate: '预览整合', retest: '拟定补测' }
type Respond = (card: Followup, action?: Action) => void

export function FollowupLinks({ notices = false }: { notices?: boolean } = {}) {
  const { data, focusFollowup } = useUI()
  const links = data.followups.filter((c) => !notices || c.delivery !== 'today')
  if (!links.length) return null
  return (
    <section className="followupLinks" aria-label="白龙跟进">
      <h2>
        <BellRing size={17} />
        白龙跟进 <small>{links.length}</small>
      </h2>
      {links.map((card) => {
        const [label, Icon] = kindInfo(
          card,
          card.repairId ? data.repairs.find((r) => r.id === card.repairId) : undefined,
        )
        return (
          <button className="entry" key={card.id} onClick={() => focusFollowup(card)}>
            <Icon size={17} />
            <span className="grow">
              <b>{card.title}</b>
              <small>
                {data.projects.find((p) => p.id === card.projectId)?.name} · {label}
                {card.delivery === 'today' ? ' · 仅今日' : ''}
              </small>
            </span>
            <ChevronRight size={16} />
          </button>
        )
      })}
    </section>
  )
}

export function FollowupSettings({ project }: { project: Project }) {
  const { data, save } = useUI()
  const [busy, setBusy] = useState(false)
  const projectId = project.id
  const watch = data.followupProjects.find((s) => s.projectId === projectId)
  const enabled = !!watch
  const muted = data.followupMuted.filter((m) => m.projectId === projectId)
  async function change(path: string, body: object, message: string) {
    if (
      path === 'project' &&
      enabled &&
      data.repairPolicies.some((p) => p.projectId === projectId) &&
      !confirm('关闭主动发现将撤销本项目的所有仓库授权，并停止排队或执行中的自主修复。继续吗？')
    )
      return
    setBusy(true)
    try {
      await save('/followups/' + path, body, message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <section className="panel pad followupSettings">
        <div className="heading">
          <h2>
            <BellRing size={18} />
            主动发现
          </h2>
          <button
            role="switch"
            aria-label="开启本项目主动发现"
            aria-checked={enabled}
            disabled={busy}
            onClick={() =>
              change(
                'project',
                { projectId, enabled: !enabled },
                enabled ? '已暂停主动发现' : '已开启主动发现',
              )
            }
          >
            <i />
            {enabled ? '已开启' : '已关闭'}
          </button>
        </div>
        <p>白龙会主动交接你已交办的任务，包括审批、受阻和待验收结果。</p>
        <p>
          开启后，每天 08:00–23:00（{data.settings.timezone}）约每 15 分钟检查事项中明确关联的
          PR，合并后核对验收记录。
        </p>
        <p>
          白龙也会在验收 30 分钟后核对未整合的变更，并将新导入的 Codex 进展与项目备忘、事项和历史决策对照。
        </p>
        <p>
          需要判断语义时，会把相关原文片段和摘要交给已连接的
          ChatGPT。此开关仅授权发现与提醒。自主修复需为仓库单独开启。
        </p>
        {watch && (
          <div className="followupStatus" role="status">
            {watch.watching
              ? '关注中 · ' + watch.watching + ' 个 PR'
              : '在未完成事项中添加已绑定仓库的完整 PR 链接，即可关注合并进展。'}
            {!!watch.checkedAt && <small>上次核对 · {ago(watch.checkedAt)}</small>}
            {!data.github ? (
              <small>尚未连接 GitHub，请检查 gh 登录或设置中的只读令牌。</small>
            ) : (
              !!watch.retrying && <small>{watch.retrying} 个 PR 暂时无法核对，稍后会自动重试。</small>
            )}
          </div>
        )}
        {!data.settings.codexSessions && <p>目前未开启「整理 Codex 会话」，不会从外部会话发现新进展。</p>}
        {!data.connected && <p>未连接 ChatGPT，仅显示本地能够核实的结果。</p>}
        {!!muted.length && (
          <div className="mutedList">
            <b>已停止跟进</b>
            {muted.map((m) => (
              <div className="entry" key={m.subject}>
                <span className="grow">{m.title}</span>
                <button
                  className="textBtn"
                  disabled={busy}
                  onClick={() => change('resume', { subject: m.subject, projectId }, '已恢复跟进')}
                >
                  恢复跟进
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
      <RepairSettings projectId={projectId} enabled={enabled} />
      <InterventionPreferences projectId={projectId} />
    </>
  )
}

function FollowupCard({ card, respond, busy }: { card: Followup; respond: Respond; busy: boolean }) {
  const { data, open, save, refresh } = useUI()
  const [working, setWorking] = useState(false)
  const [more, setMore] = useState(false)
  const options = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (more) options.current?.scrollIntoView({ block: 'nearest' })
  }, [more])
  const repair = card.repairId ? data.repairs.find((r) => r.id === card.repairId) : undefined
  const [label, Icon] = kindInfo(card, repair)
  const { id, version, kind } = card
  const urgent = kind === 'approval'
  const project = data.projects.find((p) => p.id === card.projectId)
  const repo = data.repos.find((r) => r.id === card.repoId)
  const link =
    kind === 'review' ? (card.hasDiff ? '查看变更' : '查看结果') : urgent ? '查看审批' : '执行详情'
  const action: Action =
    kind === 'integration'
      ? 'integrate'
      : kind === 'merged' && repo?.path
        ? 'retest'
        : ['review', 'blocked', 'failed', 'interrupted'].includes(kind)
          ? 'continue'
          : undefined
  async function handle(action: 'snooze' | 'dismiss' | 'stop') {
    if (
      action === 'stop' &&
      !confirm('停止跟进「' + card.title + '」？不会终止执行。可在项目的「白龙跟进」中恢复。')
    )
      return
    setWorking(true)
    const message =
      action === 'stop'
        ? '已停止跟进'
        : action === 'dismiss'
          ? '已忽略本次跟进'
          : urgent
            ? '已暂缓，将在审批过期前再次提醒'
            : '已暂缓 1 小时'
    try {
      if (!(await save('/followups/action', { id, version, action }, message)))
        await refresh().catch(() => {})
    } finally {
      setWorking(false)
    }
  }
  return (
    <article
      className={'followupCard followup-' + kind}
      data-followup={id}
      aria-label={label + ' · ' + card.title}
      tabIndex={-1}
    >
      <div className="followupMeta">
        <span>
          <Icon size={16} />
          {label}
        </span>
        {card.scope === 'today' && <b className="truncate">{project?.name}</b>}
        <time dateTime={new Date(card.createdAt).toISOString()}>
          {card.expiresAt
            ? Math.max(1, Math.ceil((card.expiresAt - data.now) / 60000)) + ' 分钟内处理'
            : ago(card.createdAt)}
        </time>
      </div>
      <h3>{card.title}</h3>
      {card.detail === 'brief' && card.text.length > 75 ? (
        <details className="followupProof">
          <summary>{card.text.slice(0, 75)}…</summary>
          <p>{card.text}</p>
        </details>
      ) : (
        <p>{card.text}</p>
      )}
      {repair?.status === 'review' && repair.tip && (
        <div className="repairRef">
          <GitBranch size={14} />
          <code>{repair.branch}</code>
          <code>{repair.tip.slice(0, 12)}</code>
        </div>
      )}
      {!!card.evidence.length && (
        <details
          className="followupProof"
          open={card.detail === 'full' || (card.detail === 'tests' && kind === 'repair') || undefined}
          onToggle={(e) => {
            if (e.currentTarget.open)
              e.currentTarget.closest('article')?.scrollIntoView({ block: 'nearest' })
          }}
        >
          <summary>
            <ChevronDown size={14} />
            查看依据
          </summary>
          {card.evidence.map((proof, i) => (
            <div key={i}>
              <strong>{proof.label}</strong>
              {proof.url ? (
                <a target="_blank" rel="noreferrer" href={proof.url}>
                  {proof.text}
                  <ArrowUpRight size={14} />
                </a>
              ) : (
                proof.text
              )}
            </div>
          ))}
        </details>
      )}
      <div className="followupActions">
        {card.repairId && (
          <>
            <button
              className="btn"
              onClick={() =>
                open({
                  type: 'repair',
                  id: card.repairId,
                  pid: card.projectId,
                  showDiff: !urgent && card.hasDiff,
                  handoff: { id, version },
                })
              }
            >
              {urgent ? '查看审批' : card.hasDiff ? '查看变更' : '执行详情'}
            </button>
            {!urgent && (
              <button
                className="textBtn"
                onClick={() =>
                  open({
                    type: 'repair',
                    id: card.repairId,
                    pid: card.projectId,
                    showTests: true,
                    handoff: { id, version },
                  })
                }
              >
                查看测试
              </button>
            )}
          </>
        )}
        {card.runId && (
          <button
            className="btn"
            onClick={() =>
              open({
                type: 'run',
                id: card.runId,
                showDiff: kind === 'review' && card.hasDiff,
                handoff: { id, version },
              })
            }
          >
            {link}
          </button>
        )}
        {!card.runId && card.issueId && (
          <button className="btn" onClick={() => open({ type: 'issue', id: card.issueId })}>
            查看事项
          </button>
        )}
        {card.memoryId && (
          <button className="btn" onClick={() => open({ type: 'memory', id: card.memoryId })}>
            {kind === 'conflict' ? '查看决策' : '查看备忘'}
          </button>
        )}
        {action && (
          <button className="textBtn" disabled={busy} onClick={() => respond(card, action)}>
            {actionName[action]}
          </button>
        )}
        <button className="textBtn" disabled={busy} onClick={() => respond(card)}>
          <MessageSquareReply />
          回复
        </button>
        <button
          className="icon"
          aria-label="更多跟进操作"
          aria-expanded={more}
          onClick={() => setMore((v) => !v)}
        >
          <Ellipsis size={18} />
        </button>
      </div>
      {more && (
        <div className="followupActions followupMore" ref={options}>
          <FeedbackButtons card={card} key={id + version} />
          {(!card.expiresAt || card.expiresAt - data.now > 60_000) && (
            <button className="textBtn" disabled={working} onClick={() => handle('snooze')}>
              <Clock3 />
              {urgent ? '稍后提醒' : '1 小时后提醒'}
            </button>
          )}
          <button className="textBtn" disabled={working} onClick={() => handle('dismiss')}>
            <CircleCheck />
            忽略本次
          </button>
          <button className="textBtn" disabled={working} onClick={() => handle('stop')}>
            停止跟进
          </button>
        </div>
      )}
    </article>
  )
}

export function useFollowupChat(
  scope: string,
  log: RefObject<HTMLDivElement | null>,
  timeline: { createdAt?: number }[],
  attachments: ReturnType<typeof useChatAttachments>,
  draft: string,
  type: (text: string) => void,
  busy: boolean,
  ready = true,
  scrolled = false,
) {
  const { data, focusedFollowup, focusFollowup, notify, open } = useUI()
  const [ref, select] = useState<FollowupRef>()
  const displayed = useRef(new Set<string>())
  const [opened, setOpened] = useState<string>()
  useLayoutEffect(() => {
    setOpened(undefined)
  }, [scope])
  useLayoutEffect(() => {
    if (focusedFollowup) setOpened(focusedFollowup)
  }, [scope, focusedFollowup])
  const cards = data.followups.filter((c) => c.scope === scope && (!c.expiresAt || c.expiresAt > data.now))
  const card = cards.find((c) => c.id === ref?.followupId && c.version === ref?.version)
  const action = ref?.followupAction
  const stale = !!ref && !card
  const active = focusedFollowup
  const hold = busy || scrolled || !!draft || !!attachments.files.length
  const shown = cards
    .filter(
      (c) =>
        ready &&
        (c.delivery !== 'today' || c.id === active || c.id === opened || ref?.followupId === c.id) &&
        (!hold || displayed.current.has(c.id) || c.id === active),
    )
    .sort((a, b) => a.createdAt - b.createdAt)
  const key = shown.map((c) => c.id).join(',')
  useLayoutEffect(() => {
    displayed.current = new Set(shown.map((c) => c.id))
  }, [key])
  useEffect(() => {
    if (!active || !shown.some((c) => c.id === active)) return
    const frame = requestAnimationFrame(() => {
      const el = log.current?.querySelector<HTMLElement>('[data-followup="' + active + '"]')
      if (!el) return
      el.scrollIntoView({ block: 'center' })
      el.focus({ preventScroll: true })
      focusFollowup()
    })
    return () => cancelAnimationFrame(frame)
  }, [active, key, log])
  const respond: Respond = (c, followupAction) => {
    if (busy) return
    if (followupAction && attachments.files.length)
      return notify('请先处理输入框中的附件，再准备这项操作。')
    if (
      followupAction &&
      draft.trim() &&
      (followupAction !== 'continue' || (ref && ref.followupId !== c.id))
    )
      return notify('输入框里已有草稿。请先处理草稿，再准备这项操作。')
    select({ followupId: c.id, version: c.version, followupAction })
    attachments.memo(false)
    if (!draft.trim()) {
      if (followupAction === 'integrate') type(('整合 ' + c.title).slice(0, 200))
      if (followupAction === 'retest') {
        const link = c.evidence.find((e) => e.url)?.url
        type(
          '请先核对本地版本是否包含 ' +
            (link ?? '关联 PR') +
            ' 的合并变更。无法确认时说明原因并停止，确认后逐项复测并报告结果。\n' +
            (c.retest ?? []).join('\n'),
        )
      }
    }
    attachments.input.current?.focus()
  }
  const waiting = ready && cards.find((c) => c.kind === 'approval' && (scrolled || !shown.includes(c)))
  // Insert the ephemeral cards into the log by time, without creating fake
  // user/assistant pairs, changing pagination cursors, or replaying a turn.
  const placements = Map.groupBy(shown, (c) => {
    const index = timeline.findIndex((m) => m.createdAt === undefined || m.createdAt > c.createdAt)
    return index < 0 ? timeline.length : index
  })
  const limits = { continue: 5000, integrate: 200, retest: 9000 }
  return {
    ref,
    stale,
    key,
    clear: () => select(undefined),
    // The submitted quote belongs only to the snapshot being restored.
    // A new draft written during a stream keeps its own text and target.
    restoreDraft() {
      if (attachments.restore(type)) select(ref)
    },
    maxLength: action ? limits[action] : 10000,
    placeholder:
      action === 'continue'
        ? '补充原任务的要求，发送后预览…'
        : action === 'integrate'
          ? '输入本地提交说明…'
          : action === 'retest'
            ? '填写复测要求…'
            : ref
              ? '回复这条跟进…'
              : undefined,
    at: (index: number) =>
      placements.get(index)?.map((c) => <FollowupCard key={c.id} card={c} busy={busy} respond={respond} />),
    marker: (
      <>
        {waiting && (
          <button
            type="button"
            className="followupWaiting"
            onClick={() =>
              open({
                type: waiting.repairId ? 'repair' : 'run',
                id: waiting.repairId || waiting.runId,
                pid: waiting.projectId,
                handoff: { id: waiting.id, version: waiting.version },
              })
            }
          >
            <ShieldQuestion size={15} />
            等待审批 <span className="truncate">{waiting.title}</span>
            <ChevronRight size={15} />
          </button>
        )}
        {ref && !busy && (
          <div className={'followupReply' + (stale ? ' stale' : '')}>
            <MessageSquareReply size={15} />
            <b>{stale ? '跟进已变化' : action ? actionName[action] : '回复'}</b>
            <span className="truncate">{stale ? '请取消引用后重新选择' : card?.title}</span>
            <button
              type="button"
              className="icon"
              aria-label="取消跟进引用"
              onClick={() => select(undefined)}
            >
              <X size={15} />
            </button>
          </div>
        )}
      </>
    ),
  }
}
