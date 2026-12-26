import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { all, one, tx, write } from './db.ts'
import type { ChatAttachment, Issue, IssueTodo, Space } from './contracts.ts'
import type { PreparedAttachment } from './chat-attachments.ts'
import { maxAttachments, maxAttachmentBytes } from './chat-limits.ts'
import { invalid } from './ext-policy.ts'
import { recordTitle } from './record-title.ts'

// An explicit title/body pair belongs to the author. Only split inputs where
// the entire request was supplied as the title, as in memo and task capture.
export function issueParts(title: string, body = '') {
  if (body) return { title, body }
  const label = recordTitle(title)
  return { title: label, body: label === title ? '' : title }
}

// Different requests can share an abbreviated heading. Compare the original
// request too, retaining the existing same-title rule for explicit headings.
export function duplicateIssue(ctx: Space, projectId: string, title: string, includeDone = false) {
  return one(
    ctx,
    `SELECT 1 FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id
     WHERE i.projectId=? AND (? OR i.status<>'done') AND (i.title=? OR (i.title=? AND b.body=?))`,
    projectId,
    Number(includeDone),
    title,
    recordTitle(title),
    title,
  )
}

// Keep tool arguments stable through duplicate-call detection. Allocate IDs
// only when normalizing the edit that will be stored or confirmed.
export const todoInput = z
  .array(
    z.strictObject({
      id: z.string().uuid().optional(),
      title: z.string().trim().min(1).max(200),
      done: z.boolean().default(false),
    }),
  )
  .max(100)
  .refine((items) => {
    const ids = items.flatMap(({ id }) => (id ? [id] : []))
    return new Set(ids).size === ids.length
  })
const todos = todoInput.transform((items) =>
  items.map(({ id, title, done }) => ({ id: id ?? randomUUID(), title, done })),
)
export const issueFields = {
  body: z.string().max(10_000).optional(),
  todos: todos.optional(),
}

type TodoRow = Omit<IssueTodo, 'done'> & { done: number; issueId: string }
const todo = ({ id, title, done }: TodoRow): IssueTodo => ({ id, title, done: !!done })

// The owner sees file metadata in the workbench; the agent only gets issue
// text when it explicitly asks. The BLOBs are never joined into a snapshot.
export function issuesWithDetails(ctx: Space): Issue[] {
  const issues = all<Issue>(
    ctx,
    `SELECT i.*,coalesce(b.body,'') body FROM issues i
    LEFT JOIN issue_bodies b ON b.issueId=i.id ORDER BY i.updatedAt DESC`,
  )
  const lists = Map.groupBy(
    all<TodoRow>(ctx, 'SELECT issueId,id,title,done FROM issue_todos ORDER BY issueId,position'),
    (r) => r.issueId,
  )
  const files = Map.groupBy(
    all<ChatAttachment & { issueId: string }>(
      ctx,
      'SELECT issueId,id,name,mime,size,kind,truncated FROM issue_attachments ORDER BY rowid',
    ),
    (r) => r.issueId,
  )
  return issues.map((i) => ({
    ...i,
    todos: (lists.get(i.id) ?? []).map(todo),
    attachments: (files.get(i.id) ?? []).map(({ issueId, ...f }) => ({ ...f, truncated: !!f.truncated })),
  }))
}

export function issueText(ctx: Space, id: string) {
  return {
    body: one<{ body: string }>(ctx, 'SELECT body FROM issue_bodies WHERE issueId=?', id)?.body ?? '',
    todos: all<TodoRow>(
      ctx,
      'SELECT issueId,id,title,done FROM issue_todos WHERE issueId=? ORDER BY position',
      id,
    ).map(todo),
  }
}

// Each change runs inside the transaction inserting or updating its parent.
// Omitted fields are untouched; an empty array or body explicitly clears it.
export function saveIssueText(ctx: Space, id: string, { body, todos }: Pick<Issue, 'body' | 'todos'>) {
  if (body !== undefined) {
    if (body) write(ctx, 'INSERT OR REPLACE INTO issue_bodies VALUES(?,?)', id, body)
    else write(ctx, 'DELETE FROM issue_bodies WHERE issueId=?', id)
  }
  if (todos) {
    write(ctx, 'DELETE FROM issue_todos WHERE issueId=?', id)
    for (const [position, t] of todos.entries())
      write(ctx, 'INSERT INTO issue_todos VALUES(?,?,?,?,?)', id, t.id, t.title, Number(t.done), position)
  }
}

export const todoPatch = z.strictObject({
  id: z.string().min(1).max(128),
  todoId: z.string().uuid(),
  done: z.boolean(),
})
export function toggleTodo(ctx: Space, { id, todoId, done }: z.infer<typeof todoPatch>) {
  return tx(ctx, () => {
    const current = one<{ done: number; updatedAt: number }>(
      ctx,
      'SELECT t.done,i.updatedAt FROM issue_todos t JOIN issues i ON i.id=t.issueId WHERE t.issueId=? AND t.id=?',
      id,
      todoId,
    )
    if (!current) invalid('待办已移除，请刷新后重试。', 404)
    if (!!current.done === done) return { ok: true, updatedAt: current.updatedAt }
    const updatedAt = Math.max(Date.now(), current.updatedAt + 1)
    write(ctx, 'UPDATE issue_todos SET done=? WHERE issueId=? AND id=?', +done, id, todoId)
    write(ctx, 'UPDATE issues SET updatedAt=? WHERE id=?', updatedAt, id)
    return { ok: true, updatedAt }
  })
}

// Attachments on issues are local only, including after an edit or restore.
// They deliberately have no chat owner, extracted prompt or share flag.
export function editIssueFiles(ctx: Space, id: string, files: PreparedAttachment[], remove: string[] = []) {
  if (!remove.length && !files.length) return
  for (const file of remove)
    if (!write(ctx, 'DELETE FROM issue_attachments WHERE issueId=? AND id=?', id, file).changes)
      invalid('事项附件已变更，请刷新后重试。', 409)
  const kept = one<{ count: number; size: number }>(
    ctx,
    'SELECT count(*) count,coalesce(sum(size),0) size FROM issue_attachments WHERE issueId=?',
    id,
  )!
  if (
    kept.count + files.length > maxAttachments ||
    kept.size + files.reduce((n, f) => n + f.size, 0) > maxAttachmentBytes
  )
    invalid('每个事项最多 6 个附件，合计不超过 16 MiB。', 413)
  for (const f of files)
    write(
      ctx,
      'INSERT INTO issue_attachments VALUES(?,?,?,?,?,?,?,?,?,?)',
      f.id,
      id,
      f.name,
      f.mime,
      f.size,
      f.kind,
      +f.truncated,
      f.thumb,
      f.preview,
      f.original,
    )
}
