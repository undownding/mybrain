import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { discoverGit, githubSlug } from '../server/discovery-git.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mybrain-git-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const origin = '[remote "origin"]\n\turl = "git@github.com:Acme/Widget.git" # local\n'
function createRepo(root: string, config = origin, git = join(root, '.git')) {
  mkdirSync(join(git, 'objects'), { recursive: true })
  mkdirSync(join(git, 'refs'))
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
  if (config) writeFileSync(join(git, 'config'), config)
  return git
}

it('extracts only the GitHub owner and repository, without credentials', () => {
  for (const remote of [
    'git@github.com:Acme/Widget.git',
    'github.com:Acme/Widget.git',
    'ssh://git@github.com:22/Acme/Widget',
    'ssh://git@ssh.github.com:443/Acme/Widget.git',
    'https://example:fake-token@GitHub.com:443/Acme/Widget.git/',
    'https://github.com/Acme/Widget',
  ]) {
    expect(githubSlug(remote)).toBe('Acme/Widget')
  }
  for (const remote of [
    'https://github.com@evil.test/foo/bar',
    'https://github.com.fake/foo/bar',
    'https://github.com/foo/bar?token=fake',
    'https://github.com/foo/bar#secret',
    'https://github.com/foo/../bar',
    'https://github.com/foo/..',
    'https://github.com/foo/%2e%2e',
    'https://github.com/foo/bar\n',
    'ext::git@github.com:foo/bar',
    'git@gitlab.example:foo/bar.git',
    'https://github.com/foo/bar/baz.git',
  ]) {
    expect(githubSlug(remote)).toBe('')
  }
})

it('finds the nearest checkout via symlinks and stops at malformed nested markers', async () => {
  createRepo(dir)
  const inner = join(dir, 'worktrees', 'inner')
  const cwd = join(inner, 'src')
  mkdirSync(cwd, { recursive: true })
  symlinkSync(cwd, join(dir, 'alias'))
  expect(await discoverGit(join(dir, 'alias'))).toEqual({ path: dir, slug: 'Acme/Widget' })
  createRepo(inner, '[remote "origin"]\nurl = https://gitlab.example/team/nested\n')
  expect(await discoverGit(join(dir, 'alias'))).toEqual({ path: inner, slug: '' })
  mkdirSync(join(cwd, '.git'))
  expect(await discoverGit(cwd)).toBeUndefined()
  expect(await discoverGit(join(dir, '.git', 'objects'))).toBeUndefined()
  expect(await discoverGit(join(dir, 'missing'))).toBeUndefined()
  expect(await discoverGit('.')).toBeUndefined()
})

it.each([false, true])('canonicalizes linked worktrees (relative pointers %s)', async (useRelative) => {
  const main = join(dir, 'main checkout')
  const common = createRepo(main)
  const admin = join(common, 'worktrees', 'feature')
  const linked = join(dir, '.codex', 'worktrees', 'feature', 'Widget')
  const marker = join(linked, '.git')
  mkdirSync(join(linked, 'src'), { recursive: true })
  mkdirSync(admin, { recursive: true })
  writeFileSync(marker, 'gitdir: ' + (useRelative ? relative(linked, admin) : admin) + '\n')
  writeFileSync(join(admin, 'HEAD'), 'a'.repeat(40) + '\n')
  writeFileSync(join(admin, 'commondir'), '../..\n')
  writeFileSync(join(admin, 'gitdir'), (useRelative ? relative(admin, marker) : marker) + '\n')
  expect(await discoverGit(join(linked, 'src'))).toEqual({ path: main, slug: 'Acme/Widget' })
  writeFileSync(join(admin, 'gitdir'), join(main, '.git'))
  expect(await discoverGit(linked)).toBeUndefined()
})

it('keeps submodules distinct and rejects a gitdir redirect to a different checkout', async () => {
  const outer = createRepo(dir)
  const sub = join(dir, 'sub')
  const git = join(outer, 'modules', 'sub')
  mkdirSync(sub)
  createRepo(
    sub,
    '[core]\nworktree = ' + relative(git, sub) + '\n[remote.origin]\nurl = github.com:a/b.git',
    git,
  )
  writeFileSync(join(sub, '.git'), 'gitdir: ' + relative(sub, git))
  expect(await discoverGit(sub)).toEqual({ path: sub, slug: 'a/b' })
  writeFileSync(join(sub, '.git'), 'gitdir: ' + outer)
  expect(await discoverGit(sub)).toBeUndefined()
})

it('keeps local-only repositories and skips missing, indirect, or unsafe metadata', async () => {
  expect(await discoverGit(dir)).toBeUndefined()
  const git = createRepo(dir, '')
  const config = join(git, 'config')
  const local = { path: dir, slug: '' }
  expect(await discoverGit(dir)).toEqual(local)
  writeFileSync(join(dir, 'extra'), origin)
  for (const data of [
    '[include]\npath = ../extra\n[remote "upstream"]\nurl = https://github.com/a/b\n',
    '[remote "origin"]\npushurl = git@github.com:a/b\n',
    '[remote "origin"]\nurl = https://github.com/a/b#secret',
    origin + '#'.repeat(128 * 1024),
  ]) {
    writeFileSync(config, data)
    expect(await discoverGit(dir)).toEqual(local)
  }
  writeFileSync(config, '[core]\nbare = true\n')
  expect(await discoverGit(dir)).toBeUndefined()
  const nested = join(dir, 'nested')
  const other = createRepo(nested, '')
  symlinkSync(join(dir, 'extra'), join(other, 'config'))
  expect(await discoverGit(nested)).toEqual({ path: nested, slug: '' })
})
