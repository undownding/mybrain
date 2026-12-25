import { basename, dirname, isAbsolute } from 'node:path'
import type { Repo } from './contracts.ts'

type Candidate = Pick<Repo, 'path' | 'slug'>
type Known = Candidate & { groupName: string }

const markers: [RegExp, string][] = [
  [
    /^(?:工作|公司|企业|客户)(?:项目)?$|^(?:work|company|office|corp|business)(?:[-_ ]projects?)?$/i,
    '工作',
  ],
  [/^(?:个人|私人|自用|业余)(?:项目)?$|^(?:personal|hobby|side)(?:[-_ ]projects?)?$/i, '个人'],
]
const topics: [RegExp, string][] = [
  [
    /学习|读书|研究|教程|实验|\b(?:study|learn|learning|research|tutorial|course|playground)\b/i,
    '学习与研究',
  ],
  [/设计|绘画|插画|写作|创作|\b(?:design|figma|art|illustration|writing|portfolio)\b/i, '创作与设计'],
  [
    /运维|部署|监控|集群|\b(?:infra|devops|ops|deploy|k8s|helm|terraform|ansible|docker|monitoring)\b/i,
    '基础设施与运维',
  ],
  [/移动端|小程序|安卓|\b(?:ios|android|mobile|flutter|swiftui|wechat)\b/i, '移动应用'],
  [/服务端|后端|接口|网关|\b(?:server|backend|api|gateway|service|services)\b/i, '后端服务'],
  [/前端|网页|网站|\b(?:web|frontend|dashboard|website|ui|react|vue)\b/i, '前端应用'],
  [
    /工具|脚本|插件|自动化|\b(?:cli|tool|tools|sdk|plugin|extension|scripts?|automation|bot)\b/i,
    '开发工具',
  ],
]

function owner(slug: string) {
  return /^([a-z0-9-]{1,39})\/[^/]+$/i.exec(slug)?.[1].toLowerCase()
}

// Never learn a category from a home directory, a common checkout root,
// or the absence of a path (remote-only bindings).
function collection(path: string) {
  if (!isAbsolute(path)) return
  const dir = dirname(path)
  if (/^\/(?:home|Users)\/[^/]+$/i.test(dir)) return
  if (
    /^(?:|home|users|root|tmp|var|opt|projects?|repos?|src|code|dev|git|github|workspaces?|项目|代码)$/i.test(
      basename(dir),
    )
  )
    return
  return dir
}

function consistent(rows: Known[]) {
  const labels = new Set(rows.map((row) => row.groupName.trim()).filter(Boolean))
  if (labels.size === 1) return [...labels][0]
}

export function suggestGroup(
  repo: Candidate,
  existing: Known[],
  sharedOwner = false,
): { groupName: string; reason: string } {
  const parent = dirname(repo.path).replace(/^\/(?:home|Users)\/[^/]+/i, '')
  for (const part of parent.split('/').reverse()) {
    const match = markers.find(([pattern]) => pattern.test(part))
    if (match) return { groupName: match[1], reason: '位于「' + part + '」目录下' }
  }

  const dir = collection(repo.path)
  const account = owner(repo.slug)
  const sibling = dir && consistent(existing.filter((row) => collection(row.path) === dir))
  const related = account && consistent(existing.filter((row) => owner(row.slug) === account))
  if (sibling && (!related || sibling === related))
    return { groupName: sibling, reason: '沿用同一目录下其他项目的分组' }
  if (related && !sibling) return { groupName: related, reason: '沿用同一 GitHub 所有者的已有分组' }

  if (sharedOwner && account)
    return { groupName: 'GitHub · ' + account, reason: '多个仓库属于同一 GitHub 所有者' }
  const name = (basename(repo.slug) + ' ' + basename(repo.path))
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
  for (const [pattern, groupName] of topics) {
    const keyword = name.match(pattern)?.[0]
    if (keyword) return { groupName, reason: '仓库名包含「' + keyword + '」' }
  }
  if (account) return { groupName: 'GitHub · ' + account, reason: '按 GitHub 仓库所有者归类' }
  return { groupName: '其他项目', reason: '没有明确的分组线索' }
}
