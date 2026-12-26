import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo, Run, Space } from './contracts.ts'

const runGit = promisify(execFile)
const limit = 512 * 1024
export const truncatedDiffSuffix = '\n…差异超过 512 KiB，请在工作树本地查看完整内容。'
export async function git(path: string, args: string[], index?: string) {
  try {
    const result = await runGit(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'submodule.recurse=false',
        '-C',
        path,
        ...args,
      ],
      {
        env: {
          PATH: '/usr/bin:/bin',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_PAGER: 'cat',
          GIT_ALLOW_PROTOCOL: '',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          ...(index && { GIT_INDEX_FILE: index }),
        },
        maxBuffer: limit,
        timeout: 60_000,
        encoding: 'utf8',
      },
    )
    return result.stdout
  } catch (err) {
    if (args[0] === 'diff' && (err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      return (err as { stdout: string }).stdout + truncatedDiffSuffix
    throw new Error('Git ' + args[0] + ' 失败，请检查本地仓库路径、HEAD 和工作树状态')
  }
}
function directory(ctx: Space, repo: Repo, run: Run) {
  if (repo.projectId !== run.projectId || repo.id !== run.repoId || !/^[A-Za-z0-9_-]+$/.test(run.id))
    throw new Error('仓库或任务标识不匹配')
  return join(ctx.dir, 'trees', run.id)
}
export async function verifyRepo(repo: Repo) {
  if (
    !isAbsolute(repo.path) ||
    (await git(repo.path, ['rev-parse', '--show-toplevel'])).trimEnd() !== (await realpath(repo.path))
  )
    throw new Error('必须指定本地 Git 仓库的根目录')
  const names = await git(repo.path, ['config', '--null', '--name-only', '--list'])
  if (names.split('\0').some((name) => /^filter\..+\.(?:clean|smudge|process)$/i.test(name)))
    throw new Error('仓库配置了外部 Git 过滤器，无法安全地准备任务工作树。')
}
async function verifyTree(repo: Repo, tree: string) {
  if ((await realpath(tree)) !== tree) throw new Error('工作树路径已变化')
  const gitDir = (
    await git(repo.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).trimEnd()
  const marker = (await readFile(join(tree, '.git'), 'utf8')).trimEnd()
  const admin = marker.slice('gitdir: '.length)
  if (
    !marker.startsWith('gitdir: ') ||
    dirname(admin) !== join(gitDir, 'worktrees') ||
    (await realpath(admin)) !== admin ||
    (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd() !== join(tree, '.git')
  )
    throw new Error('工作树与仓库登记信息不匹配')
}

export async function worktree(ctx: Space, repo: Repo, run: Run, revision = 'HEAD', repairBranch?: string) {
  const tree = directory(ctx, repo, run)
  await verifyRepo(repo)
  if (run.worktree || run.threadId) {
    if (tree !== run.worktree) throw new Error('任务工作树路径不匹配')
  } else {
    await mkdir(dirname(tree), { recursive: true, mode: 0o700 })
    if ((await realpath(dirname(tree))) !== dirname(tree)) throw new Error('工作目录不能是符号链接')
    if (repairBranch && !/^bailong\/fix-[0-9a-f-]{12}$/.test(repairBranch)) throw Error('临时分支名无效。')
    await git(repo.path, [
      'worktree',
      'add',
      ...(repairBranch ? ['-b', repairBranch] : ['--detach']),
      tree,
      revision,
    ])
  }
  await verifyTree(repo, tree)
  return tree
}

// Only operate on the task checkout. Its detached HEAD is our base. A temporary
// index includes new files in the preview without staging user changes.
export async function diffTree(ctx: Space, repo: Repo, run: Run) {
  const tree = directory(ctx, repo, run)
  await verifyTree(repo, tree)
  const index = join(ctx.dir, 'index-' + randomUUID())
  try {
    await git(tree, ['read-tree', 'HEAD'], index)
    await git(tree, ['add', '--intent-to-add', '--all', '--', '.'], index)
    return await git(
      tree,
      ['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--', '.'],
      index,
    )
  } finally {
    await unlink(index).catch(() => {})
  }
}

export async function discard(ctx: Space, repo: Repo, run: Run) {
  if (!run.worktree) return
  const tree = directory(ctx, repo, run)
  if (run.worktree !== tree) throw new Error('拒绝删除未登记的路径')
  await verifyRepo(repo)
  await verifyTree(repo, tree)
  await git(repo.path, ['worktree', 'remove', '--force', tree])
}
