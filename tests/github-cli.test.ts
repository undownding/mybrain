import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { all, one, openSpace, setSecret, write } from '../server/db.ts'
import type { Space } from '../server/contracts.ts'
import { DAY, enableGithubCli, ghReady, ghStatus } from '../server/evidence-github.ts'
import { sync } from '../server/evidence.ts'

// Replace the process boundary itself. No invocation can reach a real gh
// account, regardless of the developer's PATH or authentication setup.
type Invocation = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
  done: (err: null | { code: string | number }, output: string, stderr: string) => void,
) => void
const invoke = vi.hoisted(() => vi.fn<Invocation>())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: invoke,
}))

let dir: string, ctx: Space
let time = Date.parse('2026-05-20T08:30:00+08:00')
const pat = 'mock-only-fallback-key'
const remote = vi.fn<typeof fetch>()
function pull(number: number) {
  return { number, title: 'review ' + number, state: 'open', updated_at: new Date(time).toISOString() }
}
function response(data: unknown, next = false) {
  const link = next ? 'Link: <https://other.invalid/no>; rel="next"\r\n' : ''
  return 'HTTP/2.0 200 OK\r\n' + link + 'Content-Type: application/json\r\n\r\n' + JSON.stringify(data)
}
function fixture(api: (path: string) => string, authError?: string | number) {
  invoke.mockImplementation((_file, args, _options, done) => {
    if (args[0] === 'auth') {
      done(authError ? { code: authError } : null, 'user profile', 'do-not-log')
      return
    }
    const body = api(args.at(-1)!)
    done(body.startsWith('HTTP/2.0 200') ? null : { code: 1 }, body, 'do-not-log')
  })
  enableGithubCli()
}
beforeEach(() => {
  time += 120000
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  vi.stubGlobal('fetch', remote)
  vi.stubEnv('GH_TOKEN', undefined)
  vi.stubEnv('GITHUB_TOKEN', undefined)
  vi.stubEnv('OPENAI_API_KEY', 'unrelated-secret')
  dir = mkdtempSync(join(tmpdir(), 'mybrain-gh-'))
  ctx = openSpace('work', dir)
  write(
    ctx,
    "INSERT INTO projects(id,name,color,createdAt,updatedAt) VALUES('p','App','#ccc',?,?)",
    time,
    time,
  )
  write(ctx, "INSERT INTO repos VALUES('r','p','acme/mobile','')")
  write(
    ctx,
    "INSERT INTO issues VALUES('i','p','app/login.ts 超时','inbox',NULL,?,?,NULL,NULL,NULL)",
    time - 3 * DAY,
    time - 3 * DAY,
  )
})
afterEach(() => {
  invoke.mockReset()
  remote.mockReset()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ctx.db.close()
  rmSync(dir, { recursive: true, force: true })
})

it.each(['', pat])(
  'prioritizes a cached gh login and scans local GET pages and file paths (%s)',
  async (token) => {
    if (token) setSecret(ctx, 'github', token)
    fixture((path) => {
      if (path.includes('/files?')) return response([{ filename: 'app/login.ts' }])
      if (path.includes('state=open')) return response([pull(1), pull(2)])
      return path.endsWith('page=1') ? response([pull(1)], true) : response([pull(2)])
    })
    expect(await Promise.all([ghStatus(), ghStatus()])).toEqual(['ready', 'ready'])
    expect(ghReady()).toBe(true)
    await sync(ctx, time)
    expect(remote).not.toHaveBeenCalled()
    expect(invoke.mock.calls[0][1]).toEqual(['auth', 'status', '--hostname', 'github.com'])
    expect(invoke).toHaveBeenCalledTimes(6)
    for (const [file, args, options] of invoke.mock.calls.slice(1)) {
      expect(file).toBe('gh')
      expect(args.slice(0, 6)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET', '--include'])
      expect(args.at(-1)).toMatch(/^\/repos\/acme\/mobile\/pulls/)
      expect(args.join(' ')).not.toContain(pat)
      expect(options.env.OPENAI_API_KEY).toBeUndefined()
      expect(options.env.GH_PROMPT_DISABLED).toBe('1')
      expect(options.timeout).toBe(15000)
      expect(options.maxBuffer).toBeGreaterThan(0)
    }
    expect(invoke.mock.calls[2][1].at(-1)).toContain('page=2')
    expect(all(ctx, 'SELECT files FROM pr_features')).toEqual([
      { files: '["app/login.ts"]' },
      { files: '["app/login.ts"]' },
    ])
    expect(one(ctx, 'SELECT error,lastComplete FROM pr_cursors')).toEqual({ error: '', lastComplete: time })
  },
)
it.each([
  ['ENOENT', 'missing'],
  [1, 'unavailable'],
] as const)('uses a stored PAT only when gh is not ready (%s)', async (err, status) => {
  fixture(() => '', err)
  expect(await ghStatus()).toBe(status)
  expect(ghReady()).toBe(false)
  await sync(ctx, time)
  expect(remote).not.toHaveBeenCalled()
  expect(one(ctx, "SELECT kind FROM suggestions WHERE state='active'")).toEqual({ kind: 'incomplete' })
  setSecret(ctx, 'github', pat)
  remote.mockImplementation(async () => Response.json([]))
  await sync(ctx, time + 1)
  expect(remote).toHaveBeenCalledTimes(2)
  expect(remote.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer ' + pat })
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(one(ctx, 'SELECT error FROM pr_cursors')).toEqual({ error: '' })
})
it.each(['HTTP/2.0 403 Forbidden\n\nprivate-data', '', 'HTTP/2.0 200 OK\r\n\r\nnot-json'])(
  'fails closed after an interrupted gh page without exposing diagnostics',
  async (broken) => {
    setSecret(ctx, 'github', pat)
    fixture((path) => (path.includes('/files?') ? response([]) : response([pull(42)])))
    await sync(ctx, time)
    fixture((path) => (path.endsWith('page=1') ? response([pull(1)], true) : broken))
    await sync(ctx, time + 1)
    expect(remote).not.toHaveBeenCalled()
    expect(all(ctx, 'SELECT number FROM pulls')).toEqual([{ number: 42 }])
    const cursor = one<{ error: string; lastComplete: number }>(ctx, 'SELECT * FROM pr_cursors')!
    expect(cursor.lastComplete).toBe(time)
    expect(cursor.error).toContain('GitHub CLI')
    expect(cursor.error).not.toMatch(/private-data|do-not-log|user profile|mock-only|not-json/)
    expect(one(ctx, "SELECT kind FROM suggestions WHERE state='active'")).toEqual({ kind: 'incomplete' })
  },
)
