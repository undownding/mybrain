import { all, one, tx, write, todayExpiration } from './db.ts'
import { invalid } from './ext-policy.ts'
import { excerpt, publishFinding } from './followups.ts'
import type { RepairDetails, RepairSummary, Space, TestReceipt } from './contracts.ts'
import { attempt, type Attempt } from './repair-policy.ts'

type Status = RepairSummary['status']

export function repairEvent(ctx: Space, id: string, text: string, now = Date.now()) {
  write(
    ctx,
    `UPDATE repairs SET events=json_insert(events,'$[#]',json_object('at',?,'text',?))
    WHERE id=? AND json_array_length(events)<300`,
    now,
    excerpt(text, 500),
    id,
  )
}
export function receipt(ctx: Space, id: string, test: TestReceipt) {
  write(
    ctx,
    `UPDATE repairs SET receipts=json_insert(receipts,'$[#]',json(?)) WHERE id=?`,
    JSON.stringify(test),
    id,
  )
}
export function stage(ctx: Space, id: string, label: string) {
  tx(ctx, () => {
    write(
      ctx,
      `UPDATE repairs SET stage=?,updatedAt=? WHERE id=? AND status='running'`,
      label,
      Date.now(),
      id,
    )
    repairEvent(ctx, id, label)
  })
}

function handoff(ctx: Space, a: Attempt, now: number) {
  if (!['approval', 'review', 'quiet', 'blocked', 'interrupted'].includes(a.status)) return
  const approval: RepairDetails['approval'] = a.approval && JSON.parse(a.approval)
  const source = 'repair:' + a.id
  const scope =
    a.scope === 'today' &&
    now < (todayExpiration(ctx) ?? 0) &&
    one(
      ctx,
      `SELECT 1 FROM today_messages WHERE id=?
  AND id>coalesce((SELECT max(id) FROM today_messages WHERE role='system'),0)`,
      a.owner,
    )
      ? 'today'
      : a.projectId
  const evidence = [{ label: '触发依据', text: excerpt(a.goal) }]
  if (a.tip) evidence.push({ label: '本地分支', text: a.branch + ' · ' + a.tip.slice(0, 12) })
  const tests: TestReceipt[] = JSON.parse(a.receipts)
  const phases: Record<TestReceipt['phase'], string> = {
    prepare: '准备',
    baseline: '基线',
    reproduction: '复现',
    verification: '修复后',
    regression: '回归',
  }
  if (tests.length)
    evidence.push({
      label: '测试回执',
      text: tests
        .slice(-6)
        .map(
          (t) =>
            phases[t.phase] +
            ' · ' +
            t.command +
            ' · ' +
            (t.code === 0 ? '通过' : t.code === null ? '未完成' : '退出码 ' + t.code),
        )
        .join('\n'),
    })
  if (approval) evidence.push({ label: '审批请求', text: approval.description })
  publishFinding(
    ctx,
    {
      source,
      subject: source,
      projectId: a.projectId,
      scope,
      kind: approval ? 'approval' : 'repair',
      issueId: a.issueId ?? undefined,
      content: {
        repoId: a.repoId,
        repairId: a.id,
        title: excerpt(a.title, 120),
        hasDiff: !!a.diff,
        text: approval ? 'Codex 需要你的确认。' + approval.description : excerpt(a.summary, 500),
        evidence,
        approvalId: approval?.id,
        expiresAt: approval?.expiresAt,
        delivery: a.status === 'quiet' ? 'today' : undefined,
      },
    },
    String(a.revision),
    now,
  )
}

export function changeStatus(
  ctx: Space,
  a: Attempt,
  status: Status,
  label: string,
  message: string,
  now = Date.now(),
  approval?: RepairDetails['approval'],
) {
  return tx(ctx, () => {
    if (
      !write(
        ctx,
        `UPDATE repairs SET status=?,stage=?,summary=?,approval=?,updatedAt=max(updatedAt+1,?),revision=revision+1
     WHERE id=? AND revision=? AND status=?`,
        status,
        label,
        excerpt(message, 3000),
        approval ? JSON.stringify(approval) : null,
        now,
        a.id,
        a.revision,
        a.status,
      ).changes
    )
      invalid('修复状态已变化，请重新查看。', 409)
    repairEvent(ctx, a.id, label + ' · ' + message, now)
    const updated = attempt(ctx, a.id)
    handoff(ctx, updated, now)
    return updated
  })
}
export function recoverRepairs(ctx: Space) {
  tx(ctx, () => {
    for (const a of all<Attempt>(ctx, "SELECT * FROM repairs WHERE status IN ('running','approval')"))
      changeStatus(
        ctx,
        a,
        'interrupted',
        '意外中断',
        'Worker 已重启。请核对临时分支和执行记录，再决定是否继续。',
      )
    write(ctx, "UPDATE jobs SET state='interrupted' WHERE kind='repair' AND state='running'")
  })
}
