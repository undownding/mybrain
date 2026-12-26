import { z } from 'zod'
import type { Repo, Space } from './contracts.ts'
import { one, tx, write } from './db.ts'
import { assertNoCredential } from './chat-safety.ts'
import { invalid } from './ext-policy.ts'
import { key, version } from './ops-guard.ts'
import { repoGit, withRepoWrite } from './repo-target.ts'
import { recordFeedback } from './intervention-preferences.ts'
import { cardSchema, followupSnapshot } from './followups.ts'
import { attempt, repairCurrent } from './repair-policy.ts'
import { changeStatus } from './repair-state.ts'
import { integrationTarget, removeRepairTree, verifyDelivery } from './repair-git.ts'

export const repairLookup = z.strictObject({ id: z.string().uuid(), projectId: key })
export const repairActionSchema = repairLookup.extend({
  revision: z.number().int().positive(),
  action: z.enum([
    'allow',
    'deny',
    'stop',
    'continue',
    'accept',
    'preview',
    'integrate',
    'discard',
    'cleanup',
  ]),
  approvalId: z.string().uuid().optional(),
  handoff: cardSchema.optional(),
  followup: z.string().trim().max(2000).optional(),
  preview: z.string().length(64).optional(),
})
type Request = z.infer<typeof repairActionSchema>
export function actOnRepair(ctx: Space, input: Request) {
  const { id, action, handoff } = input
  const current = () => {
    const a = attempt(ctx, id)
    if (a.revision !== input.revision || a.projectId !== input.projectId)
      invalid('修复状态已变化，请重新查看。', 409)
    if (
      handoff &&
      !followupSnapshot(ctx).followups.some(
        (c) => c.repairId === id && c.id === handoff.id && c.version === handoff.version,
      )
    )
      invalid('这条跟进已失效，请重新查看。', 409)
    return a
  }
  const active = current()
  if (action === 'stop' || action === 'allow' || action === 'deny') {
    return tx(ctx, () => {
      const a = current()
      if (action === 'stop') {
        if (!['queued', 'running', 'approval'].includes(a.status)) invalid('任务已结束。', 409)
        changeStatus(ctx, a, 'stopped', '已停止', '你已叫停本次修复。不会自行重启。')
      } else {
        const approval = a.approval && JSON.parse(a.approval)
        if (
          a.status !== 'approval' ||
          !approval ||
          approval.decision !== undefined ||
          approval.id !== input.approvalId ||
          approval.expiresAt <= Date.now() ||
          !repairCurrent(ctx, a)
        )
          invalid('审批已失效。', 409)
        write(
          ctx,
          `UPDATE repairs SET approval=?,revision=revision+1 WHERE id=?`,
          JSON.stringify({ ...approval, decision: action === 'allow' }),
          id,
        )
        write(ctx, "DELETE FROM followup_cards WHERE source='repair:'||?", id)
      }
      return { ok: true }
    })
  }
  const repo = one<Repo>(
    ctx,
    'SELECT * FROM repos WHERE id=? AND projectId=?',
    active.repoId,
    active.projectId,
  )
  if (!repo) invalid('仓库已解绑。')
  return withRepoWrite(repo.path, async () => {
    const a = current()
    if (one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='running'", id))
      invalid('任务仍在执行或正在退出，请稍后重试。', 409)
    const complete = (
      next: 'accepted' | 'integrated' | 'queued' | 'discarded',
      stage: string,
      text: string,
    ) =>
      tx(ctx, () => {
        const live = current()
        changeStatus(ctx, live, next, stage, text)
        recordFeedback(ctx, a.projectId, 'repair', a.id, action, Date.now())
        return { ok: true }
      })
    if (action === 'accept' && a.status === 'review') {
      await verifyDelivery(ctx, repo, a)
      return complete('accepted', '已验收', a.summary)
    }
    if ((action === 'preview' || action === 'integrate') && a.status === 'accepted') {
      const target = await integrationTarget(ctx, repo, a)
      const token = version([id, a.revision, target])
      if (action === 'preview') return { ...target, preview: token }
      if (input.preview !== token) invalid('请先核对最新的整合预览。', 409)
      current()
      await repoGit(target.root, [
        'merge',
        '--ff-only',
        '--no-autostash',
        '--no-overwrite-ignore',
        target.tip,
      ])
      if (
        (await repoGit(target.root, ['rev-parse', 'HEAD'])).trim() !== target.tip ||
        (await repoGit(target.root, ['branch', '--show-current'])).trim() !== target.branch
      )
        invalid('操作后本地分支状态已变化，请在本机核对。', 409)
      return complete(
        'integrated',
        '已整合',
        '已快进到 ' + a.baseRef + ' · ' + a.tip.slice(0, 12) + '。未推送或部署。',
      )
    }
    if (
      action === 'continue' &&
      ['blocked', 'quiet', 'review', 'interrupted', 'stopped'].includes(a.status)
    ) {
      if (input.followup) assertNoCredential(input.followup)
      return tx(ctx, () => {
        if (
          !repairCurrent(ctx, current()) ||
          one(
            ctx,
            `SELECT 1 FROM repairs WHERE id<>? AND issueId=?
       AND status IN ('queued','running','approval','review','accepted')`,
            id,
            a.issueId,
          )
        )
          invalid('授权或来源已变化，或已有相关任务。请核对原始记录。', 409)
        const extra = [a.followup, input.followup].filter(Boolean).join('\n')
        if (extra.length > 8000) invalid('补充要求过长。')
        // An explicit continuation never consumes an additional automatic slot.
        write(
          ctx,
          'UPDATE repairs SET followup=?,startedAt=coalesce(startedAt,?) WHERE id=?',
          extra,
          Date.now(),
          id,
        )
        return complete('queued', '等待继续', '将复用原工作树与 Codex 会话。')
      })
    }
    if (
      (action === 'discard' &&
        ['quiet', 'review', 'accepted', 'blocked', 'interrupted', 'stopped', 'observed'].includes(
          a.status,
        )) ||
      (action === 'cleanup' && a.status === 'integrated' && a.worktree)
    ) {
      await removeRepairTree(ctx, repo, a, current)
      return tx(ctx, () => {
        write(ctx, 'UPDATE repairs SET worktree=NULL WHERE id=?', id)
        return action === 'cleanup'
          ? complete('integrated', '已清理', a.summary)
          : complete('discarded', '已放弃', '本次自主修复已放弃，不会再次自动尝试。')
      })
    }
    invalid('当前状态不支持此操作。', 409)
  })
}
