import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { codexHome, hostMcpEnv, migrateThread } from '../server/codex-home.ts'
import type { Space, Run } from '../server/contracts.ts'

let root: string, ctx: Space, tree: string, home: string, source: string, target: string
const run = { id: 'task-1', threadId: 'thread-1' } as Run
const file = 'sessions/2026/12/26/rollout-2026-12-26T10-00-00-thread-1.jsonl'
function history(overrides = {}) {
  const payload = { originator: 'MyBrain', id: run.threadId, cwd: tree, ...overrides }
  return JSON.stringify({ type: 'session_meta', payload }) + '\n'
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-host-'))
  ctx = { dir: join(root, 'work') } as Space
  tree = join(ctx.dir, 'trees', run.id)
  vi.stubEnv('CODEX_HOME', join(root, 'host'))
  home = codexHome()
  source = join(ctx.dir, 'codex', run.id, file)
  target = join(home, file)
  mkdirSync(dirname(source), { recursive: true })
  mkdirSync(home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('only migrates the resumed thread once, without restoring a deleted host session', async () => {
  const original = history()
  writeFileSync(source, original)
  writeFileSync(join(ctx.dir, 'codex', run.id, 'config.toml'), 'old config')
  writeFileSync(join(dirname(source), 'rollout-unrelated.jsonl'), 'other data')
  expect(await migrateThread(ctx, run, tree, home)).toBe(true)
  expect(readFileSync(source, 'utf8')).toBe(original)
  expect(readFileSync(target, 'utf8')).toBe(original)
  expect(existsSync(join(home, 'config.toml'))).toBe(false)
  expect(existsSync(join(dirname(target), 'rollout-unrelated.jsonl'))).toBe(false)
  unlinkSync(target)
  expect(await migrateThread(ctx, run, tree, home)).toBe(false)
  expect(existsSync(target)).toBe(false)
})

it('keeps the newer host copy and rejects mismatched or linked source files', async () => {
  writeFileSync(source, history({ cwd: root }))
  await expect(migrateThread(ctx, run, tree, home)).rejects.toThrow('旧 Codex 会话')
  expect(existsSync(target)).toBe(false)
  unlinkSync(source)
  const other = join(root, 'other')
  writeFileSync(other, history())
  symlinkSync(other, source)
  await expect(migrateThread(ctx, run, tree, home)).rejects.toThrow('旧 Codex 会话')
  unlinkSync(source)
  writeFileSync(source, history())
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, history() + 'new turn')
  expect(await migrateThread(ctx, run, tree, home)).toBe(false)
  expect(readFileSync(target, 'utf8')).toBe(history() + 'new turn')
})

it('passes only local variables requested by enabled host MCP servers', () => {
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) vi.stubEnv('HOST_' + name, name)
  expect(
    hostMcpEnv([
      {
        enabled: true,
        transport: {
          env_vars: [
            'HOST_A',
            'MISSING_HOST_KEY',
            { name: 'HOST_B', source: 'local' },
            { name: 'HOST_C', source: 'remote' },
          ],
        },
      },
      { enabled: false, transport: { env_vars: ['HOST_D'] } },
      {
        enabled: true,
        transport: { bearer_token_env_var: 'HOST_E', env_http_headers: { 'X-Header': 'HOST_F' } },
      },
    ]),
  ).toEqual({ HOST_A: 'A', HOST_B: 'B', HOST_E: 'E', HOST_F: 'F' })
})
