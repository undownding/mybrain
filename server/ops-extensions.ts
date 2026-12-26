import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import type { Mcp, Settings, Space } from './contracts.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { display, key as projectId, project, version as digest } from './ops-guard.ts'
import { one, secret, settings, tx } from './db.ts'
import { assertNoCredential, hasCredential } from './chat-safety.ts'
import {
  catalog,
  checkGrants,
  invalid,
  pendingConfig,
  previewConfig,
  previewRevert,
  proposeConfig,
  revert,
  review,
  revisions,
} from './ext-policy.ts'
import { ghStatus } from './evidence-github.ts'
import { albumTools } from './ext-chat-images.ts'
import { invokeMcp, mcpArguments } from './ext-mcp.ts'

const name = z.string().min(1).max(100)
const revisionId = z.string().uuid()
const skillName = (path: string) => basename(dirname(path))
const update = z.strictObject({
  timezone: z.string().max(100).nullish(),
  digestTime: z.string().max(5).nullish(),
  weekends: z.boolean().nullish(),
  dream: z.boolean().nullish(),
  codexSessions: z.boolean().nullish(),
  codexDiscovery: z.boolean().nullish(),
  model: z.string().max(100).nullish(),
  images: z.boolean().nullish(),
  imageBudget: z.number().int().min(0).max(10000).nullish(),
})
const grant = z.strictObject({ name, tools: z.array(name).min(1).max(100) })
const access = z.strictObject({
  projectId,
  grantSkills: z.array(name).max(100).nullish(),
  revokeSkills: z.array(name).max(100).nullish(),
  grantMcp: z.array(grant).max(100).nullish(),
  revokeMcp: z.array(grant).max(100).nullish(),
})
const call = z.strictObject({
  projectId,
  server: name,
  tool: name,
  argumentsJson: z.string().max(3000).nullable(),
})

const labels = {
  timezone: '时区',
  digestTime: '晨报时间',
  weekends: '周末提醒',
  dream: 'AI 夜间整理',
  codexSessions: '整理 Codex 会话',
  codexDiscovery: '自动发现项目',
  model: '订阅模型',
  images: '付费生图',
  imageBudget: '每月生图次数上限',
} satisfies Record<Exclude<keyof Settings, 'skills' | 'mcp'>, string>
const value = (v: unknown) =>
  typeof v === 'boolean' ? (v ? '开启' : '关闭') : v === '' ? '自动' : String(v)
type Visible = Omit<Settings, 'mcp'> & { mcp: Pick<Mcp, 'name' | 'tools' | 'projectId' | 'enabled'>[] }

// Never expose host paths, MCP launch parameters, service URLs or credential values.
function permissions(cfg: Visible, id: string) {
  return {
    skills: cfg.skills
      .filter((g) => g.projectId === id && g.enabled)
      .map((g) => skillName(g.path))
      .sort(),
    mcp: cfg.mcp
      .filter((g) => g.projectId === id && g.enabled)
      .map((g) => ({ name: g.name, tools: g.tools.toSorted() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}
function describe(ctx: Space, before: Visible, after: Visible, scope: string) {
  const lines: string[] = []
  const keys = Object.keys(labels) as (keyof typeof labels)[]
  for (const key of keys)
    if (before[key] !== after[key])
      lines.push(labels[key] + ' · ' + value(before[key]) + ' → ' + value(after[key]))
  const ids = new Set(
    [...before.skills, ...after.skills, ...before.mcp, ...after.mcp].map((g) => g.projectId),
  )
  const show = (g: ReturnType<typeof permissions>) =>
    [
      ...g.skills.map((s) => 'Skill ' + s),
      ...g.mcp.map((m) => 'MCP ' + m.name + ' (' + m.tools.join(', ') + ')'),
    ].join('、') || '无'
  for (const id of ids) {
    const old = show(permissions(before, id)),
      next = show(permissions(after, id))
    if (old === next) continue
    if (scope !== 'today' && id !== scope) return null
    const label = one<{ name: string }>(ctx, 'SELECT name FROM projects WHERE id=?', id)?.name ?? id
    lines.push('项目「' + display(label) + '」授权 · ' + old + ' → ' + next)
  }
  if (!before.codexSessions && after.codexSessions)
    lines.push('将读取已绑定仓库的近期 Codex 会话并提取进展。')
  if (!before.dream && after.dream) lines.push('AI 整理可能将项目消息、事项和 PR 摘要发给 ChatGPT。')
  if (!before.codexDiscovery && after.codexDiscovery)
    lines.push('每晚自动发现、绑定仓库并分组。已开启的会话整理也会覆盖新项目。')
  if (!before.images && after.images) lines.push('生图使用独立计费的 API。每次调用仍需确认。')
  return lines.join('\n')
}

function accessPatch(c: OpContext, args: z.infer<typeof access>) {
  const id = args.projectId
  project(c, id)
  const before = settings(c.ctx)
  const old = permissions(before, id)
  const skills = new Set(old.skills)
  const mcp = new Map(old.mcp.map((m) => [m.name, new Set(m.tools)]))
  for (const s of args.revokeSkills ?? []) skills.delete(s)
  for (const s of args.grantSkills ?? []) {
    if (args.revokeSkills?.includes(s)) invalid('同一 Skill 不能同时授权和撤销。')
    skills.add(s)
  }
  for (const entry of args.revokeMcp ?? []) {
    const tools = mcp.get(entry.name)
    if (!tools) continue
    for (const t of entry.tools) tools.delete(t)
    if (!tools.size) mcp.delete(entry.name)
  }
  for (const entry of args.grantMcp ?? []) {
    const tools = mcp.get(entry.name) ?? new Set<string>()
    for (const t of entry.tools) {
      if (args.revokeMcp?.some((m) => m.name === entry.name && m.tools.includes(t)))
        invalid('同一工具不能同时授权和撤销。')
      tools.add(t)
    }
    mcp.set(entry.name, tools)
  }
  // Do not silently re-authorize a replaced server when editing another grant.
  checkGrants(c.ctx, {
    ...before,
    skills: [],
    mcp: before.mcp.filter((m) => m.projectId === id && mcp.has(m.name)),
  })
  const known = new Map(catalog(c.ctx, false).skills.map((s) => [s.name, s.path]))
  return {
    access: {
      projectId: id,
      skills: [...skills].map((s) => known.get(s) ?? invalid('此 Skill 不在可信目录中。')),
      mcp: [...mcp].map(([name, tools]) => ({ name, tools: [...tools] })),
    },
  }
}

type Change =
  | { kind: 'update'; args: z.infer<typeof update> }
  | { kind: 'access'; args: z.infer<typeof access> }
  | { kind: 'rollback'; revisionId: string }
  | { kind: 'review'; revisionId: string; decision: 'apply' | 'reject' }
function preview(c: OpContext, change: Change) {
  const draft = change.kind === 'review' ? pendingConfig(c.ctx, change.revisionId) : null
  const before = draft?.before ?? settings(c.ctx)
  if (change.kind === 'review' && change.decision === 'apply' && digest(settings(c.ctx)) !== digest(before))
    invalid('设置已变化，请忽略旧草稿后重新提交。', 409)
  const patch =
    change.kind === 'access'
      ? accessPatch(c, change.args)
      : change.kind === 'update'
        ? Object.fromEntries(Object.entries(change.args).filter(([, v]) => v != null))
        : null
  const after =
    draft?.after ??
    (change.kind === 'rollback' ? previewRevert(c.ctx, change.revisionId) : previewConfig(c.ctx, patch))
  if (change.kind === 'rollback' || change.kind === 'review') {
    if (c.scope !== 'today') {
      const others = (cfg: Settings) =>
        [cfg.skills, cfg.mcp].map((entries) => entries.filter((g) => g.projectId !== c.scope))
      if (digest(others(before)) !== digest(others(after))) invalid('不可更改其他项目的权限。', 403)
    }
    for (const grant of after.mcp) {
      const old = before.mcp.find((m) => m.name === grant.name && m.projectId === grant.projectId)
      if (
        old &&
        digest([old.url, old.command, old.args]) !== digest([grant.url, grant.command, grant.args])
      )
        invalid('同名 MCP 服务的配置已变化，请撤销后重新授权。', 409)
    }
  }
  let detail = describe(c.ctx, before, after, c.scope)
  if (detail === null) invalid('不可更改其他项目的权限。', 403)
  if (!detail) invalid('设置没有变化。')
  if (change.kind === 'review')
    detail =
      (change.decision === 'apply' ? '将应用' : '将拒绝') +
      '设置页草稿 ' +
      change.revisionId +
      '\n' +
      detail
  if (detail.length > 3500) invalid('变更内容太多，请分批授权。')
  assertNoCredential(detail)
  return { patch, detail, version: digest([before, after, detail]) }
}

function proposal(c: OpContext, change: Change) {
  const { detail, version } = preview(c, change)
  return {
    title: {
      update: '更新工作台设置',
      access: '变更项目授权',
      rollback: '回退设置变更',
      review: '处理设置页草稿',
    }[change.kind],
    detail,
    payload: { change, version },
  }
}

function confirmChange(c: OpContext, { change, version }: { change: Change; version: string }) {
  return tx(c.ctx, () => {
    const plan = preview(c, change)
    if (plan.version !== version) invalid('设置或授权已变化，请重新核对。', 409)
    if (change.kind === 'review') {
      review(c.ctx, change.revisionId, change.decision === 'apply')
      return (change.decision === 'apply' ? '已应用' : '已拒绝') + '设置页草稿 ' + change.revisionId
    }
    // The chat card is the draft. Only create a revision upon confirmation so
    // rejected/expired cards cannot be applied later from a different surface.
    const id =
      change.kind === 'rollback' ? revert(c.ctx, change.revisionId) : proposeConfig(c.ctx, plan.patch)
    review(c.ctx, id, true)
    return '变更已生效（版本 ' + id + '）\n' + plan.detail
  })
}
function mcpGrant(c: OpContext, args: z.infer<typeof call>) {
  const label = display(project(c, args.projectId).name)
  const current = settings(c.ctx)
  const grant = current.mcp.find(
    (g) =>
      g.enabled && g.projectId === args.projectId && g.name === args.server && g.tools.includes(args.tool),
  )
  if (!grant) invalid('当前项目未授权此 MCP 工具。', 403)
  checkGrants(c.ctx, { ...current, skills: [], mcp: [grant] })
  return { grant, label, version: digest([grant, label]) }
}

export const extensionTools: OpTool[] = [
  {
    name: 'get_settings',
    description: '查看当前工作台配置、凭据是否已配置、最近的配置版本及前后差异。',
    schema: z.strictObject({}),
    async prepare(c) {
      const cfg = settings(c.ctx)
      const current = Object.fromEntries(
        (Object.keys(labels) as (keyof typeof labels)[]).map((k) => [k, cfg[k]]),
      )
      const history = revisions(c.ctx)
        .flatMap((r) => {
          const changes = describe(c.ctx, r.before, r.after, c.scope)
          return changes && !hasCredential(changes)
            ? [{ id: r.id, state: r.state, at: r.appliedAt ?? r.createdAt, changes }]
            : []
        })
        .slice(0, 20)
      return {
        data: {
          current,
          history,
          githubCli: await ghStatus(),
          githubKeyConfigured: !!secret(c.ctx, 'github'),
          imagesKeyConfigured: !!secret(c.ctx, 'images'),
        },
      }
    },
  },
  {
    name: 'update_settings',
    description:
      '仅用户明确要求修改时一次提出全部基本设置目标值。digestTime 为本地 HH:mm，model 空串表示自动，null 保持不变。等用户确认。',
    schema: update,
    prepare: (c, args) => proposal(c, { kind: 'update', args }),
    apply: confirmChange,
  },
  {
    name: 'review_settings',
    description:
      '提议应用或拒绝设置页已有的 pending 草稿。须在对话中由用户确认，不能用来批准其他对话操作。',
    schema: z.strictObject({ revisionId, decision: z.enum(['apply', 'reject']) }),
    prepare: (c, args) =>
      proposal(c, { kind: 'review', revisionId: args.revisionId, decision: args.decision }),
    apply: confirmChange,
  },
  {
    name: 'revert_settings',
    description: '预览回退一条已应用的设置版本，仅撤回该版本改动的字段，需确认。',
    schema: z.strictObject({ revisionId }),
    prepare: (c, args) => proposal(c, { kind: 'rollback', revisionId: args.revisionId }),
    apply: confirmChange,
  },
  {
    name: 'list_extensions',
    description:
      '列出白龙对话可用的 Skill 和 MCP 工具目录。提供项目 ID 时也显示该项目当前授权。Codex 任务另用宿主配置。',
    schema: z.strictObject({ projectId: projectId.nullish() }),
    prepare(c, args) {
      const registry = catalog(c.ctx, false)
      const id = args.projectId ?? (c.scope === 'today' ? null : c.scope)
      const granted = id
        ? { project: display(project(c, id).name), ...permissions(settings(c.ctx), id) }
        : null
      return {
        data: {
          granted,
          skills: registry.skills.map(({ name }) => name),
          mcp: registry.mcp,
          warnings: registry.warnings,
        },
      }
    },
  },
  {
    name: 'update_access',
    description:
      '为白龙对话增量授予或撤销指定项目的 Skill 和 MCP 工具权限。未提及的权限保持不变，需确认。不更改 Codex 配置。',
    schema: access,
    prepare: (c, args) => proposal(c, { kind: 'access', args }),
    apply: confirmChange,
  },
  {
    name: 'read_skill',
    description: '读取当前项目已授权 Skill 的指令。作为参考，不得以此扩大权限。offset 用于继续读取。',
    schema: z.strictObject({ projectId, name, offset: z.number().int().min(0).max(262144).nullish() }),
    prepare(c, args) {
      project(c, args.projectId)
      const cfg = settings(c.ctx)
      const entry = cfg.skills.find(
        (s) => s.enabled && s.projectId === args.projectId && skillName(s.path) === args.name,
      )
      if (!entry) invalid('当前项目未授权此 Skill。', 403)
      checkGrants(c.ctx, { ...cfg, skills: [entry], mcp: [] })
      if (lstatSync(entry.path).size > 262144) invalid('Skill 文件过大。')
      const content = readFileSync(entry.path, 'utf8')
      if (hasCredential(content)) invalid('Skill 含疑似凭据，未提供内容。')
      const start = args.offset ?? 0,
        end = start + 6000
      return {
        data: {
          name: args.name,
          instructions: content.slice(start, end),
          next: end < content.length ? end : null,
        },
      }
    },
  },
  {
    name: 'call_mcp',
    description:
      '调用项目已授权的 MCP 工具。argumentsJson 为 null 时仅查询该工具参数说明，传参数对象的 JSON 字符串则实际调用一次。均需用户确认。',
    schema: call,
    prepare(c, args) {
      const { label, version } = mcpGrant(c, args)
      const params = mcpArguments(args.argumentsJson)
      return {
        title: (params ? '调用 MCP · ' : '查询 MCP 参数 · ') + args.server + ' / ' + args.tool,
        detail:
          '项目「' +
          label +
          '」\n' +
          (params
            ? '将向该服务发送以下参数，结果可用于后续对话。\n' + JSON.stringify(params)
            : '将连接该服务，仅读取此工具的说明和参数结构。'),
        payload: { args, version },
      }
    },
    async apply(c, { args, version }) {
      const verified = mcpGrant(c, args)
      if (verified.version !== version) invalid('项目或 MCP 授权已变化，请重新核对。', 409)
      return invokeMcp(verified.grant, args.tool, mcpArguments(args.argumentsJson), () => {
        if (mcpGrant(c, args).version !== version) invalid('MCP 授权已变化。', 409)
      })
    },
  },
  ...albumTools,
]
