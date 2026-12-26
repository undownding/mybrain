import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { hasCredential } from './chat-safety.ts'
import { worktree } from './agent-git.ts'
import { discoverGit } from './discovery-git.ts'
import { invalid } from './ext-policy.ts'
import { item, key } from './ops-guard.ts'
import type { OpContext, OpTool } from './ops-types.ts'

export const targetFields = { repoId: key, runId: key.optional() }
const execute = promisify(execFile)

// Two different cards can be confirmed concurrently, including in different
// conversations pointing at the same physical checkout. Recheck after the
// preceding write completes, before touching any file, index or branch.
const writes = new Map<string, Promise<unknown>>()
export function repoWrite(apply: NonNullable<OpTool['apply']>): NonNullable<OpTool['apply']> {
  return async (c, payload) => {
    const { path } = item(c, 'repos', payload.a.repoId)
    const previous = writes.get(path) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => apply(c, payload))
    writes.set(path, current)
    try {
      return await current
    } finally {
      if (writes.get(path) === current) writes.delete(path)
    }
  }
}

// Only server-defined argv reach host Git. Never inherit a developer shell,
// credential helpers, Git overrides, pager, hooks, or a remote transport.
export async function repoGit(root: string, args: string[], index?: string) {
  try {
    const { stdout } = await execute(
      'git',
      [
        '--no-pager',
        ...(args[0] === 'check-ignore' ? [] : ['--literal-pathspecs']),
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'submodule.recurse=false',
        '-c',
        'status.submoduleSummary=false',
        '-c',
        'log.showSignature=false',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: '/usr/bin:/bin',
          LC_ALL: 'C',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          ...(index && { GIT_INDEX_FILE: index }),
        },
        timeout: 6000,
        killSignal: 'SIGKILL',
        maxBuffer: 2 << 20,
        encoding: 'utf8',
      },
    )
    return stdout
  } catch (error) {
    if (args[0] === 'check-ignore' && (error as { code?: number }).code === 1) return ''
    invalid('本地 Git 操作失败，请核对分支、工作树及文件状态。', 409)
  }
}

export async function repoChanges(root: string) {
  const changes = await repoGit(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ])
  return changes.split('\0').filter(Boolean)
}

export async function repoTarget(c: OpContext, a: { repoId: string; runId?: string }) {
  const repo = item(c, 'repos', a.repoId)
  if (
    !isAbsolute(repo.path) ||
    (await discoverGit(repo.path))?.path !== repo.path ||
    repo.path === c.ctx.dir ||
    repo.path.startsWith(c.ctx.dir + '/')
  )
    invalid('需要绑定有效的本地 Git 仓库根目录。')
  // The usual .mybrain directory is hidden by the path policy. A custom
  // MYBRAIN_HOME under a visible source directory must stay private too.
  if (safeRepoPath(relative(repo.path, c.ctx.dir)))
    invalid('仓库内包含可见的工作台数据目录，请先将数据目录与源码分开。')
  let root = repo.path
  if (a.runId) {
    const run = item(c, 'runs', a.runId)
    if (
      run.repoId !== repo.id ||
      run.projectId !== repo.projectId ||
      !run.worktree ||
      run.status === 'discarded'
    )
      invalid('任务未登记可用的本仓库工作树。')
    // Never create a new worktree on a read.
    root = await worktree(c.ctx, repo, run)
  }
  if ((await repoGit(root, ['rev-parse', '--show-toplevel'])).trimEnd() !== root)
    invalid('工作树根目录已变化。')
  const names = await repoGit(root, ['config', '--null', '--name-only', '--list'])
  if (names.split('\0').some((name) => /^filter\..+\.(?:clean|smudge|process)$/i.test(name)))
    invalid('仓库配置了外部 Git 过滤器，无法安全地检查或修改工作树。')
  const revision = (await repoGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const branch = (await repoGit(root, ['branch', '--show-current'])).trim()
  return { repo, root, branch, revision }
}

export function safeRepoPath(path: string) {
  return (
    path.isWellFormed() &&
    path.length <= 1024 &&
    !/[:\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path
      .split('/')
      .every(
        (part) =>
          !!part &&
          !part.startsWith('.') &&
          !/^(?:(?:auth|tokens?|oauth|client[_-]?secret)\.json|known_hosts|authorized_keys)$/i.test(part) &&
          part === part.trim() &&
          !/^(?:node_modules|credentials?|secrets?|id_(?:rsa|ed25519|dsa|ecdsa)|service[-_]?account)(?:$|[._-])/i.test(
            part,
          ) &&
          !/\.(?:env(?:\..*)?|pem|key|p12|pfx|crt|keystore|sqlite\d*|db|log|mbkp|bak|local|jsonl)(?:$|-)/i.test(
            part,
          ),
      )
  )
}

export async function visibleFiles(root: string) {
  const names = await repoGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  return names.split('\0').filter(safeRepoPath)
}

export async function isIgnored(root: string, path: string) {
  return !!(await repoGit(root, ['check-ignore', '--', path]))
}

export const maxBytes = 512 * 1024

export function checkText(value: string) {
  if (!value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    invalid('只支持 UTF-8 文本文件。')
  if (hasCredential(value)) invalid('文件可能包含凭据，已阻止访问。')
}

export function repoDirectory(root: string, name: string) {
  if (name !== '.' && !safeRepoPath(name)) invalid('请使用仓库内非隐藏、非敏感的相对路径。')
  const dir = join(root, name)
  if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) invalid('需要仓库内的真实目录。')
  for (let at = dir; at !== root; at = dirname(at)) {
    if (lstatSync(join(at, '.git'), { throwIfNoEntry: false })) invalid('请单独绑定嵌套的仓库。')
  }
  return dir
}

export async function readRepoText(root: string, path: string) {
  if (!safeRepoPath(path)) invalid('仅允许仓库内的普通源码路径。')
  repoDirectory(root, dirname(path))
  const file = join(root, path)
  if ((await realpath(file)) !== file) invalid('不能读取符号链接。')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1 || (await realpath('/proc/self/fd/' + handle.fd)) !== file)
      invalid('只能读取仓库内的普通文件。')
    if (st.size > maxBytes) invalid('文件过大，请缩小查询范围。')
    const data = Buffer.alloc(st.size)
    if ((await handle.read(data)).bytesRead !== data.length) invalid('文件已变化，请重试。')
    if (!isUtf8(data)) invalid('只支持 UTF-8 文本文件。')
    const text = data.toString('utf8')
    checkText(text)
    return text
  } finally {
    await handle.close()
  }
}
