import { execFile } from 'node:child_process'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo } from './contracts.ts'
import { discoverGit } from './discovery-git.ts'
import { ghStatus } from './evidence-github.ts'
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
    // Keep Git away from the user's .netrc, configuration and Git overrides.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin',
      HOME: cwd,
      GH_CONFIG_DIR:
        process.env.GH_CONFIG_DIR ||
        join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || cwd, '.config'), 'gh'),
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'https',
    }
    for (const key of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'HTTPS_PROXY',
      'https_proxy',
      'NO_PROXY',
      'no_proxy',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
    ])
      if (process.env[key]) env[key] = process.env[key]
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
      const objects = join(source.path, '.git', 'objects')
      if ((await realpath(objects)) !== objects) throw Error()
      for (const dir of [objects, join(objects, 'pack'), join(objects, 'info')]) {
        const entries = await readdir(dir, { withFileTypes: true })
        if (entries.some((e) => e.isSymbolicLink() || e.name === 'alternates')) throw Error()
      }
      env.GIT_OBJECT_DIRECTORY = objects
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

export async function remoteHeads(repo: Repo, refs: string[]): Promise<Record<string, string>> {
  if (!refs.length || refs.length > 2 || !refs.every(validRef)) invalid('请指定有效的 GitHub 分支或 PR。')
  const output = await remote(repo, 'ls-remote', refs)
  const heads: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const [id, ref] = line.split('\t')
    if (!refs.includes(ref)) continue
    if (!sha.test(id) || heads[ref]) invalid('GitHub 分支查询结果异常。', 409)
    heads[ref] = id
  }
  for (const ref of refs) if (!heads[ref]) invalid('GitHub 未找到指定引用 ' + ref + '。', 409)
  return heads
}

export async function fetchCommits(repo: Repo, shas: string[], signal: AbortSignal): Promise<void> {
  if (!shas.length || shas.length > 2 || !shas.every((id) => sha.test(id)))
    invalid('请使用已核对的完整提交编号。')
  signal.throwIfAborted()
  await remote(repo, 'fetch', shas, signal)
}
