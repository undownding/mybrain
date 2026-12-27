import { ArrowUpRight, ChevronRight, GitPullRequest, SquareTerminal } from 'lucide-react'
import type { AppData, Issue, Run } from '../server/contracts'
import { evidenceText } from '../server/evidence-match'
import { ago, runStates, useUI } from './common'

const pullPattern = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b/i

// Only link explicit GitHub pull URLs. Never turn an issue number or a
// similarity match into an association or infer that a task was accepted.
function parsePull(text: string) {
  const match = text.match(pullPattern)
  if (!match || match[1].split('/').some((part) => /^\.+$/.test(part))) return
  return { url: match[0], slug: match[1], number: match[2] }
}

export function issuePull(issue: Issue) {
  return parsePull(issue.prUrl || evidenceText(issue))
}

function pullInfo(data: AppData, issue?: Issue, prUrl?: string | null) {
  const linked = (prUrl && parsePull(prUrl)) || (issue && issuePull(issue))
  if (!linked) return
  const saved = data.pulls.find((p) => p.url.toLowerCase() === linked.url.toLowerCase())
  return { ...linked, saved }
}

const pullStates: Record<string, string> = { merged: '已合并', closed: '已关闭', open: '进行中' }

export function PullLink({
  issue,
  label,
  prUrl,
}: {
  issue?: Issue
  label?: string
  prUrl?: string | null
}) {
  const { data } = useUI()
  const pr = pullInfo(data, issue, prUrl)
  if (!pr) return null
  const state = pr.saved && pullStates[pr.saved.state]
  return (
    <a
      className="pullLink"
      target="_blank"
      rel="noopener noreferrer"
      title={pr.slug + ' #' + pr.number + (state ? ' · ' + state : '') + '（在 GitHub 打开）'}
      href={pr.url}
      draggable={false}
    >
      <GitPullRequest size={15} />
      {label || 'PR #' + pr.number}
      <ArrowUpRight size={13} />
    </a>
  )
}

export function activeRun(runs: Run[], issue: Issue) {
  return runs.find(
    (r) => r.issueId === issue.id && ['review', 'approval', 'running', 'queued'].includes(r.status),
  )
}

const actions: Partial<Record<Run['status'], string>> = {
  review: '验收结果',
  approval: '处理审批',
  running: '查看进度',
  queued: '查看队列',
  proposed: '确认任务',
  interrupted: '查看中断',
  failed: '查看失败',
  accepted: '查看结果',
}

export function IssueActions({ issue }: { issue: Issue }) {
  const { data, open, save, express } = useUI()
  const active = activeRun(data.runs, issue)
  const run = active ?? data.runs.find((r) => r.issueId === issue.id)
  const pr = pullInfo(data, issue)
  const review =
    !active && issue.status !== 'done' && (issue.status === 'review' || pr?.saved?.state === 'merged')
  const label = run && actions[run.status]
  if (!pr && !label && !review) return null
  return (
    <div className="issueActions">
      <PullLink issue={issue} />
      {review ? (
        <button
          className="btn primary"
          type="button"
          onClick={async () => {
            if (
              !confirm(
                '验收通过并完成事项「' + issue.title + '」？仅更新本地事项，GitHub 上的 PR 不会改变。',
              )
            )
              return
            if (
              await save(
                '/issues/update',
                { id: issue.id, status: 'done', expectedUpdatedAt: issue.updatedAt },
                '事项已完成',
              )
            )
              express('celebrate')
          }}
        >
          验收通过
        </button>
      ) : run && label ? (
        <button
          className={'btn' + (['review', 'approval'].includes(run.status) ? ' primary' : '')}
          type="button"
          onClick={() => open({ type: 'run', id: run.id })}
        >
          {label}
          <ChevronRight size={14} />
        </button>
      ) : null}
    </div>
  )
}

export function IssueHistory({ issue }: { issue: Issue }) {
  const { data, open } = useUI()
  const runs = data.runs.filter((r) => r.issueId === issue.id)
  const pr = pullInfo(data, issue)
  const current = activeRun(runs, issue)
  if (!pr && !runs.length) return null
  return (
    <div className="issueHistory">
      {pr && (
        <div className="linkedPull">
          <div className="split">
            <PullLink issue={issue} />
            <a href={pr.url + '/files'} target="_blank" rel="noopener noreferrer" className="textBtn">
              查看变更
              <ArrowUpRight size={13} />
            </a>
          </div>
          <small>
            {pr.slug}
            {pr.saved && ' · ' + (pullStates[pr.saved.state] || pr.saved.state)}
          </small>
          {pr.saved && <p>{pr.saved.title}</p>}
        </div>
      )}
      {runs.length > 0 && (
        <div className="relatedRuns">
          <h3>
            <SquareTerminal size={16} />
            执行记录 <small>{runs.length}</small>
          </h3>
          {runs.map((run) => (
            <button
              type="button"
              key={run.id}
              className={current?.id === run.id ? 'currentRun' : ''}
              onClick={() => open({ type: 'run', id: run.id })}
            >
              <span className="grow">
                <strong>{run.title}</strong>
                <small>
                  {run.status === 'review' ? '验收结果' : runStates[run.status]} · {ago(run.updatedAt)}
                </small>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
