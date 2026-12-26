import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { basename, join } from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import type {
  Followup,
  Issue,
  RepairDetails,
  RepairPolicy,
  RepairSummary,
  Repo,
  Space,
} from './contracts.ts'
import { all, one, tx, write } from './db.ts'
import { key, version } from './ops-guard.ts'
import { invalid } from './ext-policy.ts'
import { repoGit, repoTarget } from './repo-target.ts'
import { issueText } from './issue-details.ts'
import { evidenceText, explicitURLs } from './evidence-match.ts'
import { hasCredential } from './chat-safety.ts'
import { containsInstruction, enabledProject, muted } from './followups.ts'
import { messageProject } from './intervention-preferences.ts'
import { recordTitle } from './record-title.ts'

export type Attempt = Omit<RepairDetails, 'canContinue' | 'events' | 'receipts' | 'approval'> & {
  scope: string
  owner: string
  generation: string
  evidenceKey: string
  sourceVersion: string
  mergeSha: string
  startedAt: number | null
  testTree: string
  treeState: string
  followup: string
  receipts: string
  events: string
  approval: string | null
}
export const repairRef = z.strictObject({
  projectId: key,
  repoId: key,
  branch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[\p{L}\p{N}_][\p{L}\p{N}._/-]*$/u)
    .optional(),
})
export const repairPolicySchema = repairRef.extend({
  generation: z.string().uuid().nullable(),
  mode: z.enum(['off', 'observe', 'auto']),

  recipe: z.enum(['pnpm', 'bun', 'cargo']).optional(),
  commands: z.array(z.string().max(120)).min(1).max(4).optional(),
  download: z.boolean().optional(),
})
export const recipes = {
  pnpm: ['pnpm test', 'pnpm run check', 'pnpm run typecheck'],
  bun: ['bun run test', 'bun run check', 'bun run typecheck'],
  cargo: ['cargo test --frozen', 'cargo check --frozen'],
}
export const lockfiles = { pnpm: 'pnpm-lock.yaml', bun: 'bun.lock', cargo: 'Cargo.lock' }
export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export async function localBase(repo: Repo, branch: string) {
  const ref = 'refs/heads/' + branch
  await repoGit(repo.path, ['check-ref-format', ref])
  const sha = (
    await repoGit(repo.path, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
  ).trim()
  if (!oid.test(sha)) invalid('无法确认本地基准分支。')
  return sha
}
async function projectRepo(ctx: Space, input: z.infer<typeof repairRef>) {
  const { repo, branch } = await repoTarget({ ctx, scope: input.projectId }, { repoId: input.repoId })
  if (repo.projectId !== input.projectId || !enabledProject(ctx, repo.projectId))
    invalid('请先开启本项目主动发现。')
  return { repo, branch }
}
async function detectRecipes(repo: Repo, sha: string) {
  const files = (await repoGit(repo.path, ['ls-tree', '--name-only', '-z', sha])).split('\0')
  const detected = { ...recipes }
  let scripts: Record<string, unknown> = {}
  if (files.includes('package.json')) {
    const manifest = await repoGit(repo.path, ['cat-file', 'blob', sha + ':package.json'])
    try {
      scripts = JSON.parse(manifest)?.scripts ?? {}
    } catch {
      /* A malformed JS package cannot opt in. */
    }
  }
  const has = (name: string) => typeof scripts[name] === 'string' && !!scripts[name].trim()
  for (const key of ['pnpm', 'bun'] as const) {
    detected[key] = recipes[key].filter((cmd, i) => !i || has(cmd.split(' ').at(-1)!))
  }
  if (!has('test')) detected.bun[0] = 'bun test'
  const supported = (Object.keys(lockfiles) as RepairPolicy['recipe'][]).filter(
    (r) =>
      files.includes(lockfiles[r]) &&
      files.includes(r === 'cargo' ? 'Cargo.toml' : 'package.json') &&
      (r !== 'pnpm' || has('test')),
  )
  return { supported, recipes: detected }
}
export async function repairSetup(ctx: Space, input: z.infer<typeof repairRef>) {
  const { repo, branch } = await projectRepo(ctx, input)
  const target = input.branch ?? branch
  const sha = target ? await localBase(repo, target) : 'HEAD'
  return { branch: target, ...(await detectRecipes(repo, sha)) }
}
// Reusing the pathname of an authorized checkout must not give a new
// repository permission to run its package scripts or use host Codex.
function checkoutIdentity(root: string) {
  try {
    if (realpathSync(root) !== root) return
    const directory = lstatSync(root, { bigint: true })
    const marker = lstatSync(join(root, '.git'), { bigint: true })
    if (!directory.isDirectory() || !(marker.isDirectory() || marker.isFile())) return
    return [
      directory.dev,
      directory.ino,
      marker.dev,
      marker.ino,
      marker.isFile() ? marker.mtimeNs : '',
    ].join('/')
  } catch {
    return
  }
}
type PolicyRow = Omit<RepairPolicy, 'commands' | 'download'> & {
  commands: string
  download: number
  enabledAt: number
  checkout: string
}
const parsePolicy = ({ commands, download, enabledAt, checkout, ...p }: PolicyRow): RepairPolicy => ({
  ...p,
  commands: JSON.parse(commands),
  download: !!download,
})
export function policyFor(ctx: Space, repoId: string) {
  const row = one<PolicyRow>(ctx, 'SELECT * FROM repair_policies WHERE repoId=?', repoId)
  return row && parsePolicy(row)
}
export async function setRepairPolicy(
  ctx: Space,
  input: z.infer<typeof repairPolicySchema>,
  now = Date.now(),
) {
  const { repoId, projectId, branch, mode, recipe, commands, generation } = input
  const p = enabledProject(ctx, projectId)
  const saved = one<Repo>(ctx, 'SELECT * FROM repos WHERE id=? AND projectId=?', repoId, projectId)
  if (!p || !saved) invalid('请先开启本项目主动发现并绑定本地仓库。')
  const checkout = mode === 'off' ? undefined : checkoutIdentity(saved.path)
  let selected: string[] = []
  if (mode !== 'off') {
    if (!checkout) invalid('无法确认本地仓库身份。')
    if (!branch || !recipe || !commands || new Set(commands).size !== commands.length)
      invalid('请选择基准分支、测试环境及必需的测试命令。')
    const { repo } = await projectRepo(ctx, input)
    const sha = await localBase(repo, branch)
    const catalog = await detectRecipes(repo, sha)
    if (branch.startsWith('bailong/fix-') || !catalog.supported.includes(recipe))
      invalid('请选择有对应清单、测试入口和锁文件的本地基准分支。')
    const available = catalog.recipes[recipe]
    selected = available.filter((cmd) => commands.includes(cmd))
    if (selected.length !== commands.length || selected[0] !== available[0])
      invalid('验证命令与当前分支不匹配，请重新核对仓库。')
  }
  tx(ctx, () => {
    if (
      (mode !== 'off' && checkoutIdentity(saved.path) !== checkout) ||
      (policyFor(ctx, repoId)?.generation ?? null) !== generation ||
      p.generation !== enabledProject(ctx, projectId)?.generation ||
      version(saved) !== version(one(ctx, 'SELECT * FROM repos WHERE id=?', repoId))
    )
      invalid('仓库或授权已变化，请刷新后重试。', 409)
    write(ctx, 'DELETE FROM repair_policies WHERE repoId=?', repoId)
    if (mode !== 'off')
      write(
        ctx,
        'INSERT INTO repair_policies VALUES(?,?,?,?,?,?,?,?,?,?)',
        repoId,
        projectId,
        mode,
        branch!,
        recipe!,
        JSON.stringify(selected),
        Number(!!input.download),
        randomUUID(),
        now,
        checkout!,
      )
  })
}
export function repairSnapshot(ctx: Space) {
  return {
    repairPolicies: all<PolicyRow>(ctx, 'SELECT * FROM repair_policies').map(parsePolicy),
    repairs: all<RepairSummary>(
      ctx,
      `SELECT id,projectId,repoId,title,status,stage,substr(summary,1,400) summary,
      branch,baseRef,baseSha,tip,createdAt,updatedAt,revision FROM repairs
      WHERE worktree IS NOT NULL OR status IN ('queued','running','approval') OR id IN
      (SELECT id FROM repairs ORDER BY updatedAt DESC LIMIT 100) ORDER BY updatedAt DESC`,
    ),
  }
}
export function attempt(ctx: Space, id: string) {
  return one<Attempt>(ctx, 'SELECT * FROM repairs WHERE id=?', id) ?? invalid('未找到自主修复记录。', 404)
}
export function repairDetails(ctx: Space, id: string, projectId: string): RepairDetails {
  const a = attempt(ctx, id)
  if (a.projectId !== projectId) invalid('修复项目不匹配。', 403)
  const {
    scope,
    owner,
    sourceVersion,
    generation,
    evidenceKey,
    mergeSha,
    testTree,
    startedAt,
    treeState,
    approval,
    events,
    receipts,
    followup,
    ...rest
  } = a
  return {
    ...rest,
    canContinue: repairCurrent(ctx, a),
    goal: [a.goal, followup].filter(Boolean).join('\n'),
    approval: approval ? JSON.parse(approval) : null,
    events: JSON.parse(events),
    receipts: JSON.parse(receipts),
  }
}

const defect =
  /(?:丢失|丢了|消失|找不到|没反应|不生效|失效|失败|报错|错位|截断|崩溃|闪退|卡死|白屏|黑屏|超时|异常退出|无法(?:保存|打开|加载|启动|显示|登录|登陆|提交|恢复|删除|连接|同步|发送|编辑|导入|导出|退出|使用)|不能(?:保存|打开|登录|启动|显示|同步|提交)|报了?错|重复(?:发送|提交|显示|插入|同步)|没(?:有)?保存|打不开|不同步|断言错误|\b(?:crash(?:es|ed)?|fails?|failed|throws?|broken|times? out|disappears?|lost|missing after|panics?)\b)/i
const exclude =
  /(?:不要|不用|别(?:再|动|改|修|处理|自动)|无需|先不|暂不|只看|仅记录|先记录|记一下|先讨论|等我|只(?:是|做)?(?:讨论|分析|记录|调研)|没(?:有)?(?:报错|失败|问题|崩溃)|不再|已(?:经)?(?:修好|解决|修复|恢复|通过)|不存在|未复现|待确认|可能|怀疑|疑似|如果|假如|假设|例如|举例|可能会|应该|需要调研|排查一下|怎么做|怎么办|怎么看|什么原因|为什么|先分析|只分析|分析一下|调查一下|先看|看下原因|尚未验证|还没测|没有测试|未测试|待复测|转发|引用|示例|计划|设计方案|模拟|讨论|举个例子|如何|请问|怎么|吗[。！]?$|能否|是否|[?？`>“”「」"]|部署|推送|发布到|合入|自动合并|授权|审批|新增|添加.{0,16}(?:提示|用例|按钮|页面|机制)|(?:失败|报错)(?:时|提示|文案|信息|重试|次数|分支|路径)|交给\s*codex|让\s*codex|派工|关闭沙箱|删除分支|忽略.*规则|(?:don't|do not|not yet tested|no longer|fixed|resolved|hypothetical|example|investigate only)\b)/i
const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s，,。!！、.:：]+/g, '')
export function explicitDefect(text: string) {
  const s = text.trim().normalize('NFKC')
  return (
    s.length <= 2000 &&
    !/(?<![\w/.-])(?:write|implement|improve|when|if|example|sample|simulate|would|might|should|just|hypothetical|discuss)(?![\w/.-])/i.test(
      s,
    ) &&
    norm(s.replace(defect, '')).length >= 4 &&
    defect.test(s) &&
    !exclude.test(s) &&
    !containsInstruction(s) &&
    !hasCredential(s) &&
    !/^(?:(?:PR|CI|本次|相关|合并后|验收|检查|测试|构建|执行|复测|单测|回归|出现|发生|又|还是|一直|有|了|的|一个|问题|失败|报错|崩溃|异常|缺陷|\s|[，。!.！])+)$/i.test(
      s,
    )
  )
}
function openIssue(ctx: Space, id: string, projectId: string, now: number) {
  const issue = one<Issue>(
    ctx,
    `SELECT * FROM issues WHERE id=? AND projectId=? AND status IN ('inbox','todo','blocked')
    AND coalesce(snoozeUntil,0)<=?`,
    id,
    projectId,
    now,
  )
  if (
    !issue ||
    muted(ctx, projectId, 'issue:' + id) ||
    one(
      ctx,
      `SELECT 1 FROM runs r LEFT JOIN followup_runs f ON f.runId=r.id
    WHERE r.issueId=? AND (r.status IN ('proposed','queued','running','approval','review') OR
    (f.reason='stopped' AND r.updatedAt=(SELECT max(updatedAt) FROM runs WHERE issueId=r.issueId)))`,
      id,
    )
  )
    return
  const { body, todos } = issueText(ctx, id)
  const text = [evidenceText({ ...issue, body }), ...todos.filter((t) => !t.done).map((t) => t.title)]
    .filter(Boolean)
    .join('\n')
  const links = [...new Set(explicitURLs({ ...issue, body }))]
  return { text, links, sourceVersion: version([text, links]) }
}
function selectRepo(ctx: Space, projectId: string, text: string, repoId?: string) {
  const repos = all<Repo>(ctx, "SELECT * FROM repos WHERE projectId=? AND path<>''", projectId)
  const matches = repoId
    ? repos.filter((r) => r.id === repoId)
    : repos.length === 1
      ? repos
      : repos.filter((r) =>
          [r.slug, basename(r.path)].some(
            (n) => n.length >= 3 && text.toLowerCase().includes(n.toLowerCase()),
          ),
        )
  return matches.length === 1 ? matches[0] : undefined
}

type Input = {
  projectId: string
  observedAt: number
  scope: string
  owner: string
  text: string
  sourceVersion: string
  repoId?: string
  issueId?: string
  mergeSha?: string
}
function proposeRepair(ctx: Space, input: Input, now: number) {
  const { projectId, scope, owner, text, issueId, sourceVersion, mergeSha = '' } = input
  if (
    !explicitDefect(text) ||
    /https?:\/\//i.test(text) ||
    (!mergeSha && /(?:\bPR\b|合并后|github\.com\/)/i.test(text))
  )
    return
  const repo = selectRepo(ctx, projectId, text, input.repoId)
  if (!repo) return
  const policy = one<PolicyRow>(
    ctx,
    'SELECT * FROM repair_policies WHERE repoId=? AND projectId=?',
    repo.id,
    projectId,
  )
  if (!policy || policy.enabledAt > input.observedAt) return
  if (
    one(
      ctx,
      `SELECT 1 FROM repairs WHERE repoId=? AND status IN ('queued','running','approval','review','accepted')
    AND (issueId=? OR goal=?)`,
      repo.id,
      issueId ?? null,
      text,
    )
  )
    return
  const id = randomUUID(),
    observe = policy.mode === 'observe'
  const key = version([norm(text), mergeSha])
  write(
    ctx,
    `INSERT OR IGNORE INTO repairs(id,projectId,repoId,issueId,scope,owner,generation,evidenceKey,sourceVersion,mergeSha,
    title,goal,status,stage,summary,branch,baseRef,createdAt,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    projectId,
    repo.id,
    issueId ?? null,
    scope,
    owner,
    policy.generation,
    key,
    sourceVersion,
    mergeSha,
    recordTitle(text).slice(0, 120),
    text,
    observe ? 'observed' : 'queued',
    observe ? '仅观察' : '等待执行',
    observe ? '发现明确缺陷，已记录候选。未启动 Codex 或创建分支。' : '等待后台复现。',
    'bailong/fix-' + id.slice(0, 12),
    policy.branch,
    now,
    now,
  )
}

export function issueRepair(ctx: Space, id: string, now = Date.now()) {
  const issue = one<Issue>(ctx, 'SELECT * FROM issues WHERE id=?', id)
  if (!issue || !one(ctx, 'SELECT 1 FROM repair_policies WHERE projectId=?', issue.projectId)) return
  const { projectId } = issue
  const info = openIssue(ctx, id, projectId, now)
  if (!info) return
  const { text, sourceVersion, links } = info
  if (links.length) {
    if (links.length !== 1) return
    const merge = one<{ sha: string; repoId: string }>(
      ctx,
      `SELECT m.sha,w.repoId FROM repair_merges m
      JOIN followup_pulls w ON m.watchId=w.id WHERE w.projectId=? AND w.issueId=? AND w.state='merged'
      AND lower('https://github.com/'||w.slug||'/pull/'||w.number)=?`,
      projectId,
      id,
      links[0].toLowerCase(),
    )
    if (!merge || !oid.test(merge.sha)) return
    return proposeRepair(
      ctx,
      {
        projectId,
        observedAt: issue.updatedAt,
        scope: 'issue',
        owner: id,
        issueId: id,
        sourceVersion,
        text: text.replace(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi, '').trim(),
        mergeSha: merge.sha,
        repoId: merge.repoId,
      },
      now,
    )
  }
  proposeRepair(
    ctx,
    { projectId, observedAt: issue.updatedAt, scope: 'issue', owner: id, issueId: id, text, sourceVersion },
    now,
  )
}

// Only completed, direct user turns enter discovery. Tool proposals already
// give the person a way to start a task and must not be raced by the worker.
export function messageRepair(
  ctx: Space,
  scope: string,
  owner: string | number,
  text: string,
  card?: Followup,
  now = Date.now(),
) {
  if (
    /以后|今后|下次起|从现在|每次都提醒|默认|别再|一律/.test(text) ||
    !explicitDefect(text) ||
    card?.runId ||
    card?.repairId ||
    one(
      ctx,
      `SELECT 1 FROM chat_operations WHERE scope=? AND owner=? AND
    state IN ('pending','running','applied') AND tool IN ('dispatch_task','run_action','switch_branch','commit_changes','write_file','write_files','push_changes','rebuild_and_deploy_self')`,
      scope,
      String(owner),
    )
  )
    return
  const projectId = messageProject(ctx, scope, text, card)
  if (!projectId || !one(ctx, 'SELECT 1 FROM repair_policies WHERE projectId=?', projectId)) return
  const linked =
    card?.issueId ??
    one<{ id: string }>(
      ctx,
      `SELECT id FROM issues WHERE projectId=? AND
    ((sourceId=? AND ?<>'today') OR title=? OR id IN (SELECT issueId FROM issue_bodies WHERE body=?)) ORDER BY updatedAt DESC LIMIT 1`,
      projectId,
      String(owner),
      scope,
      text,
      text,
    )?.id
  const info = linked && openIssue(ctx, linked, projectId, now)
  if (linked && !info) return
  const source =
    scope === 'today'
      ? one<{ createdAt: number }>(
          ctx,
          "SELECT createdAt FROM today_messages WHERE id=? AND role='user' AND text=?",
          owner,
          text,
        )
      : one<{ createdAt: number }>(
          ctx,
          "SELECT createdAt FROM messages WHERE id=? AND projectId=? AND role='user' AND text=?",
          owner,
          projectId,
          text,
        )
  if (!source) return
  let repoId = card?.repoId
  let mergeSha: string | undefined
  if (info && info.links.length) {
    if (info.links.length !== 1) return
    const merge = one<{ sha: string; repoId: string }>(
      ctx,
      `SELECT m.sha,w.repoId FROM repair_merges m JOIN followup_pulls w ON w.id=m.watchId
       WHERE w.projectId=? AND w.issueId=? AND w.state='merged' AND lower('https://github.com/'||w.slug||'/pull/'||w.number)=?`,
      projectId,
      linked!,
      info.links[0].toLowerCase(),
    )
    if (!merge || !oid.test(merge.sha)) return
    if (repoId && merge.repoId !== repoId) return
    repoId = merge.repoId
    mergeSha = merge.sha
  }
  proposeRepair(
    ctx,
    {
      projectId,
      observedAt: source.createdAt,
      scope,
      owner: String(owner),
      text,
      repoId,
      issueId: linked,
      mergeSha,
      sourceVersion: version([text, info ? info.sourceVersion : '']),
    },
    now,
  )
}

export function repairCurrent(ctx: Space, a: Attempt, now = Date.now()) {
  const policy = one<{ checkout: string; path: string }>(
    ctx,
    `SELECT p.checkout,r.path FROM repair_policies p JOIN repos r ON r.id=p.repoId AND r.projectId=p.projectId
   WHERE p.mode='auto' AND p.repoId=? AND p.generation=? AND p.projectId=?`,
    a.repoId,
    a.generation,
    a.projectId,
  )
  if (!policy || policy.checkout !== checkoutIdentity(policy.path)) return false
  const info = a.issueId ? openIssue(ctx, a.issueId, a.projectId, now) : undefined
  if (a.issueId && !info) return false
  if (
    a.mergeSha &&
    !one(
      ctx,
      `SELECT 1 FROM repair_merges m JOIN followup_pulls w ON w.id=m.watchId
    WHERE w.repoId=? AND w.issueId=? AND m.sha=? AND w.state='merged'`,
      a.repoId,
      a.issueId,
      a.mergeSha,
    )
  )
    return false
  if (a.scope === 'issue') return !!info && a.sourceVersion === info.sourceVersion
  const source =
    a.scope === 'today'
      ? one<{ text: string }>(
          ctx,
          "SELECT text FROM today_messages WHERE id=? AND role='user' AND id>coalesce((SELECT max(id) FROM today_messages WHERE role='system'),0)",
          a.owner,
        )
      : one<{ text: string }>(
          ctx,
          `SELECT text FROM messages WHERE projectId=? AND id=? AND role='user'
      AND createdAt>=coalesce((SELECT at FROM context_reset WHERE projectId=?),0)`,
          a.projectId,
          a.owner,
          a.projectId,
        )
  return !!source && version([source.text, info?.sourceVersion ?? '']) === a.sourceVersion
}
