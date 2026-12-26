import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { all, one, write, tx } from './db.ts'
import type { Space, Issue, Memory } from './contracts.ts'
import { lookup, fail } from './tasks.ts'
import { forgetDerived } from './evidence.ts'
import { issueFields, issueParts, saveIssueText } from './issue-details.ts'
const id = z.string().min(1).max(128)
const title = z.string().trim().min(1).max(2000)
const short = z.string().trim().max(100)
const stamp = z.number().int().nonnegative().max(8_640_000_000_000_000).nullable()
const status = z.enum(['inbox', 'todo', 'doing', 'blocked', 'review', 'done'])
const projectSchema = z.object({
  id: id.optional(),
  name: short.min(1),
  description: z.string().trim().max(2000).default(''),
  groupName: short.default('工作'),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .default('#4869ea'),
})
const repoSchema = z.object({
  projectId: id,
  slug: z
    .string()
    .trim()
    .max(200)
    .regex(/^([a-z0-9_.-]+\/[a-z0-9_.-]+)?$/i),
  path: z
    .string()
    .trim()
    .max(900)
    .regex(/^(\/[^\0\n]+)?$/),
})
const link = z
  .string()
  .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/i)
  .nullable()
const issueSchema = z.object({
  ...issueFields,
  title,
  projectId: id,
  prUrl: link.optional(),
  dueAt: stamp.optional(),
  status: status.default('inbox'),
})
const issuePatch = z.object({
  ...issueFields,
  id,
  title: title.optional(),
  status: status.optional(),
  prUrl: link.optional(),
  snoozeUntil: stamp.optional(),
  dueAt: stamp.optional(),
})
const memo = z.object({
  id: id.optional(),
  projectId: id,
  text: z.string().trim().min(1).max(10000),
  kind: z.enum(['fact', 'decision', 'note', 'summary']).default('note'),
  pinned: z.boolean().default(false),
})
export { id, title, projectSchema, repoSchema, issueSchema, issuePatch, memo }
export function saveProject(ctx: Space, p: z.infer<typeof projectSchema>) {
  const now = Date.now(),
    key = p.id ?? randomUUID()
  if (p.id) {
    lookup(ctx, 'projects', key)
    write(
      ctx,
      'UPDATE projects SET name=?,description=?,groupName=?,color=?,updatedAt=? WHERE id=?',
      p.name,
      p.description,
      p.groupName,
      p.color,
      now,
      key,
    )
  } else
    write(
      ctx,
      'INSERT INTO projects VALUES(?,?,?,?,?,?,?)',
      key,
      p.name,
      p.description,
      p.groupName,
      p.color,
      now,
      now,
    )
  return { id: key }
}
export function saveRepo(ctx: Space, r: z.infer<typeof repoSchema>) {
  lookup(ctx, 'projects', r.projectId)
  if ((!r.slug && !r.path) || r.slug.split('/').some((s) => s === '.' || s === '..'))
    fail('请输入 GitHub 仓库或绝对路径')
  write(ctx, 'INSERT INTO repos VALUES(?,?,?,?)', randomUUID(), r.projectId, r.slug, r.path)
}
export function removeRepo(ctx: Space, v: { id: string }) {
  tx(ctx, () => {
    if (one(ctx, 'SELECT 1 FROM runs WHERE repoId=?', v.id)) fail('该仓库已关联执行记录，无法直接移除')
    if (
      one(
        ctx,
        "SELECT 1 FROM repairs WHERE repoId=? AND (worktree IS NOT NULL OR status IN ('queued','running','approval'))",
        v.id,
      )
    )
      fail('请先停止自主修复并清理已保留的临时分支。')
    write(
      ctx,
      'INSERT OR REPLACE INTO discovery_ignored(path,slug,projectId) SELECT path,slug,projectId FROM repos WHERE id=?',
      v.id,
    )
    write(ctx, 'DELETE FROM repos WHERE id=?', v.id)
    write(ctx, 'DELETE FROM pulls WHERE slug NOT IN (SELECT slug FROM repos)')
  })
}
export function normalizeIssuePatch(ctx: Space, patch: z.infer<typeof issuePatch>) {
  if (!patch.title || patch.body) return patch
  const parts = issueParts(patch.title)
  // A title-only edit must preserve an existing body. Explicitly clearing
  // that body must also work, even if the old title is long.
  if (!parts.body || one(ctx, 'SELECT 1 FROM issue_bodies WHERE issueId=?', patch.id)) return patch
  return { ...patch, ...parts }
}
export const updateIssue = (ctx: Space, patch: z.infer<typeof issuePatch>) =>
  tx(ctx, () => {
    const v = normalizeIssuePatch(ctx, patch)
    const issue = { ...lookup<Issue>(ctx, 'issues', v.id), ...v }
    if (
      v.status === 'done' &&
      one(
        ctx,
        "SELECT 1 FROM runs WHERE issueId=? AND status IN ('running','approval','review','queued')",
        v.id,
      )
    )
      fail('请先处理关联任务的执行或验收。', 409)
    const updatedAt = Math.max(Date.now(), issue.updatedAt + 1)
    write(
      ctx,
      'UPDATE issues SET title=?,status=?,prUrl=?,snoozeUntil=?,dueAt=?,updatedAt=? WHERE id=?',
      issue.title,
      issue.status,
      issue.prUrl,
      issue.snoozeUntil,
      issue.dueAt,
      updatedAt,
      issue.id,
    )
    saveIssueText(ctx, issue.id, v)
    write(ctx, "UPDATE suggestions SET state='dismissed' WHERE issueId=?", issue.id)
    return { ok: true, updatedAt }
  })
function resetContext(ctx: Space, m: Memory) {
  // An edit/forget card can live on a reply which recalled the same note.
  // Preserve its receipt, scrubbing the recalled text instead of deleting it.
  write(
    ctx,
    `UPDATE messages SET text='相关记忆已更正或移除。' WHERE id IN
    (SELECT messageId FROM response_sources WHERE memoryId=?) AND id IN
    (SELECT replyId FROM chat_operations WHERE scope=?)`,
    m.id,
    m.projectId,
  )
  write(
    ctx,
    `UPDATE chat_operations SET payload='null',detail='相关记忆已更正或移除。',result=NULL,
    title=CASE WHEN instr(title,?)>0 THEN '相关操作' ELSE title END,
    state=CASE WHEN state='pending' THEN 'expired' ELSE state END
    WHERE (scope=? OR scope='today') AND
    (instr(payload,?)>0 OR instr(detail,?)>0 OR instr(title,?)>0 OR instr(result,?)>0 OR replyId IN (SELECT messageId FROM response_sources WHERE memoryId=?))`,
    m.text,
    m.projectId,
    m.id,
    m.text,
    m.text,
    m.text,
    m.id,
  )
  write(ctx, 'DELETE FROM chat_references WHERE scope=? OR instr(objects,?)>0', m.projectId, m.id)
  write(
    ctx,
    "UPDATE chat_operations SET state='expired',payload='null' WHERE scope=? AND state='pending'",
    m.projectId,
  )
  write(
    ctx,
    'DELETE FROM messages WHERE id IN (SELECT messageId FROM response_sources WHERE memoryId=?) AND NOT EXISTS (SELECT 1 FROM chat_operations WHERE replyId=messages.id)',
    m.id,
  )
  write(ctx, 'INSERT OR REPLACE INTO context_reset VALUES(?,?)', m.projectId, Date.now())
  forgetDerived(ctx, m.projectId)
}
export function forget(ctx: Space, key: string, log = true) {
  const m = one<Memory>(ctx, 'SELECT * FROM memories WHERE id=?', key)
  if (!m) return
  if (log)
    appendFileSync(
      join(ctx.dir, 'forgotten.jsonl'),
      JSON.stringify({ key, projectId: m.projectId, sourceId: m.sourceId, at: Date.now() }) + '\n',
      { mode: 0o600, flush: true },
    )
  tx(ctx, () => {
    write(ctx, 'INSERT OR IGNORE INTO forgotten VALUES(?,?)', key, Date.now())
    resetContext(ctx, m)
    if (m.sourceId) {
      write(
        ctx,
        'DELETE FROM suggestions WHERE issueId IN (SELECT id FROM issues WHERE sourceId=?)',
        m.sourceId,
      )
      write(
        ctx,
        'DELETE FROM issues WHERE sourceId=? AND NOT EXISTS(SELECT 1 FROM runs WHERE runs.issueId=issues.id)',
        m.sourceId,
      )
      write(ctx, 'DELETE FROM messages WHERE id=?', m.sourceId)
    }
    write(ctx, 'DELETE FROM memories WHERE id=?', key)
  })
}
export const saveMemory = (ctx: Space, v: z.infer<typeof memo>) =>
  tx(ctx, () => {
    lookup(ctx, 'projects', v.projectId)
    if (v.id) {
      const old = lookup<Memory>(ctx, 'memories', v.id)
      if (old.projectId !== v.projectId) fail('项目不匹配')
      if (old.text !== v.text) {
        if (old.kind !== 'summary') resetContext(ctx, old)
        if (old.sourceId) {
          write(
            ctx,
            'DELETE FROM suggestions WHERE issueId IN (SELECT id FROM issues WHERE sourceId=?)',
            old.sourceId,
          )
          // Only keep a generated issue in sync while neither field was edited independently.
          const previous = issueParts(old.text)
          const next = issueParts(v.text)
          const linked = all<{ id: string }>(
            ctx,
            `SELECT i.id FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id
             WHERE i.sourceId=? AND i.title=? AND coalesce(b.body,'')=?`,
            old.sourceId,
            previous.title,
            previous.body,
          )
          for (const issue of linked) {
            write(
              ctx,
              'UPDATE issues SET title=?,updatedAt=max(updatedAt+1,?) WHERE id=?',
              next.title,
              Date.now(),
              issue.id,
            )
            saveIssueText(ctx, issue.id, next)
          }
        }
      }
      write(ctx, 'INSERT INTO versions VALUES(?,?,?,?)', old.id, old.version, old.text, old.updatedAt)
      write(
        ctx,
        'UPDATE memories SET text=?,pinned=?,version=version+1,updatedAt=? WHERE id=?',
        v.text,
        Number(v.pinned),
        Date.now(),
        v.id,
      )
    } else
      write(
        ctx,
        'INSERT INTO memories VALUES(?,?,?,NULL,?,?,?,?,1)',
        randomUUID(),
        v.projectId,
        v.text,
        v.kind,
        Date.now(),
        Date.now(),
        Number(v.pinned),
      )
  })
