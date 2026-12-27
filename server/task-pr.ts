import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { AgentRequest } from './contracts.ts'
import { invalid } from './ext-policy.ts'
import { githubObjects } from './github-git.ts'
import { author, commitSelection, diff, maxPatchBytes } from './ops-commit.ts'
import { item, unchanged, version } from './ops-guard.ts'
import { pushOrigin } from './ops-push.ts'
import { publishPull } from './pr-remote.ts'
import { checkRepoPatch, checkText, safeRepoPath } from './repo-safety.ts'
import { repoGit, repoTarget, withRepoWrite } from './repo-target.ts'
import { fetchCommits, remoteDefaultBranch, remoteHeads } from './task-remote.ts'
import { deliveryRecord, recordTaskPull } from './run-delivery.ts'

const pullInput = z.strictObject({
  base: z.string().trim().min(1).max(200).optional(),
  title: commitSelection.shape.message,
  body: z.string().trim().min(1).max(16000),
})

async function defaultBase(path: string) {
  const prefix = 'refs/remotes/origin/'
  const ref = await repoGit(path, ['symbolic-ref', '-q', prefix + 'HEAD']).catch(() => '')
  if (!ref.startsWith(prefix)) invalid('请明确指定 PR 的目标分支（如 main 或 develop）。')
  return ref.slice(prefix.length).trimEnd()
}

// Build an immutable snapshot in a disposable index. Neither checkout, HEAD
// nor either real index is used as a destination, even after approval.
async function snapshot(req: AgentRequest, tree: string, parent: string, base: string, approved?: string) {
  const { ctx, repo, run } = req
  const scope = { ctx, scope: run.projectId }
  const current = item(scope, 'runs', run.id)
  if (
    current.status !== 'running' ||
    current.worktree !== tree ||
    current.repoId !== repo.id ||
    current.issueId !== run.issueId
  )
    invalid('任务已停止或工作树不匹配。')
  const target = await repoTarget(scope, { repoId: repo.id, runId: run.id })
  if (
    target.root !== tree ||
    target.branch ||
    target.revision !== parent ||
    target.repo.path !== repo.path ||
    target.repo.slug !== repo.slug
  )
    invalid('仓库绑定或任务基线已变化。')
  const origin = await pushOrigin(repo.path, repo.slug, base)
  const source = await githubObjects(repo.path).catch(() => invalid('无法确认 Git 对象目录。'))
  const dir = await mkdtemp(join(ctx.dir, 'pr-preview-'))
  const objects = { temp: join(dir, 'objects'), source }
  const git = (args: string[]) => repoGit(tree, args, join(dir, 'index'), { objects })
  try {
    await mkdir(objects.temp)
    await git(['read-tree', parent])
    await git(['add', '--all', '--', '.'])
    const object = (await git(['write-tree'])).trim()
    const entries = (await git(['diff', '--raw', '-z', '--no-renames', parent, object, '--'])).split('\0')
    const paths: string[] = []
    for (let i = 0; i < entries.length - 1; i += 2) {
      const path = entries[i + 1]
      if (
        !/^:(?:100644|100755|000000) (?:100644|100755|000000) /.test(entries[i]) ||
        !path ||
        path.includes('\uFFFD') ||
        !safeRepoPath(path)
      )
        invalid('PR 仅支持普通源码文件，不能包含隐藏或敏感路径、链接或子模块。')
      checkText(path)
      paths.push(path)
    }
    if (!paths.length) invalid('当前任务工作树没有可创建 PR 的变更。')
    const patch = await git([...diff, '-U0', parent, object, '--'])
    if (
      !patch ||
      Buffer.byteLength(patch) > maxPatchBytes ||
      /^Binary files /m.test(patch) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/.test(patch)
    )
      invalid('PR 需要完整的 UTF-8 文本差异，最大 512 KiB。')
    checkRepoPatch(patch, 'PR 差异')
    const change = { origin, object, paths, patch }
    if (approved) {
      unchanged(change, approved)
      req.signal.throwIfAborted()
      // Only promote the checked objects. A rejected preview must not
      // leave even unreachable blobs containing private data in the repo.
      await cp(objects.temp, source, { recursive: true, force: false })
    }
    return change
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function createTaskPull(req: AgentRequest, tree: string, parent: string, input: unknown) {
  // Only legacy sessions can initiate a write during a turn. They still
  // require approval of their exact diff. New tasks publish after success.
  if (req.run.delivery || deliveryRecord(req.ctx, req.run.id))
    invalid('当前任务只允许按派工时的交付方式执行。')
  return (await publish(req, tree, parent, input, false)).url
}

export async function deliverTaskPull(
  req: AgentRequest,
  tree: string,
  base: { ref: string; sha: string },
  draft?: { title: string; body: string },
) {
  const saved = deliveryRecord(req.ctx, req.run.id)
  if (
    req.run.delivery !== 'pr' ||
    saved?.delivery !== 'pr' ||
    saved.slug !== req.repo.slug ||
    saved.path !== req.repo.path
  )
    invalid('任务未授权向此仓库交付 PR。', 409)
  if (saved.prUrl && (!saved.revision || !saved.base || saved.parent !== base.sha))
    invalid('原 PR 并非本工作树发布或基线已变化，请核对后重新派工。', 409)
  const branch = base.ref.startsWith('origin/') ? base.ref.slice(7) : undefined
  if (saved.base && branch && branch !== saved.base)
    invalid('指定分支与原 PR 的目标分支不同，请核对后重新派工。', 409)
  const target = saved.base ?? branch ?? (await remoteDefaultBranch(req.repo, req.signal))
  return publish(
    req,
    tree,
    base.sha,
    {
      base: target,
      title: draft?.title ?? '更新项目代码',
      body: draft?.body ?? '由 MyBrain 的 Codex 任务提交。',
    },
    true,
  )
}

async function publish(
  req: AgentRequest,
  tree: string,
  parent: string,
  input: unknown,
  automatic: boolean,
) {
  const { repo, run, signal } = req
  signal.throwIfAborted()
  if (req.repair || !repo.slug || !/^[a-f0-9]{40}$/.test(parent) || !/^[A-Za-z0-9_-]+$/.test(run.id))
    invalid('仅绑定 GitHub 仓库的手动任务可创建 PR。')
  const parsed = pullInput.safeParse(input)
  if (!parsed.success) invalid('请提供 PR 标题、正文及可选的目标分支名。')
  const { title, body } = parsed.data
  const saved = deliveryRecord(req.ctx, run.id)
  const previous =
    saved?.prUrl && saved.revision ? { url: saved.prUrl, revision: saved.revision } : undefined
  const head = 'mybrain/' + run.id
  const base = parsed.data.base ?? (await defaultBase(repo.path))
  // A new draft on retry must not change an already published commit's
  // identity if GitHub accepted the push but the response was lost.
  // The task title may be taken verbatim from the user's private request.
  checkText([base, title, body].join('\n'))
  const change = await snapshot(req, tree, parent, base)
  const [first, ...rest] = change.paths
  const message = automatic
    ? '更新 ' +
      (first.length <= 140 ? first : '项目代码') +
      (rest.length ? ' 等 ' + change.paths.length + ' 个文件' : '')
    : title
  const ref = 'refs/heads/' + base
  const tip = (await remoteHeads(repo, [ref]))[ref]
  // A local HEAD may contain other, unpublished work. Never push those
  // commits implicitly, even if its tree looks like the requested base.
  if (parent !== tip) {
    const present = await repoGit(tree, ['cat-file', '-t', tip]).catch(() => '')
    if (!present) await fetchCommits(repo, [tip], signal)
    await repoGit(tree, ['merge-base', '--is-ancestor', parent, tip]).catch(() =>
      invalid('任务基线不在目标分支历史中，不能一并推送本地提交。请核对目标分支。'),
    )
  }
  signal.throwIfAborted()
  if (!automatic) {
    const approval = [
      '推送独立分支并创建 GitHub PR · ' + repo.slug,
      head + ' → ' + base,
      '任务基线 ' + parent + ' · 不合并，不部署。推送和 PR 可能触发仓库自动化。',
      title,
      body,
      '变更文件（' + change.paths.length + '）',
      ...change.paths,
      '本次提交差异',
      change.patch,
    ].join('\n')
    if (!(await req.approve(approval, signal))) invalid('创建 PR 未获批准，请勿自动重试。')
  }
  return withRepoWrite(repo.path, async () => {
    signal.throwIfAborted()
    unchanged(deliveryRecord(req.ctx, run.id) ?? null, version(saved ?? null))
    let commitParent = parent
    let same = false
    if (previous) {
      const id = previous.revision
      if (!/^[a-f0-9]{40}$/.test(id)) invalid('原 PR 的提交记录无效。')
      if (!(await repoGit(tree, ['cat-file', '-t', id]).catch(() => '')))
        await fetchCommits(repo, [id], signal)
      await repoGit(tree, ['merge-base', '--is-ancestor', parent, id])
      same = (await repoGit(tree, ['rev-parse', id + '^{tree}'])).trim() === change.object
      commitParent = id
    }
    await snapshot(req, tree, parent, base, version(change))
    // Stable identity lets a retry after a lost response recognize its own
    // branch. No ref is updated locally.
    const date = new Date(run.createdAt).toISOString()
    const revision = same
      ? commitParent
      : (
          await repoGit(
            tree,
            [...author, 'commit-tree', change.object, '-p', commitParent, '-m', message],
            undefined,
            {
              commitDate: date,
            },
          )
        ).trim()
    signal.throwIfAborted()
    req.event('git', '已确认发布 ' + repo.slug + ' · ' + head + ' → ' + base + ' · ' + revision)
    const url = await publishPull(
      repo,
      { base, head, parent, revision, title, body, ...(previous && { previous }) },
      signal,
    )
    req.event('git', '已核实任务 PR · ' + url)
    const linked = recordTaskPull(req.ctx, run, repo, url, { base, parent, revision })
    if (!linked) req.event('warning', '原事项已关联其他 PR，已保留该关联。本次交付链接保存在执行记录。')
    return { url, linked }
  })
}
