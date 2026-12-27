import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Project, Space } from './contracts.ts'
import { all, backfillRunTitles, one, openSpace, rootDir, tx, write } from './db.ts'
import { issueParts, saveIssueText } from './issue-details.ts'
import { prepareDream } from './evidence-memory.ts'
import { initializeImages } from './ext-images.ts'
import { initializePush } from './evidence-push.ts'

// Keep the original work directory (including its own login and settings).
// Only import content. Never promote another account's credentials, settings,
// executable grants, running jobs or approvals into the active workbench.
export function openWorkbench(root = rootDir) {
  const ctx = openSpace('work', root)
  const { db } = ctx
  const legacy = join(root, 'personal', 'brain.sqlite')
  const done = () => one(ctx, "SELECT 1 FROM workbench_migrations WHERE name='unify'")
  try {
    db.exec('CREATE TABLE IF NOT EXISTS workbench_migrations(name TEXT PRIMARY KEY)')
    const hasLegacy = !done() && existsSync(legacy)
    if (hasLegacy) db.prepare('ATTACH DATABASE ? AS legacy').run(legacy)
    try {
      tx(ctx, () => {
        if (!done()) {
          db.exec("UPDATE projects SET groupName='工作' WHERE trim(groupName)=''")
          if (hasLegacy) importPersonal(ctx, root)
          db.exec("INSERT INTO workbench_migrations VALUES('unify')")
        }
        if (!one(ctx, "SELECT 1 FROM workbench_migrations WHERE name='issue-titles'")) {
          backfillIssueTitles(ctx)
          db.exec("INSERT INTO workbench_migrations VALUES('issue-titles')")
        }
      })
    } finally {
      if (hasLegacy) db.exec('DETACH DATABASE legacy')
    }
    return ctx
  } catch (err) {
    db.close()
    throw err
  }
}

function backfillIssueTitles(ctx: Space) {
  const rows = all<{ id: string; title: string; sourceId: string | null }>(
    ctx,
    `SELECT i.id,i.title,i.sourceId FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id
     WHERE coalesce(b.body,'')=''`,
  )
  for (const { id, title, sourceId } of rows) {
    let input = title
    // Previous versions stored just the first 2,000 UTF-16 units of a memo
    // or generated task. Only recover the remainder on an exact source match.
    if (title.length === 2000) {
      const original = sourceId
        ? one<{ text: string }>(ctx, 'SELECT text FROM memories WHERE sourceId=?', sourceId)?.text
        : one<{ goal: string }>(
            ctx,
            'SELECT goal FROM runs WHERE issueId=? ORDER BY createdAt,rowid LIMIT 1',
            id,
          )?.goal.split('\n补充要求：', 1)[0]
      if (original && original.length <= 10000 && original.slice(0, 2000).toWellFormed() === title)
        input = original
    }
    const parts = issueParts(input)
    if (!parts.body || !parts.title) continue
    write(ctx, 'UPDATE issues SET title=? WHERE id=?', parts.title, id)
    saveIssueText(ctx, id, parts)
    write(ctx, 'UPDATE suggestions SET title=? WHERE issueId=? AND title=?', parts.title, id, title)
  }
}

function importPersonal(ctx: Space, root: string) {
  const { db } = ctx
  const has = (name: string) =>
    !!one(ctx, "SELECT 1 FROM legacy.sqlite_master WHERE type='table' AND name=?", name)
  db.exec('PRAGMA defer_foreign_keys=ON')
  const names = new Set(all<Project>(ctx, 'SELECT name FROM projects').map((p) => p.name))
  for (const p of all<Project>(ctx, 'SELECT * FROM legacy.projects')) {
    let name = p.name
    for (let n = 1; names.has(name); n++) name = p.name.slice(0, 85) + '（个人' + (n === 1 ? '' : n) + '）'
    names.add(name)
    write(
      ctx,
      'INSERT INTO projects VALUES(?,?,?,?,?,?,?)',
      p.id,
      name,
      p.description,
      p.groupName || '个人',
      p.color,
      p.createdAt,
      p.updatedAt,
    )
  }
  prepareDream(ctx)
  initializePush(ctx)
  initializeImages(ctx)
  // IDs are UUIDs. A collision for project-owned records must abort the
  // transaction, never link a note to the wrong project.
  for (const table of [
    'repos',
    'messages',
    'issues',
    'issue_bodies',
    'issue_todos',
    'issue_attachments',
    'memories',
    'versions',
    'moods',
    'suggestions',
    'runs',
    'run_git',
    'response_sources',
    'context_reset',
    'dream_processed',
    'dream_batches',
    'dream_links',
    'assets',
    'imageRequests',
  ]) {
    if (!has(table)) continue
    if (
      table === 'runs' &&
      !one(ctx, "SELECT 1 FROM pragma_table_info('runs','legacy') WHERE name='title'")
    )
      db.exec(`INSERT INTO main.runs(id,issueId,projectId,repoId,goal,acceptance,status,threadId,worktree,diff,summary,createdAt,updatedAt)
        SELECT * FROM legacy.runs`)
    else db.exec('INSERT INTO main.' + table + ' SELECT * FROM legacy.' + table)
  }
  backfillRunTitles(ctx)
  // Import delivery receipts, never another workbench's push authorization.
  if (has('run_delivery'))
    db.exec(`INSERT INTO main.run_delivery(runId,delivery,slug,path,prUrl)
      SELECT runId,'local',slug,path,prUrl FROM legacy.run_delivery`)
  db.exec(`UPDATE runs SET status='interrupted' WHERE status IN ('running','queued','approval') AND id IN (SELECT id FROM legacy.runs);
    INSERT INTO events(runId,kind,text,createdAt) SELECT runId,kind,text,createdAt FROM legacy.events ORDER BY id`)
  for (const table of ['pulls', 'forgotten', 'push_devices', 'push_items']) {
    if (has(table)) db.exec('INSERT OR IGNORE INTO main.' + table + ' SELECT * FROM legacy.' + table)
  }
  if (has('push_outbox'))
    db.exec(`INSERT INTO push_outbox SELECT * FROM legacy.push_outbox WHERE state='sent'
    ON CONFLICT(day,endpoint) DO UPDATE SET state='sent'`)
  if (has('assets'))
    for (const { id } of all<{ id: string }>(ctx, 'SELECT id FROM legacy.assets')) {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('无法迁移相簿标识')
      const dir = join(ctx.dir, 'assets')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      for (const suffix of ['.original', '.thumb.webp']) {
        const src = join(root, 'personal', 'assets', id + suffix),
          dest = join(dir, id + suffix)
        if (!existsSync(dest)) copyFileSync(src, dest, constants.COPYFILE_EXCL)
        else if (!readFileSync(src).equals(readFileSync(dest))) throw Error('相簿文件冲突')
      }
    }
  let offset = 0
  if (has('today_messages') && one(ctx, 'SELECT 1 FROM legacy.today_messages LIMIT 1')) {
    offset = Number(
      write(
        ctx,
        "INSERT INTO today_messages(role,text,createdAt) VALUES('system','个人对话存档',?)",
        Date.now(),
      ).lastInsertRowid,
    )
    write(
      ctx,
      `INSERT INTO today_messages(id,role,text,createdAt,mood,action,replyTo)
      SELECT id+?,role,text,createdAt,mood,NULL,replyTo+? FROM legacy.today_messages ORDER BY id`,
      offset,
      offset,
    )
    write(
      ctx,
      "INSERT INTO today_messages(role,text,createdAt) VALUES('system','已合并历史，接下来使用统一对话。',?)",
      Date.now(),
    )
  }
  if (has('chat_attachments')) {
    // Keep imported files local even if the old account could use them in a prompt.
    write(
      ctx,
      `INSERT INTO main.chat_attachments
      (id,messageId,todayId,name,mime,size,kind,truncated,digest,share,excerpt,thumb,preview,original)
      SELECT id,messageId,todayId+?,name,mime,size,kind,truncated,digest,0,excerpt,thumb,preview,original
      FROM legacy.chat_attachments`,
      offset,
    )
  }
}
