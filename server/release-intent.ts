// Only the initiating user message can opt into follow-up previews. Neither
// model arguments nor prior receipts, attachments or quoted examples opt in.
export const commit = 'commit_changes'
export const push = 'push_changes'
export const deploy = 'rebuild_and_deploy_self'
export type Step = typeof commit | typeof push | typeof deploy
export const stepNames = { [commit]: '本地提交', [push]: '推送', [deploy]: '本机部署' }
export const isWrite = (tool: string) => tool === 'write_file' || tool === 'write_files'
export const isRelease = (tool: string) =>
  isWrite(tool) || tool === commit || tool === push || tool === deploy

// Conservative guard for automatic previews. Even a fully specified
// sequence grants no execution permission.
const discussion =
  /[?吗]|如果|假如|假设|例如|举例|转述|原话|之前说|是否|要不要|能否|如何|怎么|为什么|讨论|解释|模拟|演示|只读|仅查询|撤回|取消|复盘|摘录|\b(?:if|whether|example|why|how|should|could)\b/
const denied =
  /不|别|无需|禁止|跳过|暂缓|稍后|等我|我自己|我来|算了|再说|以后|下次|明天|\b(?:no|not|never|without|don't|skip|later)\b/
const query = /查询|有没有|查一下|可以|支持|\b(?:status|check|inspect)\b/

export function requestedSteps(text: string): Step[] {
  const request = text.normalize('NFKC').toLowerCase().trim()
  if (discussion.test(request) || /[「」『』“”"‘’`]|(?:^|\s)'|^\s*>/m.test(request)) return []

  const clauses = request
    .split(/[,。;!()\n]|但是?|不过|\bbut\b/)
    .map((part) =>
      part.replace(/(?:已经?|刚刚|完成了?|上次|之前|未)\s*(?:推送|提交|部署|push|commit|deploy)/g, ''),
    )
  const wants = (pattern: RegExp) => {
    const mentions = clauses.filter((line) => pattern.test(line))
    return mentions.length > 0 && !mentions.some((line) => denied.test(line) || query.test(line))
  }
  const steps: Step[] = []
  // “补推积压的两个提交” and “把本地提交推送” refer to existing commits.
  const existing =
    /(?:把|将)(?:本地|积压|已有|这|那|所有|全部)[^,。;!\n]*提交\s*(?:都|一起|全部)?(?:推送|补推)|(?:补推|推送|\bpush\b)\s*(?:本地|积压|所有|全部|现有|已有|这|那).*提交/
  if (
    wants(/(?<![个次笔条的])(?<!积压|已有|现有)提交(?!记录|历史|号|信息|列表|说明|情况|了吗)|\bcommit\b/) &&
    !existing.test(request)
  )
    steps.push(commit)
  if (
    wants(
      /补推|推送(?!通知|消息|提醒|设置|订阅|记录|状态|功能|流程)|推到(?:远端|远程|\s*origin)|(?<![./-])\bpush\b(?![./-])/,
    )
  )
    steps.push(push)
  if (wants(/部署(?!结果|记录|配置|进度|状态|脚本|文档|流程|情况|版本)|\b(?:re)?deploy\b/))
    steps.push(deploy)
  return steps
}

export function following(tool: string, steps: Step[]): Step[] {
  if (isWrite(tool)) return steps[0] === commit ? steps : []
  return steps[0] === tool ? steps.slice(1) : []
}
