import type { Run, Space, FollowupKind } from './contracts.ts'
import { all, one, tx, write } from './db.ts'
import { approvalLifetime, approvalRequest } from './tasks.ts'
import { excerpt, publishFinding, runScope } from './followups.ts'

type Change = Pick<
  Run,
  'id' | 'status' | 'projectId' | 'issueId' | 'repoId' | 'title' | 'acceptance' | 'summary'
> & { eventId: number; reason: string; hasDiff: number }

function handoff(ctx: Space, run: Change, now: number) {
  const { id: runId, projectId, issueId, repoId, reason, status } = run
  let kind: FollowupKind
  let text: string
  let approvalId: string | undefined
  let expiresAt: number | undefined
  const summary = excerpt(run.summary, 350)
  const evidence = [{ label: '验收要求', text: excerpt(run.acceptance) }]
  if (status === 'approval') {
    const request = approvalRequest(ctx, runId, now)
    if (!request) return
    kind = 'approval'
    approvalId = request.id
    expiresAt = request.createdAt + approvalLifetime
    text = 'Codex 正在等你决定是否允许这次请求。' + excerpt(request.description, 180)
    evidence.unshift({ label: '本次请求', text: excerpt(request.description, 500) })
  } else if (status === 'review') {
    kind = 'review'
    text = summary ? 'Codex 报告：' + summary : 'Codex 已返回结果，请核对验收要求。'
    evidence.push({
      label: '变更',
      text: run.hasDiff ? '已保留任务差异，可在执行详情中核对。' : '本次没有记录到文件差异。',
    })
  } else if (status === 'interrupted' && reason === 'recovery') {
    kind = 'interrupted'
    text = 'Worker 意外退出，任务已中断。请先核对执行记录和工作树，再决定是否继续。'
  } else if (status === 'failed' && reason !== 'discarded') {
    kind = reason === 'blocked' ? 'blocked' : 'failed'
    text = (kind === 'blocked' ? 'Codex 遇到了阻碍。' : '本轮执行失败。') + (summary || '请检查执行记录。')
  } else return
  if (
    kind !== 'approval' &&
    one(
      ctx,
      `SELECT 1 FROM runs WHERE issueId=? AND id<>?
    AND (status IN ('queued','running','approval','review') OR updatedAt>(SELECT updatedAt FROM runs WHERE id=?))
    AND status NOT IN ('proposed','discarded')`,
      issueId,
      runId,
      runId,
    )
  )
    return
  const source = 'run:' + runId
  publishFinding(
    ctx,
    {
      source,
      subject: source,
      projectId,
      issueId,
      runId,
      kind,
      scope: runScope(ctx, runId, projectId, now),
      content: {
        repoId,
        title: excerpt(run.title, 120),
        text,
        evidence,
        approvalId,
        expiresAt,
        hasDiff: !!run.hasDiff,
      },
    },
    approvalId ?? String(run.eventId),
    now,
  )
}

export function publishTaskFollowups(ctx: Space, now = Date.now()) {
  if (!one(ctx, 'SELECT 1 FROM followup_runs WHERE dirty=1')) return
  tx(ctx, () => {
    const changes = all<Change>(
      ctx,
      `SELECT r.id,r.status,r.projectId,r.issueId,r.repoId,r.title,r.acceptance,
      r.summary,length(r.diff)>0 hasDiff,f.eventId,f.reason
      FROM followup_runs f JOIN runs r ON r.id=f.runId WHERE f.dirty=1 LIMIT 100`,
    )
    for (const run of changes) {
      handoff(ctx, run, now)
      write(ctx, 'UPDATE followup_runs SET dirty=0 WHERE runId=? AND eventId=?', run.id, run.eventId)
    }
  })
}
