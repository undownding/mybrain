import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { discoverGit } from './discovery-git.ts'

type Commit = { sha: string; at: number; title: string }
type Branch = {
  branch: string
  dirty: number
  recentDirty: number
  dirtyKnown: boolean
  ahead: number | null
  upstream: string | null
  head: string
  defaultBranch: boolean
  merged: boolean | null
  commits: Commit[]
}
export type GitActivity = { available: boolean; truncated: boolean; branches: Branch[] }

const run = promisify(execFile)
const maxBranches = 24
const maxCommits = 30
const maxStats = 200
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const environment = {
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
}

function subject(text: string) {
  if (
    /密码|口令|验证码|私钥|密钥|令牌|凭据|凭证|secret|passwd|password|token|credential|authorization|cookie|bearer|api[_-]?key|private key|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\da-z_-]{5,}|[\da-z+_\/.=-]{32,}|\S+@\S+|:\/\/|\w+\s*=\s*\S|\/(?:Users|home|tmp|root)\/|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/i.test(
      text,
    )
  )
    return '（已隐藏标题）'
  return text.trim().slice(0, 120)
}

// The mtime is a hint about current work, not proof of when an edit was made.
// Do not follow links, open changed files or return their names to the caller.
async function modifiedAt(dir: string, line: string) {
  const relative = line.slice(3)
  if (!relative || isAbsolute(relative) || relative.split('/').includes('..')) return
  const path = join(dir, relative)
  try {
    if (dirname(path) !== dir && (await realpath(dirname(path))) !== dirname(path)) return
    return (await lstat(path)).mtimeMs
  } catch {
    // Deletions have no meaningful mtime.
    return
  }
}

// Local observations only. Upstream tracking refs are cached; no network
// access, optional index refresh, commit signature checks or automatic fetch.
export async function gitActivity(path: string, since: number, now: number): Promise<GitActivity> {
  const result: GitActivity = { available: false, truncated: false, branches: [] }
  const deadline = Date.now() + 6000
  async function git(cwd: string, ...args: string[]) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Error('Git scan timed out')
    const { stdout } = await run(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'credential.helper=',
        '-c',
        'log.showSignature=false',
        '-c',
        'status.submoduleSummary=false',
        '--work-tree=' + cwd,
        ...args,
      ],
      {
        cwd,
        env: environment,
        timeout: Math.min(2500, remaining),
        killSignal: 'SIGKILL',
        maxBuffer: 512 * 1024,
        encoding: 'utf8',
      },
    )
    return stdout
  }

  try {
    if (!path || !Number.isFinite(since) || !Number.isFinite(now) || since > now) return result
    const repo = await discoverGit(path)
    if (!repo || !(await lstat(join(path, '.git')).catch(() => null))) return result
    const root = repo.path
    const refs = await git(
      root,
      'for-each-ref',
      '--sort=-committerdate',
      '--count=129',
      '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(upstream)%00%(upstream:track,nobracket)%00%(symref)',
      'refs/heads',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
      'refs/remotes/origin/master',
    )
    const rows = refs
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\0'))
    if (rows.length > 128) result.truncated = true
    const remote = 'refs/remotes/origin/'
    const tracked =
      rows.find(([ref]) => ref === remote + 'HEAD')?.[5] ||
      ['main', 'master'].map((name) => remote + name).find((ref) => rows.some(([name]) => name === ref))
    const primary =
      tracked?.slice(remote.length) ?? (rows.some(([ref]) => ref === 'refs/heads/main') ? 'main' : 'master')
    const heads = rows.filter(([name]) => name.startsWith('refs/heads/'))
    const branches = new Map<string, Branch>()
    const trees = (await git(root, 'worktree', 'list', '--porcelain', '-z'))
      .split('\0\0')
      .filter(Boolean)
      .map((tree) => tree.split('\0'))
      .filter((fields) => !fields.some((v) => /^prunable(?: |$)/.test(v)))
    result.available = true

    function add(branch: string, head: string) {
      const record = heads.find(([ref]) => ref === 'refs/heads/' + branch)
      const upstream = record?.[3]?.replace(/^refs\/(remotes|heads)\//, '') || null
      const tracking = record?.[4] ?? ''
      const ahead =
        upstream && !tracking.includes('gone') ? Number(/ahead (\d+)/.exec(tracking)?.[1] || 0) : null
      const item: Branch = {
        branch,
        head,
        dirty: 0,
        recentDirty: 0,
        dirtyKnown: true,
        upstream,
        ahead,
        defaultBranch: branch === primary,
        merged: null,
        commits: [],
      }
      branches.set(branch === 'HEAD' ? 'HEAD:' + head : branch, item)
      return item
    }

    if (trees.length > maxBranches) result.truncated = true
    let budget = maxStats
    for (const fields of trees.slice(0, maxBranches)) {
      const dir = fields[0].slice('worktree '.length)
      const head = fields.find((v) => v.startsWith('HEAD '))?.slice(5)
      if (!head || !sha.test(head) || !dir || (await discoverGit(dir))?.path !== root) {
        result.truncated = true
        continue
      }
      const branch =
        fields.find((v) => v.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) || 'HEAD'
      const key = branch === 'HEAD' ? 'HEAD:' + head : branch
      const item = branches.get(key) ?? add(branch, head)
      try {
        // Even "status" can invoke a repository-defined clean/process filter.
        // Leave its dirty count unknown rather than running a filter or
        // reporting spurious edits to e.g. files managed by Git LFS.
        const names = await git(dir, 'config', '--null', '--name-only', '--list')
        if (names.split('\0').some((key) => /^filter\..+\.(?:clean|process)$/i.test(key)))
          throw Error('Git filter')
        const status = await git(
          dir,
          'status',
          '--porcelain=v1',
          '-z',
          '--no-renames',
          '--ignore-submodules=all',
          '--untracked-files=all',
        )
        const changed = status.split('\0').filter(Boolean)
        item.dirty += changed.length
        if (changed.length > budget) result.truncated = true
        const times = await Promise.all(changed.slice(0, budget).map((line) => modifiedAt(dir, line)))
        budget -= times.length
        item.recentDirty += times.filter((at) => at !== undefined && at >= since && at <= now).length
      } catch {
        item.dirtyKnown = false
        result.truncated = true
      }
    }
    for (const [ref, head, at] of heads) {
      const branch = ref.slice('refs/heads/'.length)
      if (branches.has(branch) || !sha.test(head) || Number(at) * 1000 < since) continue
      if (branches.size >= maxBranches) {
        result.truncated = true
        break
      }
      add(branch, head)
    }

    result.branches = [...branches.values()]
    if (tracked) {
      const merged = await git(
        root,
        'for-each-ref',
        '--merged=' + tracked,
        '--format=%(refname)',
        'refs/heads',
      ).catch(() => null)
      if (merged === null) result.truncated = true
      else {
        const included = new Set(merged.split('\n'))
        for (const item of result.branches)
          if (item.branch !== 'HEAD') item.merged = included.has('refs/heads/' + item.branch)
      }
    }
    for (const item of result.branches) {
      if (/^0+$/.test(item.head)) continue
      try {
        const log = await git(
          root,
          'log',
          '--first-parent',
          '--no-show-signature',
          '--no-notes',
          '--no-patch',
          '--no-ext-diff',
          '--no-textconv',
          '--no-decorate',
          '--encoding=UTF-8',
          '--max-count=' + (maxCommits + 1),
          ...(since > 0 ? ['--since=' + new Date(since).toISOString()] : []),
          '--format=%H%x00%ct%x00%s',
          item.head,
          '--',
        )
        for (const line of log.split('\n')) {
          const [id, time, title] = line.split('\0')
          const at = Number(time) * 1000
          if (!sha.test(id) || !Number.isFinite(at) || at < since || at > now) continue
          if (item.commits.length >= maxCommits) {
            result.truncated = true
            break
          }
          item.commits.push({ sha: id, at, title: subject(title || '') })
        }
      } catch {
        result.truncated = true
      }
    }
  } catch {
    // Do not return paths, command output or diagnostics to chat.
    result.truncated = true
  }
  return result
}
