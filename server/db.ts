import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Settings, Scope, Space } from './contracts.ts'
import { recordTitle } from './record-title.ts'
import { initializeFollowups } from './followup-schema.ts'
import { initializeRepairs } from './repair-schema.ts'
import { initializeInterventions } from './intervention-schema.ts'
export const rootDir = resolve(process.env.MYBRAIN_HOME || '.mybrain')
export const defaults: Settings = {
  timezone: 'Asia/Shanghai',
  digestTime: '08:30',
  weekends: true,
  dream: false,
  codexSessions: false,
  codexDiscovery: false,
  skills: [],
  mcp: [],
  images: false,
  imageBudget: 0,
  model: '',
}
export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}
export function atomic(path: string, data: string | Buffer) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true })
  renameSync(temp, path)
}
export function todayExpiration(ctx: Space) {
  const last = one<{ role: string; createdAt: number }>(
    ctx,
    "SELECT role,createdAt FROM today_messages WHERE role<>'assistant' OR replyTo IS NOT NULL ORDER BY id DESC LIMIT 1",
  )
  return last && last.role !== 'system' ? last.createdAt + 24 * 60 * 60_000 : null
}

export function initializeToday(ctx: Space) {
  // Separate from project messages: no synthetic project and no accidental Dream ingestion.
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS chat_requests(id TEXT PRIMARY KEY,digest TEXT NOT NULL,createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS today_messages (
      id INTEGER PRIMARY KEY, role TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL,
      mood TEXT, action TEXT, requestId TEXT UNIQUE, replyTo INTEGER UNIQUE REFERENCES today_messages(id)
    );
    CREATE TABLE IF NOT EXISTS chat_operations(
      id TEXT PRIMARY KEY,scope TEXT NOT NULL,owner TEXT NOT NULL,replyId TEXT,
      tool TEXT NOT NULL,title TEXT NOT NULL,detail TEXT NOT NULL,payload TEXT NOT NULL,
      state TEXT NOT NULL,result TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_ops_reply ON chat_operations(scope,replyId);
    CREATE INDEX IF NOT EXISTS chat_ops_owner ON chat_operations(scope,owner);
    CREATE TABLE IF NOT EXISTS chat_references(
      scope TEXT NOT NULL, owner TEXT NOT NULL, tool TEXT NOT NULL, objects TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_refs_scope ON chat_references(scope,createdAt);
    CREATE TRIGGER IF NOT EXISTS chat_ops_cleanup AFTER DELETE ON messages BEGIN
      DELETE FROM chat_operations WHERE scope=OLD.projectId AND (owner=OLD.id OR replyId=OLD.id);
      DELETE FROM chat_references WHERE scope=OLD.projectId AND owner=OLD.id;
    END;
    CREATE INDEX IF NOT EXISTS today_boundary ON today_messages(id) WHERE role='system';
    CREATE TABLE IF NOT EXISTS today_memos (
      replyId INTEGER PRIMARY KEY REFERENCES today_messages(id) ON DELETE CASCADE,
      sourceId INTEGER NOT NULL REFERENCES today_messages(id) ON DELETE CASCADE,
      memoryId TEXT REFERENCES memories(id) ON DELETE SET NULL,
      issueId TEXT REFERENCES issues(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS today_memos_source ON today_memos(sourceId);
    CREATE TABLE IF NOT EXISTS today_activities (
      messageId INTEGER PRIMARY KEY REFERENCES today_messages(id) ON DELETE CASCADE,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_web_sources (
      todayId INTEGER UNIQUE REFERENCES today_messages(id) ON DELETE CASCADE,
      messageId TEXT UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
      links TEXT NOT NULL,
      CHECK ((messageId IS NULL) <> (todayId IS NULL))
    );
  `)
}

export function openSpace(scope: Scope, root = rootDir): Space {
  if (!['work', 'personal'].includes(scope)) throw Error('空间无效')
  const dir = privateDir(resolve(root, scope))
  privateDir(join(dir, 'credentials'))
  const db = new DatabaseSync(join(dir, 'brain.sqlite'))
  db.exec(`PRAGMA busy_timeout=7500;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',groupName TEXT NOT NULL DEFAULT '',color TEXT NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS repos(id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects,slug TEXT NOT NULL,path TEXT NOT NULL,UNIQUE(projectId,slug,path));
 CREATE TABLE IF NOT EXISTS discovery_ignored(path TEXT NOT NULL,slug TEXT NOT NULL,projectId TEXT NOT NULL REFERENCES projects,PRIMARY KEY(path,slug));
 CREATE TABLE IF NOT EXISTS discovery_groups(projectId TEXT PRIMARY KEY REFERENCES projects ON DELETE CASCADE,groupName TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects,role TEXT NOT NULL,text TEXT NOT NULL,createdAt INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS messages_project_time ON messages(projectId,createdAt);
 CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects,title TEXT NOT NULL,status TEXT NOT NULL,sourceId TEXT REFERENCES messages ON DELETE SET NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,dueAt INTEGER,snoozeUntil INTEGER,prUrl TEXT);
 CREATE INDEX IF NOT EXISTS issues_project_status ON issues(projectId,status);
 CREATE TABLE IF NOT EXISTS issue_bodies(issueId TEXT PRIMARY KEY REFERENCES issues ON DELETE CASCADE,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS issue_todos(
   issueId TEXT NOT NULL REFERENCES issues ON DELETE CASCADE,id TEXT NOT NULL,title TEXT NOT NULL,
   done INTEGER NOT NULL CHECK(done IN (0,1)),position INTEGER NOT NULL,PRIMARY KEY(issueId,id)
 );
 CREATE TABLE IF NOT EXISTS issue_attachments(
   id TEXT PRIMARY KEY,issueId TEXT NOT NULL REFERENCES issues ON DELETE CASCADE,
   name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,kind TEXT NOT NULL,truncated INTEGER NOT NULL,
   thumb BLOB,preview BLOB,original BLOB NOT NULL
 );
 CREATE INDEX IF NOT EXISTS issue_files ON issue_attachments(issueId);
 CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects,text TEXT NOT NULL,sourceId TEXT REFERENCES messages ON DELETE CASCADE,kind TEXT NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS versions(id TEXT REFERENCES memories ON DELETE CASCADE,version INTEGER,text TEXT,updatedAt INTEGER,PRIMARY KEY(id,version));
 CREATE TABLE IF NOT EXISTS suggestions(id TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects,issueId TEXT REFERENCES issues ON DELETE CASCADE,title TEXT NOT NULL,detail TEXT NOT NULL,evidence TEXT NOT NULL,createdAt INTEGER NOT NULL,state TEXT NOT NULL,kind TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS pulls(slug TEXT,number INTEGER,title TEXT NOT NULL,url TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,updatedAt INTEGER NOT NULL, PRIMARY KEY(slug,number));
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,issueId TEXT NOT NULL REFERENCES issues,projectId TEXT NOT NULL REFERENCES projects,repoId TEXT NOT NULL REFERENCES repos,goal TEXT NOT NULL,acceptance TEXT NOT NULL,status TEXT NOT NULL,threadId TEXT,worktree TEXT,diff TEXT NOT NULL DEFAULT '',summary TEXT NOT NULL DEFAULT '',createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '');
 CREATE TABLE IF NOT EXISTS run_git(
   runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
   baseRef TEXT NOT NULL,baseSha TEXT NOT NULL,compareRef TEXT,compareSha TEXT,switchFrom TEXT,
   pending INTEGER NOT NULL DEFAULT 1
 );
 CREATE TABLE IF NOT EXISTS run_delivery(
   runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
   delivery TEXT NOT NULL CHECK(delivery IN ('pr','local')),
   slug TEXT NOT NULL,path TEXT NOT NULL,
   prUrl TEXT,base TEXT,parent TEXT,revision TEXT,delivered INTEGER NOT NULL DEFAULT 0
 );
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,runId TEXT NOT NULL REFERENCES runs,kind TEXT NOT NULL,text TEXT NOT NULL,createdAt INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,runId TEXT NOT NULL REFERENCES runs,description TEXT NOT NULL,decision INTEGER,createdAt INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,state TEXT NOT NULL,at INTEGER NOT NULL,error TEXT);
 CREATE TABLE IF NOT EXISTS moods(messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE,mood TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS forgotten(id TEXT PRIMARY KEY,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS response_sources(messageId TEXT NOT NULL REFERENCES messages ON DELETE CASCADE, memoryId TEXT NOT NULL REFERENCES memories ON DELETE CASCADE, PRIMARY KEY(messageId,memoryId));
 CREATE TABLE IF NOT EXISTS context_reset(projectId TEXT PRIMARY KEY REFERENCES projects,at INTEGER NOT NULL);
 `)
  const ctx = { scope, dir, db }
  tx(ctx, () => {
    if (!one(ctx, "SELECT 1 FROM pragma_table_info('runs') WHERE name='title'"))
      db.exec("ALTER TABLE runs ADD COLUMN title TEXT NOT NULL DEFAULT ''")
    backfillRunTitles(ctx)
  })
  initializeToday(ctx)
  initializeFollowups(ctx)
  initializeInterventions(ctx)
  initializeRepairs(ctx)
  // Keep payloads out of message rows, history and the model's text-only
  // paths. The encrypted SQLite snapshot and cascading deletes cover both.
  db.exec(`CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY, messageId TEXT REFERENCES messages(id) ON DELETE CASCADE,
    todayId INTEGER REFERENCES today_messages(id) ON DELETE CASCADE,
    name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL,
    truncated INTEGER NOT NULL, digest TEXT NOT NULL, share INTEGER NOT NULL,
    excerpt TEXT, thumb BLOB, preview BLOB, original BLOB NOT NULL,
    CHECK ((messageId IS NULL) <> (todayId IS NULL))
  );
  CREATE INDEX IF NOT EXISTS chat_attachments_project ON chat_attachments(messageId);
  CREATE TABLE IF NOT EXISTS project_activities(messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_unanswered(messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS run_materials(runId TEXT REFERENCES runs(id) ON DELETE CASCADE,attachmentId TEXT REFERENCES chat_attachments(id) ON DELETE CASCADE,digest TEXT NOT NULL, PRIMARY KEY(runId,attachmentId));
  CREATE INDEX IF NOT EXISTS chat_attachments_today ON chat_attachments(todayId);`)
  return ctx
}
// Use the run's own original request. An issue can have several distinct runs,
// and later edits to the issue or follow-up messages must not rename them.
export function backfillRunTitles(ctx: Space) {
  const rows = all<{ id: string; goal: string }>(ctx, "SELECT id,goal FROM runs WHERE title=''")
  for (const { id, goal } of rows)
    write(ctx, 'UPDATE runs SET title=? WHERE id=?', recordTitle(goal) || 'Codex 任务', id)
}
export function one<T>(ctx: Space, sql: string, ...args: SQLInputValue[]) {
  return ctx.db.prepare(sql).get(...args) as T | undefined
}
export function all<T>(ctx: Space, sql: string, ...args: SQLInputValue[]) {
  return ctx.db.prepare(sql).all(...args) as T[]
}
export function write(ctx: Space, sql: string, ...args: SQLInputValue[]) {
  return ctx.db.prepare(sql).run(...args)
}
export function tx<T>(ctx: Space, fn: () => T): T {
  if (ctx.db.isTransaction) return fn()
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    ctx.db.exec('COMMIT')
    return value
  } catch (e) {
    ctx.db.exec('ROLLBACK')
    throw e
  }
}
export function settings(ctx: Space): Settings {
  const cfg = one<{ value: string }>(ctx, 'SELECT value FROM config WHERE id=1')
  return { ...structuredClone(defaults), ...JSON.parse(cfg?.value || '{}') }
}
export function saveSettings(ctx: Space, next: Settings) {
  write(ctx, 'INSERT OR REPLACE INTO config VALUES(1,?)', JSON.stringify(next))
}
function secretPath(ctx: Space, name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('无效凭据名称')
  return join(ctx.dir, 'credentials', name + '.secret')
}
export function secret(ctx: Space, name: string) {
  try {
    return readFileSync(secretPath(ctx, name), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}
export function setSecret(ctx: Space, name: string, value: string) {
  atomic(secretPath(ctx, name), value)
  if (name === 'github' && !value) write(ctx, 'DELETE FROM followup_pulls')
}
