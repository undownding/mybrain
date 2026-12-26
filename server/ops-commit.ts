import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { diffTree } from './agent-git.ts'
import { invalid } from './ext-policy.ts'
import { item, unchanged, version } from './ops-guard.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import {
  readRepoText,
  repoChanges,
  repoGit,
  repoTarget,
  repoWrite,
  safeRepoPath,
  targetFields,
} from './repo-target.ts'

const schema = z.object({
  ...targetFields,
  paths: z.array(z.string().min(1).max(1024)).min(1).max(30),
  message: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\x00-\x1f\x7f]+$/),
})
const diff = ['diff', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
const author = [
  '-c',
  'user.name=MyBrain',
  '-c',
  'user.email=mybrain@localhost',
  '-c',
  'commit.gpgSign=false',
]

async function preview(c: OpContext, a: z.infer<typeof schema>) {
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
  if (a.runId) {
    const run = item(c, 'runs', a.runId)
    if (run.status !== 'accepted') invalid('只能整合已验收任务。')
    if (local.length || source.branch || source.revision !== target.revision)
      invalid('需要干净的目标分支，且提交与任务的分离 HEAD 相同。请先核对两个工作树。')
    if (
      !run.diff ||
      run.diff.includes('…差异超过 512 KiB') ||
      (await diffTree(c.ctx, target.repo, run)) !== run.diff
    )
      invalid('任务差异为空、不完整或验收后发生了变化，请重新核对。')
  }
  const changes = a.runId ? await repoChanges(source.root) : local
  const paths = [...new Set(a.paths)]
  for (const path of paths) {
    if (!safeRepoPath(path) || !changes.some((line) => line.slice(3) === path && /^( M|\?\?) /.test(line)))
      invalid('请仅指定 git status 中未暂存的新增或修改文件。')
    await readRepoText(source.root, path)
  }
  // Intent-to-add in a disposable index includes new files in the preview
  // without staging their contents or modifying either checkout's index.
  const index = join(c.ctx.dir, 'index-' + randomUUID())
  try {
    await repoGit(source.root, ['read-tree', target.revision], index)
    await repoGit(source.root, ['add', '--intent-to-add', '--', ...paths], index)
    const patch = await repoGit(source.root, [...diff, target.revision, '--', ...paths], index)
    if (!patch || /^Binary files /m.test(patch)) invalid('无法展示完整的文本差异。')
    if (patch.length > 20000) invalid('差异超过确认卡容量，请缩小提交范围。')
    return { target, source, paths, patch }
  } finally {
    await unlink(index).catch(() => {})
  }
}

export const commitChanges: OpTool = {
  name: 'commit_changes',
  description:
    '提议将指定的新增或已修改文本文件提交到绑定仓库当前分支。指定 runId 时从已验收任务的独立工作树整合，要求目标干净且与任务基线一致。先查 git status，列出明确的 paths。不会推送或部署。',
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
      payload: { a, baseline: version(change) },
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
      const staged = await repoGit(source.root, [...diff, '--cached', target.revision, '--'], index)
      if (staged !== patch) invalid('暂存差异已变化，未提交，请核对暂存区。')
      unchanged(await repoTarget(c, { repoId: a.repoId }), version(target))
      if (index) {
        const tree = (await repoGit(source.root, ['write-tree'], index)).trim()
        const commit = (
          await repoGit(
            source.root,
            [...author, 'commit-tree', tree, '-p', target.revision, '-m', a.message],
            index,
          )
        ).trim()
        await repoGit(target.root, [
          'merge',
          '--ff-only',
          '--no-autostash',
          '--no-overwrite-ignore',
          '--no-verify-signatures',
          commit,
        ])
      } else {
        await repoGit(target.root, [...author, 'commit', '--only', '-m', a.message, '--', ...paths])
      }
      const { branch, revision } = await repoTarget(c, { repoId: a.repoId })
      if (
        branch !== target.branch ||
        (await repoGit(target.root, [...diff, target.revision, revision, '--'])) !== patch
      )
        invalid('提交后状态有变化，请重新核对当前分支与提交。')
      return {
        repoId: a.repoId,
        runId: a.runId,
        branch,
        revision,
        message: '已提交至 ' + branch + ' · ' + revision.slice(0, 12) + '，未推送或部署。',
      }
    } finally {
      if (index) await unlink(index).catch(() => {})
    }
  }),
}
