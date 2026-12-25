import { randomBytes, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { privateDir, rootDir } from './db.ts'
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export function authDB(root = rootDir) {
  const db = new DatabaseSync(join(privateDir(root), 'devices.sqlite'))
  db.exec(
    'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY,kind TEXT,expires INTEGER)',
  )
  db.prepare('DELETE FROM tokens WHERE expires<?').run(Date.now())
  return db
}
export function newCode(db: DatabaseSync) {
  const code = randomBytes(6).toString('hex')
  db.prepare('INSERT INTO tokens VALUES(?,?,?)').run(hash(code), 'pair', Date.now() + 600000)
  return code
}
if (import.meta.main) {
  const db = authDB()
  if (process.argv[2] === 'revoke-all') {
    db.exec('DELETE FROM tokens')
    console.log('已撤销所有设备会话与配对码。')
  } else console.log('MyBrain 一次性配对码（10 分钟有效）', newCode(db))
  db.close()
}
