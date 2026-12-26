import { z } from 'zod'
import type { AgentRequest, Repo, Run, Space, TaskGit } from './contracts.ts'
import { one, write } from './db.ts'
import { invalid } from './ext-policy.ts'
import { git, verifyRepo, worktree } from './agent-git.ts'
import { fetchCommits, remoteHeads } from './task-remote.ts'

const ref = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N}._/-]*$/u)
export const taskRefs = { baseRef: ref.optional(), compareRef: ref.optional() }
type Selection = { baseRef?: string; compareRef?: string }
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Only the explicit origin/ and pr/ forms consult GitHub. Local branch names
// never fall back to remote branches, tags, rev expressions or a different HEAD.
function remoteRef(name: string) {
  if (name.startsWith('origin/')) return 'refs/heads/' + name.slice(7)
  if (name.startsWith('pr/')) {
    if (!/^pr\/[1-9]\d{0,8}$/.test(name)) invalid('PR 基线请使用 pr/编号。')
    return 'refs/pull/' + name.slice(3) + '/head'
  }
}

async function localCommit(path: string, name: string) {
  const revision = name === 'HEAD' || oid.test(name) ? name : 'refs/heads/' + name
  try {
    if (revision.startsWith('refs/')) await git(path, ['check-ref-format', revision])
    const sha = (
      await git(path, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])
    ).trim()
    if (oid.test(sha) && (!oid.test(name) || name === sha)) return sha
  } catch {
    // Report only the requested name, never Git diagnostics or credentials.
  }
  invalid('本地无法核实 ' + name + '。请核对分支或完整提交号，远端分支请使用 origin/分支名。')
}

async function resolveRefs(repo: Repo, baseRef: string, compareRef: string | null) {
  await verifyRepo(repo).catch((e: Error) => invalid(e.message))
  const refs = new Set<string>()
  for (const name of [baseRef, compareRef]) {
    if (!name) continue
    const remote = remoteRef(name)
    if (remote) refs.add(remote)
  }
  const heads = refs.size ? await remoteHeads(repo, [...refs]) : {}
  const resolve = (name: string) => {
    const remote = remoteRef(name)
    return remote ? heads[remote] : localCommit(repo.path, name)
  }
  const baseSha = await resolve(baseRef)
  const compareSha = compareRef ? await resolve(compareRef) : null
  return { baseRef, baseSha, compareRef, compareSha }
}

async function checkClean(tree: string) {
  if (
    (await git(tree, ['branch', '--show-current'])).trim() ||
    (await git(tree, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ]))
  )
    invalid('只能为干净的分离工作树更换基线。请先核对任务中的修改、未跟踪和被忽略文件。', 409)
}

export function taskGit(ctx: Space, id: string) {
  return one<TaskGit & { pending: number }>(
    ctx,
    'SELECT baseRef,baseSha,compareRef,compareSha,switchFrom,pending FROM run_git WHERE runId=?',
    id,
  )
}

export function saveTaskGit(ctx: Space, id: string, plan?: TaskGit) {
  if (plan)
    write(
      ctx,
      'INSERT OR REPLACE INTO run_git(runId,baseRef,baseSha,compareRef,compareSha,switchFrom) VALUES(?,?,?,?,?,?)',
      id,
      plan.baseRef,
      plan.baseSha,
      plan.compareRef,
      plan.compareSha,
      plan.switchFrom,
    )
}

export async function previewGit(ctx: Space, repo: Repo, selection: Selection, run?: Run) {
  if (!selection.baseRef && !selection.compareRef) return
  const tree = run?.worktree ? await worktree(ctx, repo, run) : undefined
  const current = tree ? await localCommit(tree, 'HEAD') : undefined
  const prior = run && taskGit(ctx, run.id)
  const base = selection.baseRef ?? current ?? prior?.baseRef ?? 'HEAD'
  const refs = await resolveRefs(repo, base, selection.compareRef ?? prior?.compareRef ?? null)
  const switchFrom = current && current !== refs.baseSha ? current : null
  if (tree && switchFrom) await checkClean(tree)
  return { ...refs, switchFrom }
}

export function describeGit(plan?: TaskGit) {
  if (!plan) return '基线 · 首次执行时的本地 HEAD，继续时保留原工作树。'
  return [
    '基线 · ' + plan.baseRef + ' · ' + plan.baseSha,
    plan.compareRef && '只读对照 · ' + plan.compareRef + ' · ' + plan.compareSha,
    plan.switchFrom && '将从 ' + plan.switchFrom + ' 切换干净的任务工作树，保留原仓库分支。',
    [plan.baseRef, plan.compareRef].some((name) => name && remoteRef(name)) &&
      '由工作台通过 gh 核验 GitHub，按需获取提交对象。沙箱不继承登录凭据。',
  ]
    .filter(Boolean)
    .join('\n')
}

// Only the worker may fetch objects or switch a previously registered tree.
// A read of the run (including the repo tools) must never perform either.
export async function prepareTaskTree(req: AgentRequest) {
  const { ctx, repo, run, signal } = req
  const plan = taskGit(ctx, run.id)
  if (plan?.pending) {
    const checked = await resolveRefs(repo, plan.baseRef, plan.compareRef)
    if (checked.baseSha !== plan.baseSha || checked.compareSha !== plan.compareSha)
      invalid('基线或对照分支已变化，已停止派工。请重新核对并确认目标提交。', 409)
  }
  if (plan) {
    const missing = new Set<string>()
    for (const [name, sha] of [
      [plan.baseRef, plan.baseSha],
      [plan.compareRef, plan.compareSha],
    ]) {
      if (!name || !sha) continue
      if (!oid.test(sha)) invalid('任务提交号无效。')
      if (remoteRef(name) && !(await localCommit(repo.path, sha).catch(() => null))) missing.add(sha)
    }
    if (missing.size) await fetchCommits(repo, [...missing], signal)
  }
  signal.throwIfAborted()
  const tree = await worktree(ctx, repo, run, plan?.baseSha)
  req.progress({ worktree: tree })
  const current = await localCommit(tree, 'HEAD')
  if (plan && current !== plan.baseSha) {
    if (!plan.pending || current !== plan.switchFrom) invalid('任务工作树基线已变化，请核对后再继续。')
    await checkClean(tree)
    signal.throwIfAborted()
    await git(tree, [
      'switch',
      '--detach',
      '--no-recurse-submodules',
      '--no-overwrite-ignore',
      plan.baseSha,
    ])
    if ((await localCommit(tree, 'HEAD')) !== plan.baseSha) invalid('未能切换任务基线，已停止执行。')
  }
  if (plan?.pending) write(ctx, 'UPDATE run_git SET pending=0,switchFrom=NULL WHERE runId=?', run.id)
  const base = { ref: plan?.baseRef ?? 'HEAD', sha: plan?.baseSha ?? current }
  const compare =
    plan?.compareRef && plan.compareSha ? { ref: plan.compareRef, sha: plan.compareSha } : undefined
  return { tree, base, compare }
}
