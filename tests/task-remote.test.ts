import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ghStatus } from '../server/evidence-github.ts'
import { fetchCommits, remoteDefaultBranch, remoteHeads } from '../server/task-remote.ts'

const run = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: Object.assign(
    () => {
      throw Error('unexpected process')
    },
    { [(await import('node:util')).promisify.custom]: run },
  ),
}))
vi.mock('../server/evidence-github.ts', () => ({ ghStatus: vi.fn(async () => 'ready') }))

const repo = { id: 'r', projectId: 'p', slug: 'demo/app', path: '' }
const branch = 'refs/heads/codex/source'
const pr = 'refs/pull/11/head'
const signal = new AbortController().signal
let dir: string
function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mybrain-refs-'))
  repo.path = join(dir, 'repo')
  mkdirSync(repo.path)
  git(repo.path, 'init', '-q', '--template=')
  git(repo.path, 'remote', 'add', 'origin', 'https://user:fixture-password@github.com/Demo/App.git')
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('OPENAI_API_KEY', 'unused')
  vi.stubEnv('GH_CONFIG_DIR', dir)
  vi.stubEnv('GH_TOKEN', undefined)
  vi.stubEnv('GITHUB_TOKEN', undefined)
})
afterEach(() => {
  run.mockReset()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it('resolves the exact PR and branch and imports only objects without updating checkout or refs', async () => {
  const upstream = join(dir, 'upstream')
  mkdirSync(upstream)
  git(upstream, 'init', '-q', '--template=')
  const commit = (ref: string) => {
    git(
      upstream,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      ref,
    )
    git(upstream, 'update-ref', ref, 'HEAD')
    return git(upstream, 'rev-parse', 'HEAD')
  }
  const base = commit(pr)
  const source = commit(branch)
  git(repo.path, 'config', 'url.https://other.invalid/.insteadOf', 'https://github.com/')
  const config = join(repo.path, '.git', 'config')
  const before = readFileSync(config, 'utf8')
  const head = git(repo.path, 'symbolic-ref', 'HEAD')
  writeFileSync(join(repo.path, '.git', 'FETCH_HEAD'), 'unchanged')
  // Exercise actual Git with the transport replaced before spawning any process.
  run.mockImplementation(async (file, args: string[], options) => {
    const env = { ...options.env, GIT_ALLOW_PROTOCOL: 'file' }
    const input = args.map((value) =>
      value === 'https://github.com/Demo/App.git' ? 'file://' + upstream : value,
    )
    const stdout = execFileSync(file, input, { ...options, env, encoding: 'utf8' })
    return { stdout }
  })
  expect(await remoteHeads(repo, [pr, branch])).toEqual({ [pr]: base, [branch]: source })
  expect(await remoteDefaultBranch(repo, signal)).toBe(git(upstream, 'branch', '--show-current'))
  await fetchCommits(repo, [base, source], signal)
  expect(git(repo.path, 'cat-file', '-t', source)).toBe('commit')
  expect(git(repo.path, 'cat-file', '-t', base)).toBe('commit')
  expect(git(repo.path, 'for-each-ref')).toBe('')
  expect(git(repo.path, 'symbolic-ref', 'HEAD')).toBe(head)
  expect(readFileSync(config, 'utf8')).toBe(before)
  expect(readFileSync(join(repo.path, '.git', 'FETCH_HEAD'), 'utf8')).toBe('unchanged')
  for (const [, args, { env, cwd }] of run.mock.calls) {
    expect(existsSync(cwd)).toBe(false)
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GIT_ALLOW_PROTOCOL).toBe('https')
    expect(args.join(' ')).not.toContain('fixture-password')
    if (args.includes('init')) continue
    expect(args).toContain('credential.helper=!gh auth git-credential')
    expect(args).toContain('http.followRedirects=false')
  }
})

it('refuses other origins, revision expressions, wildcard patterns and unverified credentials', async () => {
  for (const ref of [
    '-h',
    'refs/pull/0/head',
    'refs/tags/a',
    branch + '..',
    branch + '/.a',
    branch + ':main',
    branch + '*',
  ])
    await expect(remoteHeads(repo, [ref])).rejects.toThrow('分支或 PR')
  await expect(fetchCommits(repo, ['abcde'], signal)).rejects.toThrow('完整提交')
  await expect(remoteHeads({ ...repo, slug: 'demo/other' }, [pr])).rejects.toThrow('origin')
  await expect(remoteHeads({ ...repo, path: dir }, [pr])).rejects.toThrow('origin')
  vi.mocked(ghStatus).mockResolvedValueOnce('missing')
  await expect(remoteHeads(repo, [branch])).rejects.toThrow('GitHub CLI')
  expect(run).not.toHaveBeenCalled()
})

it('fails closed on a missing or ambiguous result, a linked object store or private diagnostics', async () => {
  const id = 'a'.repeat(40)
  for (const ref of ['refs/tags/test', 'refs/heads/../main', 'refs/heads/test:main']) {
    run.mockResolvedValue({ stdout: 'ref: ' + ref + '\tHEAD\n' + id + '\tHEAD\n' })
    await expect(remoteDefaultBranch(repo, signal)).rejects.toThrow('默认分支')
  }
  for (const stdout of [
    id + '\trefs/heads/' + branch,
    'bad\t' + branch,
    (id + '\t' + branch + '\n').repeat(2),
  ]) {
    run.mockResolvedValue({ stdout })
    await expect(remoteHeads(repo, [branch])).rejects.toThrow('GitHub')
  }
  run.mockRejectedValue(new Error('sensitive'))
  await expect(remoteHeads(repo, [branch])).rejects.toThrow(/^无法读取 GitHub[^\n]*。$/)
  run.mockReset().mockResolvedValue({ stdout: '' })
  symlinkSync(dir, join(repo.path, '.git', 'objects', 'alias'))
  await expect(fetchCommits(repo, [id], signal)).rejects.toThrow('无法读取 GitHub')
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0][1]).toContain('init')
})
