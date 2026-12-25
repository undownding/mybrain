import { z } from 'zod'
import { all, one, secret, tx } from './db.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { item, key, offset, project, projectScope, query, unchanged, version } from './ops-guard.ts'
import { invalid } from './ext-policy.ts'
import { repoSchema, removeRepo, saveRepo } from './workspace-actions.ts'
import { previewDiscovery, importDiscovery } from './discovery.ts'
import { discoverGit } from './discovery-git.ts'
import { asPull, ghPage, ghStatus, repoPattern } from './evidence-github.ts'
import { sync, manualDream } from './evidence.ts'
import { workReview } from './work-review.ts'
import { ActivityLog } from './chat-activity.ts'

function globalOnly(c: OpContext) {
  if (c.scope !== 'today') invalid('这是跨项目操作，请在今日对话中进行。', 403)
}
function checkSlug(slug: string) {
  if (!repoPattern.test(slug) || ['.', '..'].includes(slug.split('/')[1]))
    invalid('请指定已绑定的 GitHub 仓库。')
}
async function pull(c: OpContext, repoId: string, n: number) {
  const repo = item(c, 'repos', repoId)
  const slug = repo.slug
  checkSlug(slug)
  let result: unknown, credential: string | undefined
  try {
    let data: any
    if ((await ghStatus()) === 'ready') data = (await ghPage(slug, '/' + n)).data
    else {
      const token = (credential = secret(c.ctx, 'github'))
      if (!token) throw Error()
      const res = await fetch('https://api.github.com/repos/' + slug + '/pulls/' + n, {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      })
      if (!res.ok) throw Error()
      data = await res.json()
    }
    const pr = asPull(slug, data)
    if (
      pr.number !== n ||
      (data.base?.repo?.full_name && data.base.repo.full_name.toLowerCase() !== slug.toLowerCase())
    )
      throw Error()
    result = {
      ...pr,
      files: undefined,
      body: pr.body.slice(0, 4000),
      head: data.head?.sha,
      draft: data.draft,
      checkedAt: Date.now(),
      source: 'github',
    }
  } catch {
    const cached = one(
      c.ctx,
      'SELECT slug,number,title,state,url,updatedAt,substr(body,1,1800) body FROM pulls WHERE slug=? AND number=?',
      slug,
      n,
    )
    result = {
      source: cached ? 'stale' : 'unavailable',
      cached,
      warning: '实时查询未成功。请检查 GitHub 连接、仓库权限及编号。不能据此断言未完成。',
    }
  }
  if (credential && secret(c.ctx, 'github') !== credential) invalid('GitHub 连接已变化，请重新查询。')
  unchanged(item(c, 'repos', repoId), version(repo))
  return { data: { repoId, projectId: repo.projectId, number: n, pull: result } }
}

const label = z.string().trim().min(1).max(100)
const selection = z.object({ id: z.uuid(), name: label, groupName: z.string().trim().max(100) }).strict()
export const evidenceTools: OpTool[] = [
  {
    name: 'get_pull_request',
    description: '按绑定仓库及 PR 编号实时只读查询，不要求分支近期活跃。核对实时来源和过期提示。',
    schema: z.object({ repoId: key, number: z.number().int().min(1).max(999999999) }),
    prepare: (c, a) => pull(c, a.repoId, a.number),
  },
  {
    name: 'list_pulls',
    description: '查询已同步的 PR 快照。按编号实时核查请使用 get_pull_request。',
    schema: z.object({ projectId: key.optional(), repoId: key.optional(), query, offset }),
    prepare(c, a) {
      const id = projectScope(c, a.projectId) ?? ''
      if (a.repoId) item(c, 'repos', a.repoId)
      return {
        data: all(
          c.ctx,
          `SELECT r.projectId,r.id repoId,p.slug,p.number,p.title,p.url,p.state,p.updatedAt FROM repos r JOIN pulls p USING(slug)
 WHERE (?='' OR r.projectId=?) AND (?='' OR r.id=?) AND instr(lower(p.title||' '||p.body),lower(?))>0 ORDER BY p.updatedAt DESC LIMIT 20 OFFSET ?`,
          id,
          id,
          a.repoId ?? '',
          a.repoId ?? '',
          a.query ?? '',
          a.offset ?? 0,
        ),
      }
    },
  },
  {
    name: 'sync_prs',
    description: '从 GitHub 同步已绑定仓库的 PR 快照、核查建议并返回同步时间和错误。',
    schema: z.object({ projectId: key.optional() }),
    async prepare(c, a) {
      const id = projectScope(c, a.projectId)
      await sync(c.ctx, Date.now(), {}, id)
      return {
        data: all(
          c.ctx,
          'SELECT r.id repoId,r.projectId,r.slug,lastComplete,error FROM repos r JOIN pr_cursors USING(slug) WHERE (? IS NULL OR r.projectId=?) LIMIT 50',
          id ?? null,
          id ?? null,
        ),
      }
    },
  },
  {
    name: 'review_work',
    description:
      '核对今日、昨日或近七天 Git、分支、未提交改动及已启用的 Codex 进展。pr=true 同时核查活跃分支对应 PR。',
    schema: z.object({
      projectId: key.optional(),
      groupName: label.optional(),
      period: z.enum(['today', 'yesterday', 'recent', 'auto']).optional(),
      pr: z.boolean().optional(),
    }),
    async prepare(c, a) {
      const references: { projectId: string; repoId: string }[] = []
      const report = await workReview(
        c.ctx,
        { ...a, projectId: projectScope(c, a.projectId) },
        new ActivityLog(),
        c.now,
        references,
      )
      return { data: { report, references } }
    },
  },
  {
    name: 'manual_dream',
    description: '在今日申请一次本机 Dream 整理，不发现项目、不改定时设置、不派工。',
    schema: z.object({}),
    prepare(c) {
      globalOnly(c)
      return {
        title: '手动整理 Dream',
        detail: '本次将读取已绑定项目近期 Codex 会话，在本机沉淀进展并核对已有 PR。自动整理设置保持不变。',
        payload: { baseline: version(all(c.ctx, 'SELECT * FROM repos ORDER BY id')) },
      }
    },
    async apply(c, p) {
      globalOnly(c)
      unchanged(all(c.ctx, 'SELECT * FROM repos ORDER BY id'), p.baseline)
      const r = await manualDream(c.ctx)
      return {
        message: r.unavailable ? '会话目录不可用，仅核对已有记录。' : '已完成一次本地整理。',
        scanned: r.scanned,
        imported: r.imported,
      }
    },
  },
  {
    name: 'discover_projects',
    description: '在今日预览近期 Codex 会话的 Git 项目与建议分组，只看仓库元数据，不导入。',
    schema: z.object({ offset }),
    async prepare(c, a) {
      globalOnly(c)
      const { candidates, ...stats } = await previewDiscovery(c.ctx)
      return {
        data: {
          ...stats,
          total: candidates.length,
          candidates: candidates
            .slice(a.offset ?? 0, (a.offset ?? 0) + 25)
            .map(({ path, reason, ...row }) => row),
        },
      }
    },
  },
  {
    name: 'import_projects',
    description: '按预览中候选 ID、名称和分组选择导入或绑定，须确认每个仓库。',
    schema: z.object({ items: z.array(selection).min(1).max(40) }),
    async prepare(c, a: { items: z.infer<typeof selection>[] }) {
      globalOnly(c)
      const { candidates } = await previewDiscovery(c.ctx)
      const details = a.items.map((i) => {
        const r = candidates.find((r) => r.id === i.id)
        if (!r || r.status === 'conflict' || r.status === 'linked')
          invalid('候选已变化或冲突，请重新扫描。')
        if (!r.projectId && !i.groupName) invalid('请为新项目指定分组。')
        if (r.projectId && (r.name !== i.name || r.groupName !== i.groupName))
          invalid('绑定已有项目请沿用其名称和分组。')
        return [
          r.status === 'ignored' ? '重新绑定' : r.projectId ? '绑定' : '新建',
          i.name,
          i.groupName,
          r.slug,
          r.path,
        ].join(' · ')
      })
      return { title: '导入 ' + details.length + ' 个仓库', detail: details.join('\n'), payload: a }
    },
    async apply(c, a) {
      globalOnly(c)
      const result = await importDiscovery(c.ctx, { confirmed: true, items: a.items })
      return {
        ...result,
        message: '已创建 ' + result.created + ' 个项目，绑定 ' + result.bound + ' 个仓库。',
      }
    },
  },
  {
    name: 'bind_repo',
    description:
      '绑定 GitHub 仓库或用户本条消息中明确给出的本地绝对路径。不知道路径请用发现预览。空字段填空字符串。',
    schema: repoSchema,
    prepare(c, a) {
      const p = project(c, a.projectId)
      if (!a.slug && !a.path) invalid('请先指定仓库。')
      if (a.slug) checkSlug(a.slug)
      if (
        a.path &&
        !new RegExp('(?<![a-zA-Z0-9._~+/-])' + RegExp.escape(a.path) + '(?![a-zA-Z0-9._~+/-])').test(c.text)
      )
        invalid('请用户在本条消息明确指定路径。')
      return {
        title: '绑定仓库 · ' + p.name,
        detail: [a.slug, a.path, '绑定后可核查进展，本地仓库可用于派工。'].filter(Boolean).join('\n'),
        payload: { a, name: p.name },
      }
    },
    async apply(c, { a, name }) {
      if (a.path) {
        const r = await discoverGit(a.path)
        if (!r || r.path !== a.path || (a.slug && r.slug && r.slug.toLowerCase() !== a.slug.toLowerCase()))
          invalid('本地 Git 根目录或远程仓库与预览不符。')
      }
      return tx(c.ctx, () => {
        if (project(c, a.projectId).name !== name) invalid('项目已更名，请重新绑定。')
        if (
          one(
            c.ctx,
            "SELECT 1 FROM repos WHERE (path<>'' AND path=?) OR (slug<>'' AND slug=? COLLATE NOCASE)",
            a.path,
            a.slug,
          )
        )
          invalid('仓库已绑定，请核对原项目。')
        saveRepo(c.ctx, a)
        return one(
          c.ctx,
          "SELECT id repoId,projectId,slug,'已完成仓库绑定。' message FROM repos WHERE projectId=? AND path=? AND slug=?",
          a.projectId,
          a.path,
          a.slug,
        )
      })
    },
  },
  {
    name: 'unbind_repo',
    description: '解除仓库绑定，保留本地文件，并阻止夜间重新导入。',
    schema: z.object({ repoId: key }),
    prepare(c, a) {
      const r = item(c, 'repos', a.repoId)
      return {
        title: '解除绑定 · ' + project(c, r.projectId).name,
        detail: [r.slug, r.path, '将停止核查，并清除不再使用的 PR 快照。有执行记录时无法移除。'].join('\n'),
        payload: { id: r.id, baseline: version([r, project(c, r.projectId).name]) },
      }
    },
    apply(c, p) {
      return tx(c.ctx, () => {
        const r = item(c, 'repos', p.id)
        unchanged([r, project(c, r.projectId).name], p.baseline)
        removeRepo(c.ctx, p)
        return '已解除仓库绑定。'
      })
    },
  },
]
