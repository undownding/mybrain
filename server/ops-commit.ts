import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { diffTree, truncatedDiffSuffix } from './agent-git.ts'
import { verifyCommitBase } from './commit-base.ts'
import { checkRepoPatch, RepoCheckError } from './repo-safety.ts'
import { invalid } from './ext-policy.ts'
import { item, unchanged, version } from './ops-guard.ts'
import type { OpContext, OpTool, ReadScope } from './ops-types.ts'
import {
  readRepoText,
  repoChanges,
  repoGit,
  repoTarget,
  repoWrite,
  safeRepoPath,
  targetFields,
} from './repo-target.ts'

export const maxPatchBytes = 512 * 1024
export const commitSelection = z.strictObject({
  paths: z.array(z.string().min(1).max(1024)).min(1).max(100),
  message: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\x00-\x1f\x7f]+$/),
})
const schema = z.object({ ...targetFields, ...commitSelection.shape })
export const diff = [
  'diff',
  '--full-index',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]
export const author = [
  '-c',
  'user.name=MyBrain',
  '-c',
  'user.email=mybrain@localhost',
  '-c',
  'commit.gpgSign=false',
]

async function inspect(c: ReadScope, a: { repoId: string; runId?: string }) {
  const target = await repoTarget(c, { repoId: a.repoId })
  if (!target.branch) invalid('绑定仓库处于分离 HEAD，请先切换到目标分支。')
  const busy = [
    'MERGE_HEAD',
    'REVERT_HEAD',
    'CHERRY_PICK_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
  ]
  if (busy.some((name) => existsSync(join(target.root, '.git', name))))
    invalid('请先完成进行中的 Git 操作。')
  const local = await repoChanges(target.root)
  if (local.some((line) => ![' ', '?'].includes(line[0])))
    invalid('存在已暂存或冲突的改动，不会改动现有暂存区。')

  const source = a.runId ? await repoTarget(c, a) : target
  const run = a.runId ? item(c, 'runs', a.runId) : undefined
  if (run) {
    if (run.status !== 'accepted') invalid('只能整合已验收任务。')
    if (local.length || source.branch)
      invalid('整合需要干净的目标分支和处于分离 HEAD 的任务工作树，请核对两个工作树。')
    if (run.diff.endsWith(truncatedDiffSuffix))
      throw new RepoCheckError('任务差异超过 512 KiB，验收快照不完整，请在本机核对完整工作树。')
    if (!run.diff || (await diffTree(c.ctx, target.repo, run)) !== run.diff)
      throw new RepoCheckError('任务差异为空或验收后发生了变化，请重新核对。')
  }
  const changes = a.runId ? await repoChanges(source.root) : local
  return { target, source, run, changes }
}

// Use the exact same repository, detached worktree and accepted-diff checks
// as the user-initiated preview. The existence of a worktree proves nothing.
export async function remainingIntegration(c: ReadScope, repoId: string, runId: string) {
  const { target, source, run, changes } = await inspect(c, { repoId, runId })
  if (!run || !changes.length || changes.length > 500) return
  const paths = changes.map((line) => line.slice(3))
  if (changes.some((line, i) => !/^( M|\?\?) /.test(line) || !safeRepoPath(paths[i]))) return
  checkRepoPatch(run.diff)
  const previous =
    source.revision === target.revision
      ? new Set<string>()
      : await verifyCommitBase(c, run, target, source, [])
  if ([...previous].some((path) => !paths.includes(path))) return
  const remaining = paths.filter((path) => !previous.has(path))
  for (const path of remaining) await readRepoText(source.root, path)
  unchanged(await repoTarget(c, { repoId }), version(target))
  return {
    branch: target.branch,
    revision: target.revision,
    binding: version(target),
    paths: remaining,
    integrated: previous.size,
  }
}

async function preview(c: OpContext, a: z.infer<typeof schema>) {
  const { target, source, run, changes } = await inspect(c, a)
  const paths = [...new Set(a.paths)]
  const files = []
  for (const path of paths) {
    if (!safeRepoPath(path) || !changes.some((line) => line.slice(3) === path && /^( M|\?\?) /.test(line)))
      invalid('请仅指定 git status 中未暂存的新增或修改文件。')
    files.push({ path, content: await readRepoText(source.root, path) })
  }
  if (run && source.revision !== target.revision) await verifyCommitBase(c, run, target, source, paths)
  // Intent-to-add in a disposable index includes new files in the preview
  // without staging their contents or modifying either checkout's index.
  const index = join(c.ctx.dir, 'index-' + randomUUID())
  try {
    await repoGit(source.root, ['read-tree', target.revision], index)
    await repoGit(source.root, ['add', '--intent-to-add', '--', ...paths], index)
    const patch = await repoGit(source.root, [...diff, target.revision, '--', ...paths], index)
    if (!patch || /^Binary files /m.test(patch)) invalid('无法展示完整的文本差异。')
    const bytes = Buffer.byteLength(patch)
    if (bytes > maxPatchBytes)
      throw new RepoCheckError(`提交差异共 ${bytes} 字节，超过 512 KiB。请按文件分批提交。`)
    checkRepoPatch(patch)
    return { target, source, paths, patch, message: a.message, contentsDigest: version({ target, files }) }
  } finally {
    await unlink(index).catch(() => {})
  }
}

export const commitChanges: OpTool = {
  name: 'commit_changes',
  description:
    '提议将指定的新增或已修改文本文件提交到绑定仓库当前分支。指定 runId 时整合已验收任务，要求目标干净，基线相同或仅含该任务已确认的前几批。先查 git status，列出明确的 paths。优先一次提交，最多 100 个文件、512 KiB 差异。分批时仅选未整合的文件。用户本轮明确要求的推送或部署将在提交成功后分别出卡。',
  schema,
  async prepare(c, a) {
    const change = await preview(c, a)
    const { target, patch } = change
    return {
      title: (a.runId ? '整合已验收任务 · ' : '本地提交 · ') + target.branch,
      detail: [
        target.root + ' · ' + target.branch + ' · ' + target.revision,
        a.runId && '来自任务 ' + a.runId + '，保留独立工作树。',
        '由 MyBrain 在本地提交，不运行 Git 钩子，不推送或部署。',
        a.message,
        patch,
      ]
        .filter(Boolean)
        .join('\n\n'),
      payload: { a, baseline: version(change), target, contentsDigest: change.contentsDigest },
    }
  },
  apply: repoWrite(async (c, { a, baseline }) => {
    const change = await preview(c, a)
    unchanged(change, baseline)
    const { target, source, paths, patch } = change
    const index = a.runId ? join(c.ctx.dir, 'index-' + randomUUID()) : undefined
    try {
      if (index) await repoGit(source.root, ['read-tree', target.revision], index)
      await repoGit(source.root, ['add', '--', ...paths], index)
      // Freeze the staged tree before comparing. A path-based commit would
      // reopen working files and could include changes made after approval.
      const tree = (await repoGit(source.root, ['write-tree'], index)).trim()
      const staged = await repoGit(source.root, [...diff, target.revision, tree, '--'], index)
      if (staged !== patch) invalid('暂存差异已变化，未提交，请核对暂存区。')
      const commit = (
        await repoGit(
          source.root,
          [...author, 'commit-tree', tree, '-p', target.revision, '-m', a.message],
          index,
        )
      ).trim()
      unchanged(await repoTarget(c, { repoId: a.repoId }), version(target))
      if (index) {
        await repoGit(target.root, [
          'merge',
          '--ff-only',
          '--no-autostash',
          '--no-overwrite-ignore',
          '--no-verify-signatures',
          commit,
        ])
      } else {
        await repoGit(target.root, [
          ...author,
          'update-ref',
          '-m',
          'commit: ' + a.message,
          'refs/heads/' + target.branch,
          commit,
          target.revision,
        ])
      }
      const actual = await repoTarget(c, { repoId: a.repoId })
      const { branch, revision } = actual
      unchanged(actual, version({ ...target, revision }))
      if (
        revision !== commit ||
        (await repoGit(target.root, [...diff, target.revision, revision, '--'])) !== patch
      )
        invalid('提交后状态有变化，请重新核对当前分支与提交。')
      return {
        repoId: a.repoId,
        runId: a.runId,
        branch,
        revision,
        message:
          (a.runId ? '已整合任务所选文件并本地提交至 ' : '已本地提交至 ') +
          branch +
          ' · ' +
          revision +
          '，本步未推送或部署。',
      }
    } finally {
      if (index) await unlink(index).catch(() => {})
    }
  }),
}
