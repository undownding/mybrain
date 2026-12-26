import { randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { chmod, copyFile, glob, link, mkdir, open, realpath, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Run, Space } from './contracts.ts'

export function codexHome() {
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
}

type HostMcpServer = {
  enabled: boolean
  transport: {
    env_vars?: (string | { name: string; source?: string })[]
    bearer_token_env_var?: string
    env_http_headers?: Record<string, string>
    http_headers_helper_env_vars?: string[]
  }
}

// Codex resolves the host configuration. Only pass through the environment
// variables it names, never the whole service environment.
export function hostMcpEnv(servers: HostMcpServer[]) {
  const env: Record<string, string> = {}
  for (const { enabled, transport } of servers) {
    if (!enabled) continue
    for (const variable of [
      ...(transport.env_vars ?? []),
      transport.bearer_token_env_var,
      ...Object.values(transport.env_http_headers ?? {}),
      ...(transport.http_headers_helper_env_vars ?? []),
    ]) {
      const name = typeof variable === 'string' ? variable : variable?.source !== 'remote' && variable?.name
      if (name && Object.hasOwn(process.env, name)) env[name] = process.env[name]!
    }
  }
  return env
}

// Older tasks have private rollouts. On the first continuation,
// publish only that thread, never the old config, auth or SQLite databases.
// The marker prevents resurrecting a subsequently deleted or archived thread.
export async function migrateThread(ctx: Space, run: Run, tree: string, home: string) {
  const id = run.threadId
  if (!id || !/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(run.id)) return false
  const legacy = join(ctx.dir, 'codex', run.id)
  const sessions = join(legacy, 'sessions')
  const marker = join(legacy, '.migrated-' + id)
  if (!existsSync(sessions) || existsSync(marker)) return false
  for await (const file of glob('????/??/??/rollout-*-' + id + '.jsonl', { cwd: sessions })) {
    if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[\w.-]+\.jsonl$/.test(file)) continue
    const source = join(sessions, file)
    const target = join(home, 'sessions', file)
    const invalid = () => Error('旧 Codex 会话与任务记录不符，已停止迁移。')
    if ((await realpath(source)) !== source) throw invalid()
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await input.stat()
      if (!stat.isFile() || stat.nlink !== 1) throw invalid()
      const { buffer, bytesRead } = await input.read(Buffer.alloc(256 * 1024))
      const header = JSON.parse(buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0])
      if (
        header.type !== 'session_meta' ||
        header.payload?.id !== id ||
        header.payload.cwd !== tree ||
        header.payload.originator !== 'MyBrain'
      )
        throw invalid()
    } catch {
      throw invalid()
    } finally {
      await input.close()
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = join(dirname(target), '.mybrain-' + randomUUID())
    await copyFile(source, tmp, constants.COPYFILE_EXCL)
    let copied = false
    try {
      await chmod(tmp, 0o600)
      await link(tmp, target)
      copied = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      await unlink(tmp)
    }
    await writeFile(marker, '', { mode: 0o600, flag: 'wx' })
    return copied
  }
  return false
}
