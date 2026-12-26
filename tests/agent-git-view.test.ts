import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { gitView } from '../server/agent-git-view.ts'

let root: string, repo: string, tree: string, dir: string

function git(cwd: string, args: string[], env = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...env,
    },
  }).trimEnd()
}
const source = (...args: string[]) => git(repo, args)
function commit(values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true })
    writeFileSync(join(repo, name), value)
  }
  source('add', '-f', '.')
  source('commit', '-qm', 'fixture')
  return source('rev-parse', 'HEAD')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mb view-'))
  repo = join(root, 'repo')
  tree = join(root, 'tree')
  dir = mkdtempSync(join(root, 'git-'))
  mkdirSync(repo)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it.each(['sha1', 'sha256'])('isolates %s worktree Git at the two selected commits', async (format) => {
  source('init', '-q', '--object-format=' + format, '-b', 'main')
  source('config', 'user.name', 'Fixture')
  source('config', 'user.email', 'fixture@example.invalid')
  source('remote', 'add', 'origin', 'https://private:credential@example.invalid/project')
  const previous = commit({ 'src/test': 'old' })
  const previousBlob = source('rev-parse', 'HEAD:src/test')
  const denied = [
    '.env',
    'src/.env.local',
    '.agents/a',
    'subdir/.agents/peer',
    '.codex/b',
    '.aws/config',
    'x/.env\t私密\n',
  ]
  const base = {
    ref: 'origin/topic',
    sha: commit({
      ...Object.fromEntries(denied.map((name) => [name, 'private ' + name])),
      'src/test': 'base',
      'project/café\t中\n': 'visible',
    }),
  }
  source('worktree', 'add', '-q', '--detach', tree, base.sha)
  const compare = {
    ref: 'origin/peer',
    sha: commit({
      'src/test': 'peer',
      '.env': 'peer-secret',
      'src/.env.local': 'nested peer secret',
      '.codex/b': 'changed',
      'subdir/.agents/peer': 'private peer instructions',
    }),
  }
  const other = commit({ 'src/test': 'unrelated' })
  source('gc', '--quiet')
  source('replace', compare.sha, other)
  const original = readFileSync(join(tree, '.git'), 'utf8')
  const env = await gitView(tree, dir, base, compare)
  const run = (...args: string[]) => git(tree, args, env)
  const index = readFileSync(join(dir, 'index'))
  expect(run('rev-parse', 'HEAD')).toBe(base.sha)
  expect(run('rev-parse', 'mybrain-compare')).toBe(compare.sha)
  expect(run('rev-list', 'HEAD')).toBe(base.sha)
  expect(run('show', 'mybrain-compare:src/test')).toBe('peer')
  expect(() => run('show', 'mybrain-compare:.env')).toThrow()
  expect(run('show', 'HEAD:project/café\t中\n')).toBe('visible')
  const patch = run('diff', 'HEAD', 'mybrain-compare')
  expect(patch).toContain('+peer')
  expect(patch).not.toMatch(/secret|instructions|changed/)
  expect(run('remote')).toBe('')
  expect(run('config', '--list')).not.toMatch(/credential|example.invalid/)
  expect(run('for-each-ref', '--format=%(refname)')).toBe('refs/heads/mybrain-compare')
  for (const name of denied) {
    rmSync(join(tree, name))
    expect(() => run('cat-file', '-p', 'HEAD:' + name)).toThrow()
  }
  for (const id of [previous, previousBlob, other, source('rev-parse', other + ':src/test')])
    expect(() => run('cat-file', '-p', id)).toThrow()
  expect(run('status', '--porcelain')).toBe('')
  writeFileSync(join(tree, 'src/test'), 'local edit')
  writeFileSync(join(tree, 'untracked'), 'new')
  expect(run('status', '--porcelain')).toBe(' M src/test\n?? untracked')
  expect(run('diff')).toContain('+local edit')
  expect(readFileSync(join(dir, 'index'))).toEqual(index)
  expect(readFileSync(join(tree, '.git'), 'utf8')).toBe(original)
  expect(source('rev-parse', 'HEAD')).toBe(other)
})

it('refreshes the isolated index without resetting edits or exposing a comparison by default', async () => {
  source('init', '-q', '-b', 'main')
  source('config', 'user.name', 'Fixture')
  source('config', 'user.email', 'fixture@example.invalid')
  const sha = commit({ file: 'before' })
  source('worktree', 'add', '-q', '--detach', tree, sha)
  writeFileSync(join(tree, 'file'), 'after')
  const env = await gitView(tree, dir, { ref: 'HEAD', sha })
  expect(git(tree, ['diff', 'HEAD'], env)).toContain('+after')
  expect(git(tree, ['for-each-ref'], env)).toBe('')
  expect(() => git(tree, ['rev-parse', '--verify', 'mybrain-compare'], env)).toThrow()

  // A new protected path has no blob in the view. Inspect names first and
  // restrict the patch to a source path, even if a full patch is unavailable.
  const peer = commit({ '.env.dev': 'private', file: 'peer' })
  const fresh = await gitView(
    tree,
    mkdtempSync(join(root, 'next-')),
    { ref: 'HEAD', sha },
    {
      ref: 'peer',
      sha: peer,
    },
  )
  expect(git(tree, ['diff', '--name-only', 'HEAD', 'mybrain-compare'], fresh)).toContain('file')
  expect(git(tree, ['diff', 'HEAD', 'mybrain-compare', '--', 'file'], fresh)).toContain('+peer')
  expect(() => git(tree, ['show', 'mybrain-compare:.env.dev'], fresh)).toThrow()
  expect(git(tree, ['diff', 'HEAD'], fresh)).toContain('+after')
})

it('rejects invalid revisions and redacts Git diagnostics', async () => {
  for (const sha of ['--all', 'a'.repeat(40), 'abc\n--all'])
    await expect(gitView(repo, dir, { ref: 'private', sha })).rejects.toThrow(
      /^无法准备沙箱只读 Git 快照，[^/]+$/,
    )
})
