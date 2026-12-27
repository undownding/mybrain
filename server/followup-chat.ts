import type { Followup, FollowupRef, Space } from './contracts.ts'
import type { ChatToolSession } from './chat-tools.ts'
import { followupSnapshot } from './followups.ts'

// These commands are selected in the composer by the user. Only construct
// the existing confirmation cards, even without a chat subscription.
export async function previewFollowup(
  session: ChatToolSession,
  card: Followup,
  action: NonNullable<FollowupRef['followupAction']>,
  text: string,
) {
  let proposal: unknown
  if (action === 'continue') {
    proposal = await session.invoke('run_action', { action: 'continue', runId: card.runId, followup: text })
  } else if (action === 'integrate') {
    proposal = await session.invoke('commit_changes', {
      runId: card.runId,
      repoId: card.repoId,
      paths: card.paths?.slice(0, 100),
      message: text,
    })
  } else {
    proposal = await session.invoke('dispatch_task', {
      repoId: card.repoId,
      issueId: card.issueId,
      delivery: 'local',
      title: ('补测 · ' + card.title).slice(0, 120).toWellFormed(),
      goal: text,
      acceptance: '逐项报告复测步骤、预期与实际结果，注明尚未验证的条件，不自动验收。',
    })
  }
  const result = proposal as { state?: string; error?: string }
  return result.state === 'pending'
    ? '已拟好操作，请核对下方确认卡。确认前不会执行。'
    : result.error || '暂时无法生成确认卡，请核对最新记录。'
}

export function clarification(ctx: Space, scope: string, text: string) {
  const request = text.trim().replace(/[。!！?？]+$/u, '')
  const act =
    /^(?:请|帮我|那就|直接|好的?[,，]?)*\s*(?:继续|验收|接受|停止|同意|批准|允许|拒绝|重试|再试一次|补测)(?:一下)?(?:这个|它|吧|这条|原任务|该任务)?$/u
  const ask =
    /^(?:这个|这条|它|那个|刚才那个)(?:任务|事项|提醒)?(?:现在)?(?:进展如何|怎么样了?|怎么处理|做完了吗|完成了吗|进度如何|怎么了)$/u
  if (!act.test(request) && !ask.test(request)) return
  const cards = followupSnapshot(ctx).followups.filter((f) => f.scope === scope && f.delivery !== 'today')
  if (cards.length > 1)
    return (
      (cards.every((f) => f.runId) ? '有多个任务' : '有多条跟进') +
      '在等你处理。请在对应的跟进卡片上点「回复」，我会接着处理。'
    )
}

export const offlineReply =
  '当前为本地模式。请从跟进卡片查看执行详情或使用可用的操作预览。连接 ChatGPT 后可以继续讨论。'
