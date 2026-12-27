// Shared by the dispatch forms, conversation previews and Worker. This is
// only a veto. Text, including a model's output, never grants publication.
export type Delivery = 'pr' | 'local'

export function localOnly(text: string) {
  const request = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  return (
    /(?:不要|不准|不得|不能|无需|不用|先别|禁止|暂缓|不允许|不需要|跳过|取消|别|不)\s*(?:自动|自行|直接|再|做|进行|创建|提交|开|提|发起|发|建|生成|任何|远程|远端|git|新的|新|一个|的|\s){0,8}(?:推送|提交|发布|上传|推到|提[交取]请求|拉取请求|合并请求|发\s*pr|开\s*pr|提\s*pr|pr\b|push\b|commit\b|pull request)/u.test(
      request,
    ) ||
    /(?:仅|只)(?:需|要|做|在|保留|留在|改|进行|执行|跑|做完|限|\s){0,5}(?:本地|工作树|验证|复测|测试|补测|检查|分析|审查|审阅|读)|只读(?:任务|检查|分析|审查|模式)|(?:推送|发布|[开提建发]\s*pr)前.{0,8}(?:等我|确认)|(?:只|仅)改(?:动)?本地|(?:只|仅)保留在本地/u.test(
      request,
    ) ||
    /\b(?:no|not|never|don't|don’t|without|avoid|skip)\s+(?:(?:auto(?:matically)?|creat(?:e|ing)|open(?:ing)?|make|submit|a|any|new|git)\s+){0,5}(?:push(?:ing)?|commit(?:ting)?|publish(?:ing)?|pr[s]?|pull requests?)\b|\b(?:local|read|review|test)[ -]only\b|\b(?:keep|stay) (?:it |changes )?local\b/u.test(
      request,
    )
  )
}

export function deliveryMode(slug: string, text: string, requested: Delivery | null = 'pr'): Delivery {
  return slug && requested === 'pr' && !localOnly(text) ? 'pr' : 'local'
}
