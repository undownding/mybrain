import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { branchPulls } from '../server/branch-prs.ts'
import { enableGithubCli } from '../server/evidence-github.ts'

type Exec = (
  file: string,
  args: string[],
  options: { timeout: number },
  done: (error: null | { code: number }, stdout: string, stderr: string) => void,
) => void
const cli = vi.hoisted(() => vi.fn<Exec>())
vi.mock('node:child_process', () => ({ execFile: cli }))

const slug = 'team/app'
const sha = 'a'.repeat(40)
let now = Date.parse('2026-12-24T13:30:00Z')
const since = now - 100
function pull(number: number, overrides: object = {}) {
  return {
    number,
    state: 'open',
    merged_at: null,
    updated_at: new Date(since).toISOString(),
    head: { ref: 'fix/通知', sha, repo: { owner: { login: 'team' } } },
    html_url: 'https://fake.invalid/',
    body: 'hidden text',
    title: 'hidden title',
    ...overrides,
  }
}
function page(data: unknown, next = false) {
  const link = next ? 'Link: <https://fake.invalid/next>; rel="next"\r\n' : ''
  return 'HTTP/2 200 OK\r\n' + link + 'Content-Type: application/json\r\n\r\n' + JSON.stringify(data)
}
function setup(pages: string[], loggedIn = true) {
  cli.mockImplementation((_file, args, _opts, done) => {
    if (args[0] === 'auth') return done(loggedIn ? null : { code: 1 }, 'fake user', 'hidden diagnostics')
    const output = pages.shift() ?? 'HTTP/2 403 Denied\r\n\r\nhidden error'
    done(output.startsWith('HTTP/2 200') ? null : { code: 1 }, output, 'hidden diagnostics')
  })
  enableGithubCli()
}
beforeEach(() => {
  now += 120000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.stubEnv('GH_TOKEN', undefined)
  vi.stubEnv('GITHUB_TOKEN', undefined)
})
afterEach(() => {
  cli.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('does not invoke gh before explicit host opt-in or for invalid repo names', async () => {
  const unavailable = { available: false, truncated: false, pulls: [] }
  expect(await branchPulls(slug, since)).toEqual(unavailable)
  for (const bad of [
    '/.',
    'team/..',
    'team/',
    'team/app/../other',
    'team/app?state=open',
    '--owner/app',
    'team/app\n',
  ]) {
    expect(await branchPulls(bad, since)).toEqual(unavailable)
  }
  expect(cli).not.toHaveBeenCalled()
})
it('retains the head owner, exact branch and SHA and returns only trusted URLs and metadata', async () => {
  const dated = new Date(since - 1).toISOString()
  setup([
    page([
      pull(1),
      pull(2, { state: 'closed', draft: false }),
      pull(3, { state: 'closed', merged_at: new Date(since).toISOString() }),
      pull(4, { updated_at: dated, state: 'closed', head: { repo: null } }),
      pull(5, { updated_at: dated, head: { ref: 'fix/通知', sha, repo: { owner: { login: 'forker' } } } }),
    ]),
  ])
  const result = await branchPulls(slug, since)
  expect(result).toMatchObject({ available: true, truncated: false })
  expect(result.pulls.map((p) => [p.number, p.state, p.owner])).toEqual([
    [1, 'open', 'team'],
    [2, 'closed', 'team'],
    [3, 'merged', 'team'],
    [5, 'open', 'forker'],
  ])
  expect(result.pulls[1].draft).toBe(false)
  expect(result.pulls[0]).toEqual({
    number: 1,
    state: 'open',
    owner: 'team',
    branch: 'fix/通知',
    sha,
    url: 'https://github.com/team/app/pull/1',
    updatedAt: since,
  })
  expect(JSON.stringify(result)).not.toMatch(/hidden|fake/)
  expect(cli).toHaveBeenCalledTimes(2)
  const [file, args, options] = cli.mock.calls[1]
  expect(file).toBe('gh')
  expect(args.slice(0, 6)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET', '--include'])
  expect(args.at(-1)).toBe(
    '/repos/team/app/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1',
  )
  expect(options.timeout).toBe(15000)
})
it('checks untouched open PRs when the cutoff is reached before pagination ends', async () => {
  const old = new Date(since - 1).toISOString()
  setup([
    page([pull(1), pull(2, { state: 'closed', updated_at: old })], true),
    page([pull(1), pull(3, { updated_at: old })]),
  ])
  const result = await branchPulls(slug, since)
  expect(result).toMatchObject({ available: true, truncated: false })
  expect(result.pulls.map((p) => p.number)).toEqual([1, 3])
  expect(cli.mock.calls[2][1].at(-1)).toBe(
    '/repos/team/app/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1',
  )
})
it('does not retain a stale open PR when the follow-up scan disagrees', async () => {
  const old = new Date(since - 1).toISOString()
  setup([page([pull(1), pull(2, { state: 'closed', updated_at: old })], true), page([])])
  expect(await branchPulls(slug, since)).toEqual({ available: true, truncated: true, pulls: [] })
})
it('uses a local page budget and marks incomplete or interrupted scans', async () => {
  for (const tail of [[page([pull(2)], true)], [page([pull(1)])], []]) {
    setup([page([pull(1)], true), ...tail])
    const result = await branchPulls(slug, since)
    expect(result).toMatchObject({ available: true, truncated: true })
    expect(result.pulls[0]?.number).toBe(1)
    expect(cli.mock.calls.at(-1)![1].at(-1)).toBe(
      '/repos/team/app/pulls?state=all&sort=updated&direction=desc&per_page=100&page=2',
    )
  }
  expect(cli).toHaveBeenCalledTimes(7)
})
it('never guesses a source owner from the target repo, invalid heads or deleted forks', async () => {
  setup([
    page([
      pull(1, { head: { repo: null } }),
      pull(2, { head: { ref: 'x\nsecret', sha, repo: { owner: { login: 'team' } } } }),
      pull(3, { head: { ref: 'fix', sha: 'bad', repo: { owner: { login: 'team' } } } }),
      pull(4, { number: 'bad' }),
    ]),
  ])
  expect(await branchPulls(slug, since)).toEqual({ available: true, truncated: true, pulls: [] })
})
it('distinguishes unavailable login, denied access and invalid responses from a verified empty list', async () => {
  const failed = { available: false, truncated: false, pulls: [] }
  setup([], false)
  expect(await branchPulls(slug, since)).toEqual(failed)
  expect(cli).toHaveBeenCalledTimes(1)
  now += 120000
  setup(['HTTP/2 403 Denied\r\n\r\nhidden error', page({ message: 'not a list' }), page([])])
  expect(await branchPulls(slug, since)).toEqual(failed)
  expect(await branchPulls(slug, since)).toEqual(failed)
  expect(await branchPulls(slug, since)).toEqual({ available: true, truncated: false, pulls: [] })
})
