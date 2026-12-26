import { expect, it, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dailyBackup, restore } from '../server/backup.ts'
import { all, one, openSpace, setSecret, write } from '../server/db.ts'
import { forget } from '../server/domain.ts'
import type { Space } from '../server/contracts.ts'
import { recall } from '../server/evidence.ts'

let root: string, ctx: Space, store: string, target: string
const now = Date.parse('2026-12-20T12:00:00+08:00'),
  date = '2026-12-20.mbkp'
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-backup-'))
  ctx = openSpace('work', root)
  store = join(ctx.dir, 'backups')
  target = join(root, 'restored')
  write(ctx, "INSERT INTO projects VALUES('p','SampleProject','','','#cccccc',?,?)", now, now)
  write(ctx, "INSERT INTO messages VALUES('m','p','user','秘密备忘',?)", now)
  write(ctx, "INSERT INTO memories VALUES('n','p','秘密备忘','m','note',?,?,0,1)", now, now)
  setSecret(ctx, 'github', 'not-a-real-credential')
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

it('备份时包含 WAL 记录和相簿，恢复前重放遗忘，不恢复密钥和运行队列', async () => {
  const id = randomUUID()
  mkdirSync(join(ctx.dir, 'assets'))
  writeFileSync(join(ctx.dir, 'assets', id + '.original'), 'original-bytes')
  writeFileSync(join(ctx.dir, 'assets', id + '.thumb.webp'), 'thumbnail-bytes')
  ctx.db.exec('CREATE TABLE assets(id TEXT PRIMARY KEY)')
  write(ctx, 'INSERT INTO assets VALUES(?)', id)
  write(ctx, "INSERT INTO repos VALUES('repo','p','acme/app','')")
  write(ctx, "INSERT INTO issues VALUES('i','p','Task','doing',NULL,?,?,NULL,NULL,NULL)", now, now)
  write(
    ctx,
    "INSERT INTO runs VALUES('r','i','p','repo','goal','test','queued',NULL,NULL,'','',?,?,'任务标题')",
    now,
    now,
  )
  expect(recall(ctx, 'p', '秘密')).toHaveLength(1)
  await dailyBackup(ctx, now)
  const archive = join(store, date)
  const bytes = readFileSync(archive)
  expect(bytes.includes('SampleProject')).toBe(false)
  expect(bytes.includes('original-bytes')).toBe(false)
  forget(ctx, 'n')
  await dailyBackup(ctx, now + 10)
  expect(readFileSync(archive).equals(bytes)).toBe(true)
  const dir = await restore(ctx, archive, target)
  expect(readFileSync(join(dir, 'forgotten.jsonl'), 'utf8')).toContain('"key":"n"')
  expect(readdirSync(join(dir, 'credentials'))).toEqual([])
  expect(readFileSync(join(dir, 'assets', id + '.original'), 'utf8')).toBe('original-bytes')
  expect(readFileSync(join(dir, 'assets', id + '.thumb.webp'), 'utf8')).toBe('thumbnail-bytes')
  const restored = openSpace('work', target)
  try {
    expect(one(restored, 'SELECT name FROM projects')).toEqual({ name: 'SampleProject' })
    expect(one(restored, 'SELECT status,title FROM runs')).toEqual({
      status: 'interrupted',
      title: '任务标题',
    })
    expect(recall(restored, 'p', '秘密')).toEqual([])
    expect(all(restored, 'SELECT * FROM messages')).toEqual([])
  } finally {
    restored.db.close()
  }
  await expect(restore(ctx, archive, target)).rejects.toThrow(/已存在/)
})

it('旧快照里只有来源消息时仍可删除', async () => {
  write(ctx, "DELETE FROM memories WHERE id='n'")
  await dailyBackup(ctx, now)
  write(ctx, "INSERT INTO memories VALUES('later','p','秘密备忘','m','note',?,?,0,1)", now, now)
  forget(ctx, 'later')
  await restore(ctx, join(store, date), target)
  const copied = openSpace('work', target)
  try {
    expect(all(copied, 'SELECT * FROM messages')).toEqual([])
    expect(one(copied, 'SELECT id FROM forgotten')).toEqual({ id: 'later' })
  } finally {
    copied.db.close()
  }
})

it('跨空间、密文损坏或遗忘清单损坏时不发布恢复目录', async () => {
  await dailyBackup(ctx, now)
  const archive = join(store, date)
  await expect(restore({ ...ctx, scope: 'personal' }, archive, target)).rejects.toThrow()
  const data = readFileSync(archive)
  data[data.length - 1] ^= 1
  const other = join(root, 'corrupt')
  writeFileSync(other, data)
  await expect(restore(ctx, other, target)).rejects.toThrow()
  appendFileSync(join(ctx.dir, 'forgotten.jsonl'), '{broken')
  await expect(restore(ctx, archive, target)).rejects.toThrow()
  expect(readdirSync(target)).toEqual([])
})

it('只有新快照成功后才轮换过期的受管文件', async () => {
  await dailyBackup(ctx, now)
  writeFileSync(join(store, 'user-note'), 'untouched')
  const old = join(store, date)
  const later = now + 30 * 86400000
  ctx.db.exec('CREATE TABLE assets(id TEXT PRIMARY KEY)')
  write(ctx, 'INSERT INTO assets VALUES(?)', randomUUID())
  await expect(dailyBackup(ctx, later)).rejects.toThrow()
  expect(existsSync(old)).toBe(true)
  write(ctx, 'DELETE FROM assets')
  await dailyBackup(ctx, later)
  expect(existsSync(old)).toBe(false)
  expect(readFileSync(join(store, 'user-note'), 'utf8')).toBe('untouched')
})
