import { useEffect, useRef, useState } from 'react'
import { ChevronRight, ExternalLink } from 'lucide-react'
import type { RepairDetails, TestReceipt } from '../server/contracts'
import { date, Empty, useUI, type Popup } from './common'
import { DiffView, threadUuid } from './Runs'
import { splitDiff } from './run-diff'
import { api } from './ui'

const phases: Record<TestReceipt['phase'], string> = {
  prepare: '准备依赖',
  baseline: '原始基线',
  reproduction: '复现',
  verification: '修复后',
  regression: '回归',
}
function Receipts({ items }: { items: TestReceipt[] }) {
  if (!items.length) return <Empty>尚无测试回执</Empty>
  const prep = items.findLast((r) => r.phase === 'prepare' && r.code === 0)
  return (
    <section className="repairReceipts">
      {prep && <div className="runCriteria">{prep.output.split('\n')[0]}</div>}
      {items.map((r, i) => {
        const failed = r.code !== 0
        const label = r.code === null ? '中断' : !failed ? '通过' : '退出码 ' + r.code
        return (
          <details key={i} open={i === items.length - 1 || undefined}>
            <summary>
              <ChevronRight size={14} />
              <b>{phases[r.phase]}</b>
              <code>{r.command}</code>
              <span className={failed ? (r.phase === 'reproduction' ? '' : 'danger') : 'added'}>
                {label}
              </span>
            </summary>
            <small>
              用时 {(r.elapsed / 1000).toFixed(2)} 秒 · Git 文件树 {r.tree.slice(0, 12)}
            </small>
            <pre>{r.output || '没有输出'}</pre>
          </details>
        )
      })}
    </section>
  )
}

type Preview = { root: string; branch: string; base: string; tip: string; diff: string; preview: string }
const tabs = { summary: '结果', diff: '变更', tests: '测试', log: '执行记录' }
const actions = {
  allow: '允许本次',
  deny: '拒绝',
  continue: '继续修复',
  stop: '停止执行',
  accept: '验收修复',
  preview: '预览整合',
  integrate: '确认快进整合',
  discard: '放弃修复',
  cleanup: '清理临时分支',
}
export function RepairModal({ id, projectId, popup }: { id: string; projectId: string; popup: Popup }) {
  const { data, refresh, notify } = useUI()
  const [item, set] = useState<RepairDetails>()
  const [origin, bind] = useState(popup.handoff)
  const [failure, fail] = useState('')
  const [busy, work] = useState(false)
  const [draft, type] = useState('')
  const [more, expand] = useState(false)
  const [target, preview] = useState<Preview>()
  const [tab, view] = useState<keyof typeof tabs>(
    popup.showTests ? 'tests' : popup.showDiff ? 'diff' : 'summary',
  )
  const content = useRef<HTMLDivElement>(null)
  const row = data.repairs.find((r) => r.id === id)
  const [generation, reload] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    api<RepairDetails>('/repairs/detail', { id, projectId }, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) {
          set(result)
          fail('')
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) fail((e as Error).message)
      })
    return () => abort.abort()
  }, [generation, id, projectId, row?.revision, row?.updatedAt])
  useEffect(() => {
    content.current?.scrollTo(0, 0)
  }, [tab, target])
  const expired =
    origin &&
    !data.followups.some((c) => c.id === origin.id && c.version === origin.version && c.repairId === id)
  if (failure || !item)
    return (
      <Empty>
        {failure || '正在读取执行记录…'}
        {failure && (
          <button className="textBtn" onClick={() => reload((x) => x + 1)}>
            重试
          </button>
        )}
      </Empty>
    )
  const { status, worktree, approval, revision, tip, baseSha, threadId } = item
  const active = ['running', 'queued', 'approval'].includes(status)
  const resume =
    ['review', 'blocked', 'quiet', 'interrupted', 'stopped'].includes(status) && item.canContinue
  const stale = !!expired || !!(row && row.revision > revision)
  async function send(action: keyof typeof actions) {
    if (busy || stale) return
    if (
      (action === 'discard' || action === 'cleanup') &&
      worktree &&
      !confirm(
        '确认删除白龙的临时工作树和本地分支 ' + item!.branch + '？此操作将移除该工作树内的修复内容。',
      )
    )
      return
    if (action === 'stop' && !confirm('停止本次自主修复并保留现场？')) return
    work(true)
    try {
      const result = await api<Preview>('/repairs/action', {
        id,
        projectId,
        revision,
        action,
        handoff: origin,
        approvalId: approval?.id,
        followup: action === 'continue' ? draft.trim() : undefined,
        preview: action === 'integrate' ? target?.preview : undefined,
      })
      if (action === 'preview') {
        preview(result)
        view('diff')
        return
      }
      bind(undefined)
      preview(undefined)
      expand(false)
      type('')
      view('summary')
      reload((x) => x + 1)
      await refresh()
      notify(
        action === 'accept'
          ? '已验收，原分支仍保持不变'
          : action === 'integrate'
            ? '已快进本地分支，未推送'
            : action === 'continue'
              ? '已提交补充要求'
              : '操作已记录',
      )
    } catch (e) {
      notify((e as Error).message)
      preview(undefined)
      reload((x) => x + 1)
      await refresh().catch(() => {})
    } finally {
      work(false)
    }
  }
  const button = (action: keyof typeof actions, style = 'btn') => (
    <button className={style} disabled={busy || stale} type="button" onClick={() => send(action)}>
      {actions[action]}
    </button>
  )
  return (
    <div className="runModal repairModal">
      <div className="runHeading">
        <h3>{item.title}</h3>
      </div>
      <p className="runByline">
        <small>
          {item.stage} · {data.repos.find((r) => r.id === item.repoId)?.slug || item.baseRef} ·{' '}
          {date(item.updatedAt, true)}
        </small>
      </p>
      <div className="tabs runTabs">
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => view(t)}>
            {tabs[t]} {t === 'tests' && <small>{item.receipts.length}</small>}
          </button>
        ))}
      </div>
      <div className="runContents" ref={content}>
        {tab === 'summary' && (
          <div className="runBody">
            <p>{item.summary}</p>
            {status === 'review' && (
              <div className="runCriteria">
                验收只记录你的认可。确认整合后才会快进本地 {item.baseRef}，不会推送或关闭事项。
              </div>
            )}
            <section className="runInfo">
              <p>触发依据和补充要求</p>
              <p>{item.goal}</p>
              <p>
                基准分支 ·{' '}
                <code>
                  {item.baseRef} {baseSha.slice(0, 12)}
                </code>
              </p>
              {(worktree || tip) && (
                <p>
                  {worktree ? '临时分支' : '原临时分支'} · <code>{item.branch}</code>
                </p>
              )}
              {tip && (
                <p>
                  已验证提交 · <code>{tip}</code>
                </p>
              )}
              {worktree && (
                <p>
                  工作树 · <code>{worktree}</code>
                </p>
              )}
              {threadId && (
                <p>
                  Codex 会话 · <code>{threadId}</code>
                </p>
              )}
              {threadId && threadUuid.test(threadId) && (
                <a className="btn" href={`codex://threads/${threadId}`}>
                  在 Codex 打开 <ExternalLink size={14} />
                </a>
              )}
            </section>
          </div>
        )}
        {tab === 'diff' && <DiffView key={revision} files={splitDiff(target?.diff ?? item.diff)} />}
        {tab === 'tests' && <Receipts items={item.receipts} />}
        {tab === 'log' && (
          <ol className="runLog">
            {item.events
              .slice()
              .reverse()
              .map((e, i) => (
                <li key={i}>
                  <time>{date(e.at, true)}</time>
                  <span>·</span>
                  <p>{e.text}</p>
                </li>
              ))}
          </ol>
        )}
      </div>
      <div className="repairControls">
        {stale ? (
          <p>这条跟进已变化。请从执行记录重新打开。</p>
        ) : target ? (
          <div className="runCriteria">
            <b>快进本地 {target.branch}</b>
            <p>
              {target.root} · {target.base.slice(0, 12)} → {target.tip.slice(0, 12)}
            </p>
            <small>仅在基准分支、工作区和已验收的提交均未变化时执行。不会推送或部署。</small>
            <div className="followupActions">
              {button('integrate', 'btn primary')}
              <button className="textBtn" disabled={busy} onClick={() => preview(undefined)}>
                取消整合
              </button>
            </div>
          </div>
        ) : more ? (
          <div>
            <label>
              补充要求
              <textarea
                className="field"
                autoFocus
                maxLength={2000}
                value={draft}
                onChange={(e) => type(e.target.value)}
                placeholder="继续使用原分支和 Codex 会话…"
              />
            </label>
            <div className="followupActions">
              {button('continue', 'btn primary')}
              <button className="textBtn" disabled={busy} onClick={() => expand(false)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            {approval && (
              <div className="runApproval">
                <strong>{approval.decision === undefined ? '等待审批' : '已提交决定'}</strong>
                <p>{approval.description}</p>
                {approval.decision === undefined && <small>有效至 {date(approval.expiresAt, true)}</small>}
              </div>
            )}
            <div className="followupActions">
              {approval && approval.decision === undefined && (
                <>
                  {button('allow', 'btn primary')}
                  {button('deny')}
                </>
              )}
              {active && button('stop', 'textBtn danger')}
              {status === 'review' && button('accept', 'btn primary')}
              {status === 'accepted' && button('preview', 'btn primary')}
              {resume && (
                <button className="btn" disabled={busy} onClick={() => expand(true)}>
                  补充并继续
                </button>
              )}
              {!active &&
                !['discarded', 'integrated', 'observed'].includes(status) &&
                button('discard', 'textBtn danger')}
              {status === 'integrated' && worktree && button('cleanup')}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
