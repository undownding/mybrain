import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Run } from './contracts.ts'
import { all } from './db.ts'
import { version } from './ops-guard.ts'
import type { ReadScope } from './ops-types.ts'
import { RepoCheckError } from './repo-safety.ts'
import { readRepoText, repoGit, type repoTarget, safeRepoPath } from './repo-target.ts'

type Target = Awaited<ReturnType<typeof repoTarget>>

// The detached checkout stays on its original base after each integration.
// Only earlier, confirmed batches of this very task may bridge the gap.
export async function verifyCommitBase(
  c: ReadScope,
  run: Run,
  target: Target,
  source: Target,
  paths: string[],
) {
  const receipts = all<{ result: string }>(
    c.ctx,
    `SELECT result FROM chat_operations
     WHERE scope IN ('today', ?) AND createdAt >= ? AND replyId IS NOT NULL
       AND tool='commit_changes' AND state='applied'
       AND CASE WHEN json_valid(result) THEN json_extract(result,'$.runId') END = ?`,
    run.projectId,
    run.createdAt,
    run.id,
  )
  const approved = new Set<string>()
  for (const row of receipts) {
    const { repoId, branch, revision, binding } = JSON.parse(row.result)
    if (
      repoId === target.repo.id &&
      branch === target.branch &&
      binding === version({ ...target, revision })
    )
      approved.add(revision)
  }

  const previous = new Set<string>()
  let head = target.revision
  while (head !== source.revision) {
    if (!approved.delete(head))
      throw new RepoCheckError(
        '目标分支已变化，找不到同一任务连续整合的完整回执。请核对提交历史和任务基线。',
      )
    // Read the actual commit header, independent of local history grafts.
    const raw = await repoGit(target.root, ['cat-file', 'commit', head])
    const parents = raw
      .split('\n\n', 1)[0]
      .split('\n')
      .filter((line) => line.startsWith('parent '))
    if (parents.length !== 1 || !/^parent (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parents[0]))
      throw new RepoCheckError('目标分支存在合并或父提交不明确，无法继续分批整合。')
    const parent = parents[0].slice(7)
    const names = await repoGit(target.root, [
      'diff',
      '--name-status',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      parent,
      head,
      '--',
    ])
    const files = names.split('\0')
    if (!names || files.pop() !== '' || files.length % 2) throw new RepoCheckError('无法核对已整合的文件。')
    for (let i = 0; i < files.length; i += 2) {
      const path = files[i + 1]
      if (!['A', 'M'].includes(files[i]) || !safeRepoPath(path) || previous.has(path))
        throw new RepoCheckError('已整合的提交含重复或不支持的文件变更，请核对提交历史。')
      previous.add(path)
    }
    head = parent
  }
  const repeated = paths.flatMap((path, i) => (previous.has(path) ? [i + 1] : []))
  if (repeated.length)
    throw new RepoCheckError(`所选文件列表中第 ${repeated.join('、')} 项已整合，请仅选择剩余文件。`)

  // A fresh index includes files that were untracked on the original base.
  // Compare the task's working files against the committed blobs and modes
  // without staging contents or altering either checkout.
  for (const path of previous) await readRepoText(source.root, path)
  const index = join(c.ctx.dir, 'index-' + randomUUID())
  try {
    await repoGit(source.root, ['read-tree', target.revision], index)
    const changed = await repoGit(
      source.root,
      [
        'diff',
        '--name-only',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=none',
        target.revision,
        '--',
        ...previous,
      ],
      index,
    )
    if (changed) throw new RepoCheckError('已整合的文件与验收内容不一致，请重新核对任务和目标提交。')
  } finally {
    await unlink(index).catch(() => {})
  }
  return previous
}
