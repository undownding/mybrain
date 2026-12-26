import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Repo, Run, Space } from './contracts.ts'
import { worktree } from './agent-git.ts'
import { readRepoText, repoChanges, repoGit, repoTarget, safeRepoPath } from './repo-target.ts'
import { checkRepoPatch } from './repo-safety.ts'
import { invalid } from './ext-policy.ts'
import { localBase, oid, type Attempt } from './repair-policy.ts'
import { version } from './ops-guard.ts'

const diffArgs = [
  'diff',
  '--full-index',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]
const author = [
  '-c',
  'user.name=MyBrain',
  '-c',
  'user.email=mybrain@localhost',
  '-c',
  'commit.gpgSign=false',
]
export function repairRun(a: Attempt): Run {
  return {
    id: a.id,
    issueId: a.issueId ?? '',
    projectId: a.projectId,
    repoId: a.repoId,
    title: '自主修复 · ' + a.title,
    status: 'running',
    worktree: a.worktree,
    threadId: a.threadId,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    goal: a.goal,
    acceptance: '',
    summary: '',
    diff: '',
  }
}
export async function createRepairTree(ctx: Space, repo: Repo, a: Attempt) {
  const baseSha = await localBase(repo, a.baseRef)
  if (a.mergeSha) {
    const common = (await repoGit(repo.path, ['merge-base', baseSha, a.mergeSha])).trim()
    if (common !== a.mergeSha) invalid('本地基准分支尚未包含关联 PR 的合并提交。')
  }
  const tree = await worktree(ctx, repo, repairRun(a), baseSha, a.branch)
  return { tree, baseSha }
}
export async function verifyRepairTree(ctx: Space, repo: Repo, a: Attempt) {
  if (!a.worktree || !oid.test(a.baseSha) || a.branch !== 'bailong/fix-' + a.id.slice(0, 12))
    invalid('临时工作树未登记。')
  const tree = await worktree(ctx, repo, repairRun(a))
  const current = (await repoGit(tree, ['symbolic-ref', 'HEAD'])).trim()
  const head = (await repoGit(tree, ['rev-parse', 'HEAD'])).trim()
  if (current !== 'refs/heads/' + a.branch || head !== (a.tip || a.baseSha))
    invalid('临时分支或提交已被更改，已保留现场。', 409)
  return tree
}

async function indexOp<T>(ctx: Space, root: string, from: string, fn: (index: string) => Promise<T>) {
  const index = join(ctx.dir, 'repair-index-' + randomUUID())
  try {
    await repoGit(root, ['read-tree', from], index)
    return await fn(index)
  } finally {
    await unlink(index).catch(() => {})
  }
}

// Tests always run on a checkout of the exact Git tree that will be committed.
// No copy of the developer's dirty checkout, .git, global config or env.
export async function exportRepairTree(ctx: Space, root: string, treeId: string, destination: string) {
  if (!oid.test(treeId)) invalid('测试版本无效。')
  await mkdir(destination, { recursive: true, mode: 0o700 })
  await indexOp(ctx, root, treeId, async (index) => {
    await repoGit(root, ['checkout-index', '--all', '--prefix=' + destination + '/'], index)
  })
}
export async function treeOid(root: string, ref: string) {
  const id = (await repoGit(root, ['rev-parse', '--verify', ref + '^{tree}'])).trim()
  if (!oid.test(id)) invalid('Git 文件版本无效。')
  return id
}
async function between(root: string, from: string, to: string) {
  const patch = await repoGit(root, [...diffArgs, from, to, '--'])
  if (
    Buffer.byteLength(patch) > 512 * 1024 ||
    /^(?:Binary files |GIT binary patch|old mode |new mode |deleted file mode |new file mode (?!100644))/m.test(
      patch,
    )
  )
    invalid('差异超出普通文本修复范围。')
  checkRepoPatch(patch)
  return patch
}
const testPath = /(?:^|\/)(?:tests?|__tests__|specs?)\/|[.](?:test|spec)[.][cm]?[jt]sx?$|_test\.rs$/i
const safeSource = /\.(?:[cm]?[jt]sx?|rs|css|scss|sass|vue|svelte|html)$/i
const sensitive =
  /(?:^|\/)(?:scripts?|deploy|infra|migrations?|ci|auth|permissions?|credentials?|secrets?|billing|payments?)(?:[./_-]|$)|(?:^|\/)(?:build\.rs|.*\.config\.[a-z]+|.*(?:auth|password|passkey|oauth|credential|sandbox|permissions?|access-control|token|deploy|migration)[-_.a-z0-9]*\.[a-z]+)$|(?:^|\/)node_modules\//i
export type RepairPatch = { tree: string; paths: string[]; patch: string }
export async function capturePatch(
  ctx: Space,
  repo: Repo,
  a: Attempt,
  phase: 'test' | 'fix' | 'inspect',
): Promise<RepairPatch> {
  const root = await verifyRepairTree(ctx, repo, a)
  const changes = await repoChanges(root)
  if (changes.length > 100) invalid('差异文件超过 100 个，已停止自动提交。')
  const paths: string[] = []
  for (const line of changes) {
    const path = line.slice(3)
    if (
      !/^(?: M|\?\?) /.test(line) ||
      !safeRepoPath(path) ||
      !safeSource.test(path) ||
      sensitive.test(path)
    )
      invalid('含非普通源码、权限敏感路径、删除或已暂存内容，已停止。')
    const test = testPath.test(path)
    if (phase === 'test' && (!test || !line.startsWith('?? '))) invalid('复现阶段只允许新增独立回归测试。')
    const text = await readRepoText(root, path)
    if (
      test &&
      /(?:\.(?:skip|only|todo|fails?)\s*\(|#\[\s*ignore|process\.exit\(|\b(?:xdescribe|xit|xtest)\s*\()/.test(
        text,
      )
    )
      invalid('复现用例包含跳过测试或强制退出。')
    paths.push(path)
  }
  return indexOp(ctx, root, 'HEAD', async (index) => {
    if (paths.length) await repoGit(root, ['add', '--', ...paths], index)
    const tree = (await repoGit(root, ['write-tree'], index)).trim()
    if (!oid.test(tree)) invalid('未能冻结候选文件。')
    if (phase === 'fix') {
      if (!a.testTree) invalid('未验证复现条件。')
      // Compare the full candidate to the frozen reproducer, including on
      // continuation after a successful local commit.
      const changed = (
        await repoGit(root, ['diff', '--name-only', '--no-renames', '-z', a.testTree, tree, '--'])
      )
        .split('\0')
        .filter(Boolean)
      if (changed.some((p) => testPath.test(p))) invalid('固定的测试用例已变化，无法验证本次修复。')
      if (!changed.length || !paths.some((p) => !testPath.test(p))) invalid('没有可验证的源码修改。')
      const delta = await between(root, a.testTree, tree)
      if (
        /^\+[^+].*(?:#\[\s*ignore|#\[\s*cfg\s*\(\s*not\s*\(\s*test|\.skip\s*\(|\.only\s*\(|process\.exit\s*\(|(?:process\.env|import\.meta\.env)\.(?:NODE_ENV|VITEST)|cfg!\(test\))/m.test(
          delta,
        ) ||
        /^-[^-].*(?:#\[\s*test|assert(?:_eq|_ne)?!\(|expect\(|assert\.)/m.test(delta)
      )
        invalid('修改可能跳过验证或削弱断言，请人工审核。')
    }
    const patch = await between(root, a.baseSha, tree)
    return { tree, paths, patch }
  })
}

export async function commitRepair(
  ctx: Space,
  repo: Repo,
  a: Attempt,
  checked: RepairPatch,
  guard: () => void,
) {
  const root = await verifyRepairTree(ctx, repo, a)
  if (
    !checked.patch ||
    !checked.paths.length ||
    version(await capturePatch(ctx, repo, a, 'fix')) !== version(checked)
  )
    invalid('测试后工作树已变化，拒绝提交。', 409)
  const parent = a.tip || a.baseSha
  const commit = (
    await repoGit(root, [
      ...author,
      'commit-tree',
      checked.tree,
      '-p',
      parent,
      '-m',
      '白龙修复 · ' + a.title,
    ])
  ).trim()
  if (!oid.test(commit)) invalid('未能核对本地提交。')
  guard()
  await repoGit(root, ['add', '--', ...checked.paths])
  if ((await repoGit(root, ['write-tree'])).trim() !== checked.tree)
    invalid('暂存内容发生变化，未更新分支。', 409)
  await verifyRepairTree(ctx, repo, a)
  guard()
  await repoGit(root, [
    'update-ref',
    '--no-deref',
    '-m',
    'MyBrain repair',
    'refs/heads/' + a.branch,
    commit,
    parent,
  ])
  return commit
}

export async function verifyDelivery(ctx: Space, repo: Repo, a: Attempt) {
  const root = await verifyRepairTree(ctx, repo, a)
  if (
    !a.tip ||
    !a.diff ||
    (await repoChanges(root)).length ||
    (await between(root, a.baseSha, a.tip)) !== a.diff ||
    (await treeOid(root, a.tip)) !== a.treeState
  )
    invalid('临时分支、测试版本或交付差异已变化，请重新核对。', 409)
  return root
}
export async function integrationTarget(ctx: Space, repo: Repo, a: Attempt) {
  await verifyDelivery(ctx, repo, a)
  const target = await repoTarget({ ctx, scope: a.projectId }, { repoId: a.repoId })
  const gitDir = (await repoGit(target.root, ['rev-parse', '--absolute-git-dir'])).trimEnd()
  if (
    target.branch !== a.baseRef ||
    target.revision !== a.baseSha ||
    (await repoChanges(target.root)).length ||
    ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(
      (n) => existsSync(join(gitDir, n)),
    )
  )
    invalid('目标分支、基线或工作区已变化，已保留临时分支。请在本机核对后整合。', 409)
  return { root: target.root, branch: target.branch, base: target.revision, tip: a.tip, diff: a.diff }
}

export async function removeRepairTree(ctx: Space, repo: Repo, a: Attempt, guard: () => void) {
  if (!a.worktree) return
  const root = await verifyRepairTree(ctx, repo, a)
  const patch = await capturePatch(ctx, repo, a, 'inspect')
  if (
    !a.treeState ||
    patch.tree !== a.treeState ||
    patch.patch !== a.diff ||
    (await repoGit(root, ['ls-files', '--others', '-i', '--exclude-standard', '-z']))
  )
    invalid('工作树存在未经记录的修改或忽略文件，已保留分支和工作树。', 409)
  const dirty = patch.paths.length > 0
  if (dirty && ['accepted', 'review', 'integrated'].includes(a.status)) invalid('交付后工作树已变化。', 409)
  await verifyRepairTree(ctx, repo, a)
  guard()
  // Only an explicitly discarded, recorded, still-uncommitted candidate
  // requires --force. Clean and delivered trees use Git's own dirty check.
  await repoGit(repo.path, ['worktree', 'remove', ...(dirty ? ['--force'] : []), root])
  // Compare-and-delete only our generated ref, never a branch switched by a user.
  await repoGit(repo.path, ['update-ref', '--no-deref', '-d', 'refs/heads/' + a.branch, a.tip || a.baseSha])
}
