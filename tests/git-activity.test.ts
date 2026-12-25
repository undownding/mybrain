import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it } from 'vitest'
import { gitActivity } from '../server/git-activity.ts'

let root: string, repo: string
const now = Date.parse('2026-06-18T13:00:00.000Z')
const since = now - 86400000
function git(...args: string[]) {
  const time = new Date(now - 60000).toISOString()
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '',
      GIT_AUTHOR_DATE: time,
      GIT_COMMITTER_DATE: time,
    },
  }).trim()
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'git-activity-'))
  repo = join(root, 'project')
  mkdirSync(repo)
  git('init', '--quiet', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.test')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function seed() {
  writeFileSync(join(repo, 'item.txt'), 'original')
  git('add', 'item.txt')
  git('commit', '-qm', 'baseline')
}

it('counts untracked and staged paths in an unborn checkout without reading their contents into chat', async () => {
  writeFileSync(join(repo, 'staged.txt'), 'private content')
  git('add', 'staged.txt')
  writeFileSync(join(repo, 'untracked\nname'), 'private content')
  const result = await gitActivity(repo, since, now)
  expect(result).toMatchObject({
    available: true,
    truncated: false,
    branches: [
      {
        branch: 'main',
        dirty: 2,
        dirtyKnown: true,
        ahead: null,
        upstream: null,
        commits: [],
      },
    ],
  })
  expect(JSON.stringify(result)).not.toMatch(/private|untracked|staged/)
})

it('reads checked-out, linked and recent local branches with cached merge and ahead evidence without writing the index', async () => {
  seed()
  git('remote', 'add', 'origin', repo)
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  git('branch', '-u', 'origin/main', 'main')
  git('branch', 'archived')
  git('commit', '-q', '--allow-empty', '-m', '修正输入校验')
  const linked = join(root, 'linked worktree')
  git('worktree', 'add', '-q', '-b', 'feat/linked', linked)
  git('-C', linked, 'commit', '-q', '--allow-empty', '-m', 'fix web layout')
  writeFileSync(join(linked, 'added.md'), 'private content')
  writeFileSync(join(repo, 'item.txt'), 'updated')
  const index = join(repo, '.git', 'index')
  const original = readFileSync(index)
  const result = await gitActivity(linked, since, now)
  expect(result).toMatchObject({ available: true, truncated: false })
  expect(result.branches).toHaveLength(3)
  const main = result.branches.find((b) => b.branch === 'main')!
  expect(main).toMatchObject({
    dirty: 1,
    ahead: 1,
    upstream: 'origin/main',
    merged: false,
    defaultBranch: true,
  })
  expect(main.commits[0]).toEqual({ sha: git('rev-parse', 'HEAD'), at: now - 60000, title: '修正输入校验' })
  expect(result.branches.find((b) => b.branch === 'archived')).toMatchObject({
    dirty: 0,
    ahead: null,
    merged: true,
  })
  const other = result.branches.find((b) => b.branch === 'feat/linked')!
  expect(other).toMatchObject({ dirty: 1, upstream: null, defaultBranch: false })
  expect(other.commits[0].title).toEqual('fix web layout')
  expect(readFileSync(index)).toEqual(original)
  const outside = await gitActivity(repo, now, now + 60000)
  expect(outside.branches.map((b) => b.branch).sort()).toEqual(['feat/linked', 'main'])
  expect(outside.branches.every((b) => b.commits.length === 0)).toBe(true)
})

it('reports detached changes, clips titles and omits subjects with credentials', async () => {
  seed()
  git('checkout', '--quiet', '--detach')
  git('commit', '-q', '--allow-empty', '-m', 'x '.repeat(200))
  git('commit', '-q', '--allow-empty', '-m', 'password=privatevalue')
  writeFileSync(join(repo, 'private-file'), 'privatevalue')
  const scan = await gitActivity(repo, 0, now)
  const item = scan.branches.find((b) => b.branch === 'HEAD')!
  expect(item).toMatchObject({ dirty: 1, merged: null, upstream: null })
  expect(item.commits[0].title).toBe('（已隐藏标题）')
  expect(item.commits[1].title).toHaveLength(120)
  expect(JSON.stringify(scan)).not.toContain('private')
})

it('disables fsmonitor and refuses to run repository clean filters', async () => {
  seed()
  const marker = join(root, 'marker')
  const script = join(root, 'write.sh')
  writeFileSync(script, '#!/bin/sh\ntouch "' + marker + '"\ncat\n', { mode: 0o700 })
  git('config', 'core.fsmonitor', script)
  const scan = await gitActivity(repo, since, now)
  expect(scan.branches[0].dirtyKnown).toBe(true)
  git('config', 'filter.untrusted.clean', script)
  writeFileSync(join(repo, '.gitattributes'), 'item.txt filter=untrusted\n')
  writeFileSync(join(repo, 'item.txt'), 'changed')
  expect(await gitActivity(repo, since, now)).toMatchObject({
    available: true,
    truncated: true,
    branches: [{ dirtyKnown: false }],
  })
  expect(existsSync(marker)).toBe(false)
})

it('treats unbound nested folders and absent paths as unavailable', async () => {
  const folder = join(repo, 'src')
  mkdirSync(folder)
  for (const path of [folder, root, join(root, 'missing')]) {
    expect(await gitActivity(path, since, now)).toMatchObject({ available: false, branches: [] })
  }
})

it('dates only existing paths modified during the window and skips prunable worktrees', async () => {
  seed()
  const stale = join(root, 'stale')
  git('worktree', 'add', '-q', '--detach', stale)
  rmSync(stale, { recursive: true, force: true })
  rmSync(join(repo, 'item.txt'))
  for (const [name, time] of [
    ['old', since - 1000],
    ['new', since + 1000],
    ['future', now + 1000],
  ] as const) {
    const path = join(repo, name)
    writeFileSync(path, 'not sent')
    utimesSync(path, time / 1000, time / 1000)
  }
  expect(await gitActivity(repo, since, now)).toMatchObject({
    available: true,
    truncated: false,
    branches: [{ branch: 'main', dirty: 4, recentDirty: 1, dirtyKnown: true }],
  })
})

it('bounds timestamp checks independently from the dirty count', async () => {
  for (let i = 0; i < 204; i++) {
    const path = join(repo, 'file-' + i)
    writeFileSync(path, '')
    utimesSync(path, now / 1000, now / 1000)
  }
  expect(await gitActivity(repo, since, now)).toMatchObject({
    available: true,
    truncated: true,
    branches: [{ dirty: 204, recentDirty: 200 }],
  })
})
