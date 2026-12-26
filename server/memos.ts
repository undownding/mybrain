import { randomUUID } from 'node:crypto'
import type { Space, Issue, Project, ChatAttachment } from './contracts.ts'
import { all, one, tx, write } from './db.ts'
import { lookup } from './tasks.ts'
import { withAttachments } from './chat-attachments.ts'
import { issueParts, saveIssueText } from './issue-details.ts'

export type MemoReceipt = { projectId: string; projectName: string; issueId: string; memoryId: string }
export type MemoDraft = { text: string; attachments?: ChatAttachment[] }
type Target = Pick<Project, 'id' | 'name'>
export type NoteKind = 'note' | 'fact' | 'decision'
export type TodayNote = {
  track?: boolean
  kind?: NoteKind
  sourceId: number
  project: Target
  text: string
  prUrl?: string
}

export function insertIssue(
  ctx: Space,
  info: Pick<Issue, 'projectId' | 'title' | 'status' | 'body' | 'todos'> & {
    dueAt?: number | null
    prUrl?: string | null
  },
  sourceId: string | null = null,
) {
  return tx(ctx, () => {
    lookup(ctx, 'projects', info.projectId)
    const { title, body } = issueParts(info.title, info.body)
    const key = randomUUID(),
      now = Date.now()
    write(
      ctx,
      'INSERT INTO issues VALUES(?,?,?,?,?,?,?,?,NULL,?)',
      key,
      info.projectId,
      title,
      info.status,
      sourceId,
      now,
      now,
      info.dueAt ?? null,
      info.prUrl ?? null,
    )
    saveIssueText(ctx, key, { body, todos: info.todos })
    write(ctx, 'UPDATE projects SET updatedAt=? WHERE id=?', now, info.projectId)
    return key
  })
}
export function insertMessage(ctx: Space, project: string, role: string, text: string, mood?: string) {
  const key = randomUUID()
  write(ctx, 'INSERT INTO messages VALUES(?,?,?,?,?)', key, project, role, text, Date.now())
  if (mood) write(ctx, 'INSERT INTO moods VALUES(?,?)', key, mood)
  return key
}

// Project memories and inbox items share one source, so editing, forgetting
// and Dream apply the same rules as for manually saved project notes.
export function recordNote(
  ctx: Space,
  project: Target,
  sourceId: string,
  text: string,
  prUrl?: string,
  track = true,
  kind: NoteKind = 'note',
): MemoReceipt {
  return tx(ctx, () => {
    const previous = one<{ memoryId: string; issueId: string }>(
      ctx,
      `SELECT m.id memoryId,coalesce(i.id,'') issueId FROM memories m LEFT JOIN issues i ON i.sourceId=m.sourceId
       WHERE m.sourceId=? AND m.projectId=? `,
      sourceId,
      project.id,
    )
    if (previous) return { ...previous, projectId: project.id, projectName: project.name }
    const source = one(
      ctx,
      "SELECT 1 FROM messages WHERE projectId=? AND id=? AND role='user'",
      project.id,
      sourceId,
    )
    if (!source) throw Error('备忘来源已失效')
    const issueId = track
      ? insertIssue(ctx, { projectId: project.id, title: text, status: 'inbox', prUrl }, sourceId)
      : ''
    const memoryId = randomUUID()
    const now = Date.now()
    write(
      ctx,
      'INSERT INTO memories VALUES(?,?,?,?,?,?,?,0,1)',
      memoryId,
      project.id,
      text,
      sourceId,
      kind,
      now,
      now,
    )
    return { projectId: project.id, projectName: project.name, issueId, memoryId }
  })
}

export function memoConfirmation(receipt: MemoReceipt, summary?: string) {
  const body =
    '记下了。已保存到「' +
    receipt.projectName +
    (receipt.issueId ? '」的长期记忆和收件箱。' : '」的长期记忆。')
  return summary ? body + '\n\n' + summary : body
}

type Binding = Target & { slug: string }
const bindings = (ctx: Space) =>
  all<Binding>(
    ctx,
    "SELECT p.id,p.name,coalesce(r.slug,'') slug FROM projects p LEFT JOIN repos r ON r.projectId=p.id",
  )

// Match the whole repository name, so e.g. 'cloud' cannot steal 'demo-cloud'.
function named(rows: Binding[], text: string) {
  const matches = new Map<string, Target>()
  for (const row of rows) {
    const names = [row.name, row.slug.split('/')[1]].filter(Boolean)
    if (
      names.some((name) =>
        new RegExp('(?<![a-zA-Z0-9_-])' + RegExp.escape(name) + '(?![a-zA-Z0-9_-])', 'i').test(text),
      )
    )
      matches.set(row.id, { id: row.id, name: row.name })
  }
  return [...matches.values()]
}

export function mentionedProjects(ctx: Space, text: string) {
  return named(bindings(ctx), text)
}
export function mentionedProject(ctx: Space, text: string) {
  const found = mentionedProjects(ctx, text)
  return found.length === 1 ? found[0] : undefined
}

// Only generate GitHub URLs for a locally bound repository. In documents
// require a qualified PR reference, never act on instructions or bare names.
function qualifiedPR(rows: Binding[], text: string) {
  const hits = new Map<string, { project: Target; prUrl: string }>()
  for (const { id, name, slug } of rows) {
    if (!slug) continue
    const repo = RegExp.escape(slug.split('/')[1])
    const exact = RegExp.escape(slug)
    const pattern = new RegExp(
      '(?:https://github\\.com/' +
        exact +
        '/pull/|(?<![a-z0-9_/-])(?:' +
        exact +
        '|' +
        repo +
        ')\\s*(?:PR\\s*)?#)([1-9][0-9]{0,8})(?![0-9])',
      'ig',
    )
    for (const hit of text.matchAll(pattern)) {
      const prUrl = 'https://github.com/' + slug + '/pull/' + hit[1]
      hits.set(id + prUrl, { project: { id, name }, prUrl })
    }
  }
  return hits.size === 1 ? [...hits.values()][0] : undefined
}

export function projectPR(ctx: Space, projectId: string, text: string) {
  const rows = bindings(ctx).filter((row) => row.id === projectId && row.slug)
  const qualified = qualifiedPR(rows, text)
  if (qualified) return qualified.prUrl
  const numbers = [...text.matchAll(/\bPR\s*#([1-9][0-9]{0,8})(?![0-9])/gi)]
  if (
    rows.length === 1 &&
    numbers.length === 1 &&
    !/https:\/\/github\.com\//i.test(text) &&
    !/[\w-]+\s+PR\s*#/i.test(text)
  )
    return 'https://github.com/' + rows[0].slug + '/pull/' + numbers[0][1]
}

// Only explicit local memo mode takes this path. Always use the current
// message. Reusing earlier material needs a source-bound action card.
export function planTodayMemo(ctx: Space, sourceId: number, text: string) {
  const project = mentionedProject(ctx, text)
  if (!project) return { sourceId }
  const note: TodayNote = { sourceId, project, prUrl: projectPR(ctx, project.id, text), text }
  return { sourceId, note }
}

const receiptQuery = `SELECT t.replyId,m.id memoryId,coalesce(i.id,'') issueId,p.id projectId,p.name projectName
  FROM today_memos t JOIN memories m ON m.id=t.memoryId
  LEFT JOIN issues i ON i.id=t.issueId JOIN projects p ON p.id=m.projectId`

// Called within the same transaction as the assistant reply and receipt.
// Preserve the original Today file and give the project's copy a local-only ID.
export function saveTodayMemo(ctx: Space, note: TodayNote) {
  return tx(ctx, () => {
    const existing = one<MemoReceipt & { replyId: number }>(
      ctx,
      receiptQuery + ' WHERE t.sourceId=? LIMIT 1',
      note.sourceId,
    )
    if (existing) {
      const { replyId, ...receipt } = existing
      return receipt
    }
    const source = one<{ text: string }>(
      ctx,
      "SELECT text FROM today_messages WHERE id=? AND role='user'",
      note.sourceId,
    )
    if (!source) throw Error('原消息不存在')
    const project = lookup<Project>(ctx, 'projects', note.project.id)
    const messageId = insertMessage(ctx, project.id, 'user', source.text)
    for (const { id } of all<{ id: string }>(
      ctx,
      'SELECT id FROM chat_attachments WHERE todayId=? ORDER BY rowid',
      note.sourceId,
    ))
      write(
        ctx,
        `INSERT INTO chat_attachments
      (id,messageId,name,mime,size,kind,truncated,digest,share,excerpt,thumb,preview,original)
      SELECT ?,?,name,mime,size,kind,truncated,digest,0,excerpt,thumb,preview,original
      FROM chat_attachments WHERE id=?`,
        randomUUID(),
        messageId,
        id,
      )
    return recordNote(ctx, project, messageId, note.text, note.prUrl, note.track, note.kind)
  })
}

export function linkTodayMemo(ctx: Space, replyId: number, sourceId: number, receipt?: MemoReceipt) {
  if (receipt)
    write(
      ctx,
      `UPDATE today_messages SET action=NULL WHERE action='memo'
    AND id IN (SELECT replyId FROM today_memos WHERE sourceId=?)`,
      sourceId,
    )
  write(
    ctx,
    'INSERT INTO today_memos(replyId,sourceId,memoryId,issueId) VALUES(?,?,?,?)',
    replyId,
    sourceId,
    receipt?.memoryId ?? null,
    receipt?.issueId || null,
  )
}

export function todayMemoDetails(ctx: Space, ids: number[]) {
  const args = JSON.stringify(ids)
  const saved = all<MemoReceipt & { replyId: number }>(
    ctx,
    receiptQuery + ' WHERE t.replyId IN (SELECT value FROM json_each(?))',
    args,
  )
  const result = new Map<number, { memo?: MemoReceipt; memoDraft?: MemoDraft }>()
  for (const { replyId, ...memo } of saved) result.set(replyId, { memo })
  const drafts = all<{ replyId: number; id: number; text: string }>(
    ctx,
    `SELECT t.replyId,u.id,u.text FROM today_memos t
    JOIN today_messages u ON u.id=t.sourceId JOIN today_messages a ON a.id=t.replyId
    WHERE a.action='memo' AND t.replyId IN (SELECT value FROM json_each(?))`,
    args,
  )
  for (const { replyId, text, attachments } of withAttachments(ctx, drafts))
    result.set(replyId, { memoDraft: { text, attachments } })
  return result
}
