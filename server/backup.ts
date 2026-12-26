import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { Space } from './contracts.ts'
import { one, openSpace, privateDir, rootDir, settings, tx, write } from './db.ts'
import { forgetPreference } from './intervention-preferences.ts'
import { forget } from './domain.ts'

type Source = Pick<Space, 'scope' | 'dir'>
const magic = Buffer.from('MBRAIN01')
const nonceLength = 12,
  tagLength = 16
const archivePattern = /^(\d{4}-\d{2}-\d{2})(?:-[0-9a-f-]{36})?\.mbkp$/
const journalRow = z.object({
  preference: z
    .object({
      kind: z.enum(['merged', 'progress', 'conflict', 'integration', 'repair', 'discovery']),
      aspect: z.enum(['detail', 'delivery']),
    })
    .optional(),
  key: z.string().min(1),
  at: z.number().int(),
  projectId: z.string().optional(),
  sourceId: z.string().nullable().optional(),
})

function keyFile(src: Source) {
  return join(src.dir, 'credentials', 'backup.key')
}
function journal(src: Source) {
  return join(src.dir, 'forgotten.jsonl')
}
function key(src: Source) {
  const data = readFileSync(keyFile(src))
  if (data.length !== 32) throw Error('备份密钥格式错误')
  return data
}

function initBackup(ctx: Space, existing: boolean) {
  if (existing && (!existsSync(keyFile(ctx)) || !existsSync(journal(ctx))))
    throw Error('缺少原有的备份密钥或遗忘清单，已停止轮换')
  if (!existsSync(keyFile(ctx)))
    writeFileSync(keyFile(ctx), randomBytes(32), { mode: 0o600, flag: 'wx', flush: true })
  appendFileSync(journal(ctx), '', { mode: 0o600 })
}

// The archive is a SQLite online snapshot. Include only files referenced in
// that snapshot, never arbitrary entries from the credentials or worktree dirs.
async function pack(ctx: Space, path: string) {
  await backup(ctx.db, path)
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;')
    const has = (name: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
    if (has('push_devices')) db.exec('DELETE FROM push_devices')
    db.exec('CREATE TABLE backup_assets(name TEXT PRIMARY KEY, data BLOB NOT NULL)')
    if (!has('assets')) return
    const add = db.prepare('INSERT INTO backup_assets VALUES(?,?)')
    db.exec('BEGIN')
    for (const { id } of db.prepare('SELECT id FROM assets').all()) {
      const asset = z.string().uuid().parse(id)
      for (const suffix of ['.original', '.thumb.webp']) {
        const name = asset + suffix
        add.run(name, await readFile(join(ctx.dir, 'assets', name)))
      }
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

async function encrypt(ctx: Space, db: string, archive: string) {
  const nonce = randomBytes(nonceLength)
  const cipher = createCipheriv('aes-256-gcm', key(ctx), nonce)
  cipher.setAAD(Buffer.from(ctx.scope))
  writeFileSync(archive, Buffer.concat([magic, nonce]), { flag: 'wx', mode: 0o600 })
  await pipeline(createReadStream(db), cipher, createWriteStream(archive, { flags: 'a' }))
  appendFileSync(archive, cipher.getAuthTag(), { flush: true })
}

async function decrypt(src: Source, archive: string, db: string) {
  const fd = await open(archive, 'r')
  try {
    const { size } = await fd.stat()
    const header = Buffer.alloc(magic.length + nonceLength)
    const tag = Buffer.alloc(tagLength)
    if (size <= header.length + tag.length) throw Error('备份文件不完整')
    await fd.read(header, 0, header.length, 0)
    if (!header.subarray(0, magic.length).equals(magic)) throw Error('未知的备份格式')
    await fd.read(tag, 0, tag.length, size - tag.length)
    const cipher = createDecipheriv('aes-256-gcm', key(src), header.subarray(magic.length))
    cipher.setAAD(Buffer.from(src.scope))
    cipher.setAuthTag(tag)
    // Only open the SQLite file once final() has authenticated the whole stream.
    await pipeline(
      fd.createReadStream({ start: header.length, end: size - tag.length - 1, autoClose: false }),
      cipher,
      createWriteStream(db, { flags: 'wx', mode: 0o600 }),
    )
  } finally {
    await fd.close()
  }
}

async function snapshot(ctx: Space, now: number, manual = false) {
  const directory = privateDir(join(ctx.dir, 'backups'))
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: settings(ctx).timezone }).format(now)
  const archive = join(directory, day + (manual ? '-' + randomUUID() : '') + '.mbkp')
  const previous = readdirSync(directory, { withFileTypes: true }).filter(
    (f) => f.isFile() && archivePattern.test(f.name),
  )
  initBackup(ctx, !!previous.length)
  if (existsSync(archive)) return archive
  const staging = mkdtempSync(join(ctx.dir, '.snapshot-'))
  try {
    const tmp = join(staging, 'partial')
    const db = join(staging, 'brain.sqlite')
    await pack(ctx, db)
    await encrypt(ctx, db, tmp)
    linkSync(tmp, archive)
    // Rotate only well-known names after successfully publishing a new snapshot.
    for (const file of previous) {
      const date = file.name.slice(0, 10)
      if (Date.parse(day) - Date.parse(date) >= 30 * 86400000) unlinkSync(join(directory, file.name))
    }
    return archive
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export async function dailyBackup(ctx: Space, now = Date.now()) {
  await snapshot(ctx, now)
}

function unpack(ctx: Space) {
  if (
    one<{ integrity_check: string }>(ctx, 'PRAGMA integrity_check')?.integrity_check !== 'ok' ||
    one(ctx, 'PRAGMA foreign_key_check')
  )
    throw Error('备份数据库完整性检查失败')
  const assets = privateDir(join(ctx.dir, 'assets'))
  for (const row of ctx.db.prepare('SELECT name,data FROM backup_assets').iterate()) {
    const name = String(row.name)
    if (!/^[0-9a-f-]{36}\.(original|thumb\.webp)$/i.test(name) || !(row.data instanceof Uint8Array))
      throw Error('相簿备份格式错误')
    writeFileSync(join(assets, name), row.data, { flag: 'wx', mode: 0o600 })
  }
  ctx.db.exec(`
    DROP TABLE backup_assets;
    UPDATE issues SET status='blocked' WHERE id IN
      (SELECT issueId FROM runs WHERE status IN ('running','queued','approval'));
    UPDATE runs SET status='interrupted' WHERE status IN ('running','queued','approval');
    UPDATE approvals SET decision=0 WHERE decision IS NULL;
    DELETE FROM repair_policies;
    UPDATE jobs SET state='interrupted' WHERE state='running';
    VACUUM;
  `)
}

function replay(ctx: Space, log: string) {
  tx(ctx, () => {
    for (const row of log.split('\n')) {
      if (!row) continue
      const { key, at, sourceId, projectId, preference } = journalRow.parse(JSON.parse(row))
      if (one(ctx, 'SELECT 1 FROM forgotten WHERE id=?', key)) continue
      if (preference && projectId) {
        forgetPreference(ctx, projectId, preference.kind, preference.aspect, at)
        write(ctx, 'INSERT INTO forgotten VALUES(?,?)', key, at)
        continue
      }
      // A source message may predate the generated memory and its deletion.
      if (
        sourceId &&
        projectId &&
        !one(ctx, 'SELECT 1 FROM memories WHERE id=?', key) &&
        one(ctx, 'SELECT 1 FROM messages WHERE id=? AND projectId=?', sourceId, projectId)
      )
        write(ctx, "INSERT INTO memories VALUES(?,?,'',?,'note',?,?,0,1)", key, projectId, sourceId, at, at)
      forget(ctx, key, false)
      write(ctx, 'INSERT OR IGNORE INTO forgotten VALUES(?,?)', key, at)
    }
  })
  writeFileSync(journal(ctx), log, { mode: 0o600, flag: 'wx', flush: true })
}

/** Restore to a fresh scope directory. No access to the live DB is required. */
export async function restore(src: Source, archive: string, destinationRoot: string) {
  const target = resolve(destinationRoot, src.scope)
  if (existsSync(target)) throw Error('恢复目标空间已存在，请指定空目录')
  mkdirSync(destinationRoot, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(destinationRoot, '.restore-'))
  try {
    const path = privateDir(join(staging, src.scope))
    await decrypt(src, archive, join(path, 'brain.sqlite'))
    const ctx = openSpace(src.scope, staging)
    try {
      unpack(ctx)
      replay(ctx, readFileSync(journal(src), 'utf8'))
    } finally {
      ctx.db.close()
    }
    renameSync(path, target)
    return target
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const scope = z.enum(['work', 'personal'])
  if (args[0] === 'restore') {
    const name = scope.parse(args[1])
    if (args.length !== 6 || args[2] !== '--file' || args[4] !== '--to')
      throw Error('用法：pnpm backup restore work --file 文件.mbkp --to 新目录')
    console.log('已恢复到', await restore({ scope: name, dir: join(rootDir, name) }, args[3], args[5]))
  } else {
    if (args.length > 1) throw Error('用法：pnpm backup [work|personal]')
    for (const name of args.length ? [scope.parse(args[0])] : (['work'] as const)) {
      const ctx = openSpace(name)
      try {
        console.log('已备份到', await snapshot(ctx, Date.now(), true))
      } finally {
        ctx.db.close()
      }
    }
  }
}
