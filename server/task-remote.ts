import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo } from './contracts.ts'
import { discoverGit } from './discovery-git.ts'
import { ghStatus } from './evidence-github.ts'
import { githubEnvironment, githubObjects } from './github-git.ts'
import { invalid } from './ext-policy.ts'

const execute = promisify(execFile)
const sha = /^[0-9a-f]{40}$/
function validRef(ref: string) {
  if (/^refs\/pull\/[1-9]\d{0,8}\/head$/.test(ref)) return true
  return (
    /^refs\/heads\/[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,199}$/u.test(ref) &&
    !ref.includes('..') &&
    !ref.endsWith('.') &&
    ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}

// Never run authenticated Git in a source checkout. The temporary repository
// owns all refs, configuration and fetch metadata. Only objects are shared.
async function remote(repo: Repo, command: 'ls-remote' | 'fetch', refs: string[], signal?: AbortSignal) {
  const source = await discoverGit(repo.path)
  if (!source?.slug || source.path !== repo.path || source.slug.toLowerCase() !== repo.slug.toLowerCase())
    invalid('请核对本地仓库的 origin 和绑定的 GitHub 仓库。', 409)
  if ((await ghStatus()) !== 'ready') invalid('读取远端分支需要服务账号登录 GitHub CLI。')
  const url = 'https://github.com/' + source.slug + '.git'
  const cwd = await mkdtemp(join(tmpdir(), 'mybrain-remote-'))
  try {
    const env = githubEnvironment(cwd)
    const options = {
      cwd,
      env,
      signal,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      killSignal: 'SIGKILL' as const,
    }
    await execute('git', ['init', '--quiet', '--bare', '--template='], options)
    const fetch = command === 'fetch'
    if (fetch) {
      env.GIT_OBJECT_DIRECTORY = await githubObjects(source.path)
    }
    const flags = fetch
      ? [
          '--quiet',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-auto-maintenance',
          '--no-write-fetch-head',
          '--no-write-commit-graph',
        ]
      : refs[0] === 'HEAD'
        ? ['--symref']
        : ['--refs']
    const { stdout } = await execute(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'credential.helper=!gh auth git-credential',
        '-c',
        'http.followRedirects=false',
        '-c',
        'fetch.unpackLimit=1',
        command,
        ...flags,
        url,
        ...refs,
      ],
      { ...options, timeout: fetch ? 90_000 : 15_000 },
    )
    return stdout
  } catch {
    signal?.throwIfAborted()
    invalid('无法读取 GitHub 指定的分支或提交，请核对分支、PR 编号、仓库权限及连接。', 409)
  } finally {
    await rm(cwd, { force: true, recursive: true })
  }
}

// A checkout created via git init may not have an origin/HEAD. Read the
// actual GitHub default rather than guessing from the local branch name.
export async function remoteDefaultBranch(repo: Repo, signal: AbortSignal) {
  const output = await remote(repo, 'ls-remote', ['HEAD'], signal)
  const match = /^ref: (refs\/heads\/[^\t\n]+)\tHEAD\n[0-9a-f]{40}\tHEAD\n?$/.exec(output)
  if (!match || !validRef(match[1])) invalid('无法核对 GitHub 默认分支，请指定 origin/目标分支。', 409)
  return match[1].slice('refs/heads/'.length)
}

// Only a successful ls-remote can establish that a branch doesn't exist.
export async function queryRemoteHeads(repo: Repo, refs: string[], signal?: AbortSignal) {
  if (!refs.length || refs.length > 2 || !refs.every(validRef)) invalid('请指定有效的 GitHub 分支或 PR。')
  const output = await remote(repo, 'ls-remote', refs, signal)
  const heads: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const [id, ref] = line.split('\t')
    if (!refs.includes(ref)) continue
    if (!sha.test(id) || heads[ref]) invalid('GitHub 分支查询结果异常。', 409)
    heads[ref] = id
  }
  return heads
}

export async function remoteHeads(repo: Repo, refs: string[]): Promise<Record<string, string>> {
  const heads = await queryRemoteHeads(repo, refs)
  for (const ref of refs) if (!heads[ref]) invalid('GitHub 未找到指定引用 ' + ref + '。', 409)
  return heads
}

export async function fetchCommits(repo: Repo, shas: string[], signal: AbortSignal): Promise<void> {
  if (!shas.length || shas.length > 2 || !shas.every((id) => sha.test(id)))
    invalid('请使用已核对的完整提交编号。')
  signal.throwIfAborted()
  await remote(repo, 'fetch', shas, signal)
}
