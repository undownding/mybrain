import type { Issue } from './contracts.ts'
import type { Snapshot } from './evidence-github.ts'

export type Link = { url: string; decision: string | null; updatedAt: number }
type Match = { pull: Snapshot; reason: string; strong: boolean; decision?: string | null; score: number }

export function evidenceText(issue: Issue) {
  if (!issue.body) return issue.title
  // A cut-off PR number in a generated heading is not a second PR.
  if (issue.body.startsWith(issue.title.replace(/…$/, ''))) return issue.body
  return issue.title + '\n' + issue.body
}

export function explicitURLs(issue: Issue) {
  return [...evidenceText(issue).matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/gi)]
    .map((m) => m[0])
    .concat(issue.prUrl || [])
    .map((u) => u.toLowerCase().split(/[?#]/)[0]!.replace(/\/$/, ''))
}

export const aliases = [
  ['登录', 'login', 'sign in', 'signin'],
  ['超时', 'timeout', 'time out'],
  ['移动端', 'mobile', 'android', 'ios'],
  ['崩溃', 'crash'],
  ['上传', 'upload'],
  ['下载', 'download'],
  ['支付', 'payment'],
  ['鉴权', 'auth'],
  ['同步', 'sync'],
  ['连接', 'connect'],
  ['重试', 'retry'],
  ['缓存', 'cache'],
  ['导出', 'export'],
]

function similarity(title: string, content: string) {
  const words = new Set(title.toLowerCase().match(/[a-z][a-z0-9._-]{2,}/g))
  const text = content.toLowerCase()
  const normalized = title.toLowerCase()
  let score = 0
  for (const w of words) {
    if (
      !['the', 'for', 'and', 'fix', 'todo', 'this', 'bug', 'with', 'add', 'https', 'github.com'].includes(
        w,
      ) &&
      text.includes(w)
    )
      score += w.length > 7 ? 3 : 1
  }
  const grams = new Set([...title.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map((m) => m[1]))
  for (const gram of grams) if (text.includes(gram)) score++
  for (const group of aliases) {
    if (group.some((a) => normalized.includes(a)) && group.some((a) => text.includes(a))) score += 2
  }
  return score
}

export function findMatch(issue: Issue, pulls: Snapshot[], links: Link[], repositories: number) {
  const explicit = explicitURLs(issue)
  const text = evidenceText(issue)
  const refs = [...text.matchAll(/(?:([\w.-]+\/[\w.-]+)(?:\/issues\/|#)|#)(\d+)\b/gi)]
  let best: Match | undefined
  for (const pull of pulls) {
    const candidate: Match = { pull, score: 0, strong: false, reason: '' }
    const link = links.find((l) => l.url === pull.url && l.updatedAt === pull.updatedAt)
    if (explicit.includes(pull.url.toLowerCase())) {
      candidate.strong = true
      candidate.reason = '明确链接'
      candidate.score = 100
    } else if (explicit.length) continue
    else if (
      refs.some(
        ([, repo, id]) =>
          (repo ? repo.toLowerCase() === pull.slug.toLowerCase() : repositories === 1) &&
          (pull.number === Number(id) || new RegExp('(?:#|/issues/)' + id + '(?![0-9])').test(pull.body)),
      )
    ) {
      candidate.reason = '编号关联'
      candidate.score = 50
    } else if (link) {
      candidate.score = 40
      candidate.reason = '语义关联'
    } else {
      const score = similarity(
        text.slice(0, 2000),
        pull.title + ' ' + pull.branch + ' ' + pull.body.slice(0, 5000),
      )
      const file = pull.files.find((file) => text.includes(file))
      if (score < 3 && !file) continue
      candidate.reason = file ? '涉及文件 ' + file : '标题、说明或分支存在相似词'
      candidate.score = file ? 30 : Math.min(score, 29)
    }
    candidate.decision = link?.decision
    if (!best || candidate.score > best.score) best = candidate
  }
  return best
}
