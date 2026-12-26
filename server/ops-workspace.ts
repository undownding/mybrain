import { issueRepair } from './repair-policy.ts'
import { z } from 'zod'
import { all, one, tx, write, settings } from './db.ts'
import { invalid } from './ext-policy.ts'
import { duplicateIssue, issueParts, issueText, todoInput, todoPatch } from './issue-details.ts'
import {
  insertIssue,
  mentionedProjects,
  memoConfirmation,
  projectPR,
  recordNote,
  saveTodayMemo,
  linkTodayMemo,
  type NoteKind,
} from './memos.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import type { Project, Issue, Suggestion } from './contracts.ts'
import {
  display,
  item,
  key,
  offset,
  project,
  projectScope,
  query,
  unchanged,
  version,
} from './ops-guard.ts'
import {
  forget,
  issuePatch,
  issueSchema,
  normalizeIssuePatch,
  memo,
  projectSchema,
  saveMemory,
  saveProject,
  updateIssue,
} from './workspace-actions.ts'

const pid = key.optional()
const short = z.string().trim().min(1).max(100)
const status = issueSchema.shape.status.unwrap()
const time = z.iso.datetime({ offset: true })
function projectVersion({ id, name, groupName, color, description }: Project) {
  return version({ id, name, groupName, color, description })
}
function byProject(c: OpContext, id?: string) {
  return projectScope(c, id) ?? ''
}
function date(c: OpContext, value: number) {
  return new Date(value).toLocaleString('zh-CN', {
    timeZone: settings(c.ctx).timezone,
    timeZoneName: 'longOffset',
    hourCycle: 'h23',
  })
}
function checkPR(c: OpContext, projectId: string, url?: string | null) {
  if (!url) return
  const slug = new URL(url).pathname.split('/').slice(1, 3).join('/')
  if (!one(c.ctx, 'SELECT 1 FROM repos WHERE projectId=? AND slug=? COLLATE NOCASE', projectId, slug))
    invalid('PR 必须属于这个项目已绑定的仓库。')
}
const statusName = {
  inbox: '收件箱',
  todo: '待办',
  doing: '进行中',
  review: '待验收',
  done: '已完成',
  blocked: '阻塞',
}
function issuePreview(c: OpContext, v: Pick<Issue, 'title' | 'status'> & Partial<Issue>, todoId?: string) {
  const headline = [
    v.title,
    statusName[v.status],
    v.dueAt != null ? '截止 ' + date(c, v.dueAt) : '',
    v.snoozeUntil != null ? '暂缓至 ' + date(c, v.snoozeUntil) : '',
    v.prUrl,
  ]
    .filter(Boolean)
    .join(' · ')
  const preview = [headline]
  if (v.body !== undefined) preview.push('正文：' + (v.body || '无'))
  const todos = todoId ? v.todos?.filter((t) => t.id === todoId) : v.todos
  if (todos)
    preview.push(
      (todoId ? '此条待办：' : '待办清单：') +
        (todos.length ? '\n' + todos.map((t) => (t.done ? '☑ ' : '☐ ') + t.title).join('\n') : '无'),
    )
  return preview.join('\n')
}

function visibleMemory(c: OpContext, id: string) {
  const m = item(c, 'memories', id)
  if (m.kind === 'summary' && m.text.startsWith('Codex · ') && !settings(c.ctx).codexSessions)
    invalid('Codex 会话整理已关闭，摘要仅可在本机查看。')
  return m
}
function original(c: OpContext, previous: boolean) {
  const source = previous
    ? c.scope === 'today'
      ? one<{ id: number; text: string }>(
          c.ctx,
          `SELECT u.id,u.text FROM today_messages u JOIN today_messages a ON a.replyTo=u.id
    WHERE a.id<? AND u.id>coalesce((SELECT max(id) FROM today_messages WHERE role='system'),0)
    AND a.action IS NOT 'local-review' ORDER BY a.id DESC LIMIT 1`,
          c.userId,
        )
      : one<{ id: string; text: string }>(
          c.ctx,
          `SELECT id,text FROM messages WHERE role='user' AND projectId=? AND rowid<(SELECT rowid FROM messages WHERE id=?)
    AND NOT EXISTS (SELECT 1 FROM project_unanswered WHERE messageId=messages.id)
    AND createdAt>=coalesce((SELECT at FROM context_reset WHERE projectId=?),0) ORDER BY rowid DESC LIMIT 1`,
          c.scope,
          c.userId,
          c.scope,
        )
    : { id: c.userId, text: c.text }
  if (!source) invalid('没有可引用的上一条消息。')
  const files = all<{ id: string; name: string; share: number }>(
    c.ctx,
    'SELECT id,name,share FROM chat_attachments WHERE ' +
      (c.scope === 'today' ? 'todayId' : 'messageId') +
      '=? ORDER BY rowid',
    source.id,
  )
  return { ...source, files }
}
function storeNote(
  c: OpContext,
  p: {
    projectId: string
    previous: boolean
    summary: string
    kind: NoteKind
    track: boolean
    baseline: string
  },
) {
  const target = project(c, p.projectId)
  const source = original(c, p.previous)
  unchanged([target.name, source], p.baseline)
  if (c.savedMemo) invalid('这条消息已经保存过备忘。')
  const existing =
    typeof source.id === 'number'
      ? one<{ id: string }>(
          c.ctx,
          'SELECT memoryId id FROM today_memos WHERE sourceId=? AND memoryId IS NOT NULL',
          source.id,
        )
      : one<{ id: string }>(c.ctx, 'SELECT id FROM memories WHERE sourceId=?', source.id)
  if (existing) invalid('该来源已有备忘，请先查询并更新原记录。')
  const prUrl = projectPR(c.ctx, target.id, source.text)
  const receipt =
    typeof source.id === 'number'
      ? saveTodayMemo(c.ctx, {
          project: target,
          sourceId: source.id,
          text: p.summary,
          kind: p.kind,
          track: p.track,
          prUrl,
        })
      : recordNote(c.ctx, target, source.id, p.summary, prUrl, p.track, p.kind)
  if (receipt.projectId !== target.id) invalid('该来源已归入另一项目，请先核对。')
  if (c.scope === 'today') {
    // Commit the receipt with the memory. During a model continuation a reset
    // or crash must not leave a successful write invisible to request retries.
    const reply = one<{ id: number }>(c.ctx, 'SELECT id FROM today_messages WHERE replyTo=?', c.userId)
    const replyId =
      reply?.id ??
      Number(
        write(
          c.ctx,
          "INSERT INTO today_messages(role,text,createdAt,mood,replyTo) VALUES('assistant',?,?,'happy',?)",
          memoConfirmation(receipt),
          Date.now(),
          c.userId,
        ).lastInsertRowid,
      )
    linkTodayMemo(c.ctx, replyId, Number(source.id), receipt)
  }
  c.savedMemo = receipt
  return receipt
}

export const workspaceTools: OpTool[] = [
  {
    name: 'list_projects',
    description: '查询项目、分组及仓库。用返回的真实项目和仓库 ID 操作，不猜 ID。',
    schema: z.object({ query, groupName: short.optional(), offset }),
    prepare(c, a) {
      const id = byProject(c)
      const rows = all<Project>(
        c.ctx,
        `SELECT * FROM projects WHERE (?='' OR id=?) AND (?='' OR groupName=?) AND instr(lower(name||' '||description),lower(?))>0 ORDER BY updatedAt DESC LIMIT 30 OFFSET ?`,
        id,
        id,
        a.groupName ?? '',
        a.groupName ?? '',
        a.query ?? '',
        a.offset ?? 0,
      )
      return {
        data: rows.map((p) => ({
          ...p,
          description: p.description.slice(0, 140),
          repos: all(c.ctx, "SELECT id,slug,path<>'' AS local FROM repos WHERE projectId=? LIMIT 10", p.id),
        })),
      }
    },
  },
  {
    name: 'create_project',
    description: '新建项目。确认名称、分组和说明。',
    schema: projectSchema.omit({ id: true }),
    prepare(c, a) {
      if (c.scope !== 'today') invalid('请在今日新建项目。')
      return { title: '新建项目 · ' + a.name, detail: a.groupName + '\n' + a.description, payload: a }
    },
    apply(c, p) {
      const { id } = saveProject(c.ctx, p)
      return { message: '已创建项目「' + p.name + '」。', projectId: id, name: p.name }
    },
  },
  {
    name: 'update_project',
    description: '更改项目名称、分组、说明或颜色。只填需要改动的字段。',
    schema: z.object({
      projectId: key,
      name: projectSchema.shape.name.optional(),
      description: projectSchema.shape.description.unwrap().optional(),
      groupName: projectSchema.shape.groupName.unwrap().optional(),
      color: projectSchema.shape.color.unwrap().optional(),
    }),
    prepare(c, { projectId, ...patch }) {
      const old = project(c, projectId),
        next = projectSchema.parse({ ...old, ...patch })
      if (projectVersion({ ...old, ...next }) === projectVersion(old)) invalid('项目没有变化。')
      return {
        title: '编辑项目 · ' + old.name,
        detail: [old, next]
          .map((v) => [v.name, v.groupName, v.color, v.description].join(' · '))
          .join('\n→ '),
        payload: { next, baseline: projectVersion(old) },
      }
    },
    apply(c, p) {
      if (projectVersion(project(c, p.next.id)) !== p.baseline) invalid('项目已变化，请重新预览。')
      saveProject(c.ctx, p.next)
      return '已更新项目 ' + p.next.name
    },
  },
  {
    name: 'group_projects',
    description: '批量调整项目分组。逐一指定项目和目标分组。',
    schema: z.object({
      items: z
        .array(z.object({ projectId: key, groupName: short }).strict())
        .min(1)
        .max(50),
    }),
    prepare(c, a: { items: { projectId: string; groupName: string }[] }) {
      if (new Set(a.items.map((i) => i.projectId)).size !== a.items.length) invalid('项目重复。')
      const items = a.items.map((i) => {
        const p = project(c, i.projectId)
        return { ...i, before: p.groupName, name: p.name }
      })
      return {
        title: '调整 ' + items.length + ' 个项目的分组',
        detail: items.map((i) => i.name + ' · ' + i.before + ' → ' + i.groupName).join('\n'),
        payload: items,
      }
    },
    apply(c, items) {
      return tx(c.ctx, () => {
        for (const i of items) {
          const old = project(c, i.projectId)
          if (i.before !== old.groupName || old.name !== i.name) invalid('分组已变化，请重新预览。')
          saveProject(c.ctx, { ...old, groupName: i.groupName })
          write(c.ctx, 'DELETE FROM discovery_groups WHERE projectId=?', old.id)
        }
        return '已更新 ' + items.length + ' 个项目的分组。'
      })
    },
  },
  {
    name: 'list_issues',
    description:
      '按标题、正文或待办查事项，含状态、截止时间、PR 和待办数。传 issueId 读取单条正文和待办（offset 分页，每页 25 条）。附件仅在本机界面查看。',
    schema: z.object({ projectId: pid, issueId: key.optional(), status: status.optional(), query, offset }),
    prepare(c, a) {
      const id = byProject(c, a.projectId)
      if (a.issueId) {
        const issue = item(c, 'issues', a.issueId)
        if (id && id !== issue.projectId) invalid('事项不属于此项目。')
        const { body, todos } = issueText(c.ctx, issue.id)
        const start = a.offset ?? 0
        return {
          data: [{ ...issue, body, todoCount: todos.length, todos: todos.slice(start, start + 25) }],
        }
      }
      return {
        data: all(
          c.ctx,
          `SELECT i.id,i.projectId,substr(i.title,1,400) title,i.status,i.prUrl,i.dueAt,i.snoozeUntil,i.updatedAt,m.id memoryId,
          (SELECT count(*) FROM issue_todos t WHERE t.issueId=i.id) todoCount,
          (SELECT count(*) FROM issue_todos t WHERE t.issueId=i.id AND NOT t.done) remaining
          FROM issues i LEFT JOIN memories m ON i.sourceId=m.sourceId LEFT JOIN issue_bodies b ON b.issueId=i.id
          WHERE (?='' OR i.projectId=?) AND (?='' OR i.status=?) AND (
            instr(lower(i.title||' '||coalesce(i.prUrl,'')||' '||coalesce(b.body,'')),lower(?))>0
            OR EXISTS(SELECT 1 FROM issue_todos t WHERE t.issueId=i.id AND instr(lower(t.title),lower(?))>0)
          ) ORDER BY i.updatedAt DESC LIMIT 20 OFFSET ?`,
          id,
          id,
          a.status ?? '',
          a.status ?? '',
          a.query ?? '',
          a.query ?? '',
          a.offset ?? 0,
        ),
      }
    },
  },
  {
    name: 'create_issue',
    description:
      '新建需跟进的事项。先查重。title 为简短的单行标题，body 为完整正文，prUrl 可关联项目仓库的 PR。todos 为正文外的待办清单，新增待办省略 id。截止时间传带时区的 ISO 时间。',
    schema: z.object({
      body: issueSchema.shape.body,
      todos: todoInput.optional(),
      projectId: key,
      title: issueSchema.shape.title,
      prUrl: issueSchema.shape.prUrl,
      status: status.optional(),
      dueAt: time.optional(),
    }),
    prepare(c, a) {
      const p = project(c, a.projectId),
        v = issueSchema.parse({ ...a, dueAt: a.dueAt ? Date.parse(a.dueAt) : null })
      checkPR(c, p.id, v.prUrl)
      return {
        title: '新建事项 · ' + p.name,
        detail: issuePreview(c, { ...v, ...issueParts(v.title, v.body) }),
        payload: { v, name: p.name },
      }
    },
    apply(c, { v: p, name }) {
      if (project(c, p.projectId).name !== name) invalid('项目名称已变化。')
      checkPR(c, p.projectId, p.prUrl)
      if (duplicateIssue(c.ctx, p.projectId, p.title)) invalid('同名事项已存在。')
      const issueId = insertIssue(c.ctx, p)
      issueRepair(c.ctx, issueId)
      return {
        message: '已在「' + name + '」创建事项。',
        issueId,
        projectId: p.projectId,
      }
    },
  },
  {
    name: 'update_issue',
    description:
      '更新原事项。省略字段保持原值。body 为正文。用 todo 的 todoId 和 done 勾选单条待办。todos 整体替换待办，先用 list_issues 读完整清单，保留已有 id，仅按要求删除。时间传有时区的 ISO，null 清除。',
    schema: issuePatch.omit({ id: true }).extend({
      issueId: key,
      dueAt: time.nullish(),
      snoozeUntil: time.nullish(),
      todo: todoPatch.omit({ id: true }).optional(),
      todos: todoInput.optional(),
    }),
    prepare(c, { issueId, todo, ...patch }) {
      const old = item(c, 'issues', issueId)
      const before = issueText(c.ctx, issueId)
      if (todo) {
        if (patch.todos) invalid('勾选单条待办时请勿同时替换清单。')
        if (!before.todos.some((t) => t.id === todo.todoId)) invalid('未找到此待办，请重新查询。')
        patch.todos = before.todos.map((t) => (t.id === todo.todoId ? { ...t, done: todo.done } : t))
      }
      for (const field of ['dueAt', 'snoozeUntil'])
        if (patch[field]) patch[field] = Date.parse(patch[field])
      const changes = normalizeIssuePatch(c.ctx, issuePatch.parse({ ...patch, id: issueId }))
      checkPR(c, old.projectId, changes.prUrl)
      const previous = {
        ...old,
        ...(changes.body !== undefined && { body: before.body }),
        ...(changes.todos && { todos: before.todos }),
      }
      const next = { ...previous, ...changes }
      if (version(next) === version(previous)) invalid('事项没有变化。')
      return {
        title: '更新事项 · ' + project(c, old.projectId).name,
        detail: issuePreview(c, previous, todo?.todoId) + '\n→ ' + issuePreview(c, next, todo?.todoId),
        payload: {
          changes,
          baseline: version([old, project(c, old.projectId).name, settings(c.ctx).timezone]),
        },
      }
    },
    apply(c, { changes, baseline }) {
      const old = item(c, 'issues', changes.id)
      unchanged([old, project(c, old.projectId).name, settings(c.ctx).timezone], baseline)
      checkPR(c, old.projectId, changes.prUrl)
      updateIssue(c.ctx, changes)
      if (changes.title !== undefined || changes.body !== undefined || changes.todos !== undefined)
        issueRepair(c.ctx, changes.id)
      return { issueId: old.id, message: '事项已更新', status: changes.status ?? old.status }
    },
  },
  {
    name: 'list_suggestions',
    description: '查询主动提醒与晨报依据，返回建议和事项 ID。',
    schema: z.object({ projectId: pid }),
    prepare(c, a) {
      const p = byProject(c, a.projectId)
      return {
        data: all(
          c.ctx,
          `SELECT id,projectId,issueId,substr(title,1,200) title,substr(detail,1,250) detail,substr(evidence,1,500) evidence,kind FROM suggestions WHERE state='active' AND (?='' OR projectId=?) ORDER BY createdAt DESC LIMIT 12`,
          p,
          p,
        ),
      }
    },
  },
  {
    name: 'dismiss_suggestion',
    description: '忽略此条建议。不会关闭关联事项。',
    schema: z.object({ id: key }),
    prepare(c, a) {
      const s = one<Suggestion>(c.ctx, "SELECT * FROM suggestions WHERE id=? AND state='active'", a.id)
      if (!s) invalid('该建议已失效。')
      project(c, s.projectId)
      return {
        title: '忽略建议',
        detail: s.title + '\n' + s.detail,
        payload: { id: s.id, baseline: version(s) },
      }
    },
    apply(c, p) {
      unchanged(one(c.ctx, 'SELECT * FROM suggestions WHERE id=?', p.id) ?? null, p.baseline)
      write(c.ctx, "UPDATE suggestions SET state='dismissed' WHERE id=?", p.id)
      return '已忽略建议。'
    },
  },
  {
    name: 'search_memories',
    description: '搜索长期记忆、备忘、决策、进度及来源。可以按项目、日期或关键词过滤，含已完成事项。',
    schema: z.object({
      projectId: pid,
      query,
      offset,
      since: time.optional(),
      until: time.optional(),
      kind: memo.shape.kind.unwrap().optional(),
    }),
    prepare(c, a) {
      const id = byProject(c, a.projectId)
      return {
        data: all(
          c.ctx,
          `SELECT m.id,m.projectId,m.kind,substr(m.text,1,450) text,m.pinned,m.updatedAt,i.id issueId,i.status,i.prUrl
 FROM memories m LEFT JOIN issues i ON m.sourceId=i.sourceId WHERE (?='' OR m.projectId=?) AND (? OR m.kind<>'summary' OR m.text NOT LIKE 'Codex · %') AND m.updatedAt BETWEEN ? AND ? AND (?='' OR m.kind=?) AND instr(lower(m.text),lower(?))>0 ORDER BY m.pinned DESC,m.updatedAt DESC LIMIT 18 OFFSET ?`,
          id,
          id,
          Number(!!settings(c.ctx).codexSessions),
          a.since ? Date.parse(a.since) : 0,
          a.until ? Date.parse(a.until) : Date.now(),
          a.kind ?? '',
          a.kind ?? '',
          a.query ?? '',
          a.offset ?? 0,
        ),
      }
    },
  },
  {
    name: 'get_memory',
    description: '读取一条记忆、用户原话、关联事项和附件元数据。本地附件只在界面查看。',
    schema: z.object({ memoryId: key }),
    prepare(c, a) {
      const m = visibleMemory(c, a.memoryId)
      return {
        data: {
          ...m,
          text: m.text.slice(0, 9000),
          source:
            m.sourceId &&
            one(
              c.ctx,
              'SELECT substr(text,1,6000) text,createdAt FROM messages WHERE id=? AND projectId=?',
              m.sourceId,
              m.projectId,
            ),
          files:
            m.sourceId &&
            all(
              c.ctx,
              'SELECT id,name,size,kind,share FROM chat_attachments WHERE share=1 AND messageId=?',
              m.sourceId,
            ),
          issue:
            m.sourceId &&
            one(c.ctx, 'SELECT id,status,prUrl,dueAt FROM issues WHERE sourceId=?', m.sourceId),
        },
      }
    },
  },
  {
    name: 'save_memo',
    description:
      '记录用户明确的备忘或项目进展。必须提供用户原文连续引用 quote、原文摘录 summary、项目。改写需确认。事实或已完成的进度 track=false，只有需跟进的才 true。previous 仅用户明确要求记录上一条时使用。',
    schema: z.object({
      projectId: key,
      quote: z.string().trim().min(2).max(2000),
      summary: z.string().trim().min(1).max(1000),
      kind: z.enum(['note', 'decision', 'fact']),
      track: z.boolean(),
      previous: z.boolean().optional(),
    }),
    prepare(c, a) {
      const p = project(c, a.projectId),
        source = original(c, !!a.previous)
      if (!source.text.includes(a.quote)) invalid('引用与用户原话不匹配。')
      const payload = { ...a, previous: !!a.previous, baseline: version([p.name, source]) }
      const matches = mentionedProjects(c.ctx, source.text)
      const locked =
        matches.length === 1 ? matches[0].id === p.id : matches.length === 0 && c.scope === p.id
      const literal = (s: string) => s.trim().replace(/[。！？!?.,，、；;]+$/u, '')
      const originalText = literal(a.summary)
      const grounded = originalText.length >= 2 && a.quote.includes(originalText)
      if (!a.previous && locked && grounded && !c.savedMemo) {
        const data = tx(c.ctx, () => storeNote(c, payload))
        return { data: { ...data, state: 'applied' } }
      }
      if (c.savedMemo) invalid('本轮已记录备忘。')
      return {
        title: '保存备忘 · ' + p.name,
        detail:
          a.summary +
          '\n原话 · ' +
          source.text +
          '\n' +
          source.files.map((f) => f.name).join('、') +
          (a.track ? '\n同时加入收件箱' : ''),
        payload,
      }
    },
    apply(c, p) {
      return tx(c.ctx, () => {
        const receipt = storeNote(c, p)
        return { ...receipt, message: memoConfirmation(receipt) }
      })
    },
  },
  {
    name: 'update_memory',
    description: '更正或置顶记忆。保留版本，原话不变。',
    schema: z.object({ memoryId: key, text: memo.shape.text.optional(), pinned: z.boolean().optional() }),
    prepare(c, a) {
      const m = visibleMemory(c, a.memoryId)
      const next = memo.parse({ ...m, pinned: a.pinned ?? !!m.pinned, text: a.text ?? m.text })
      if (next.text === m.text && next.pinned === !!m.pinned) invalid('记忆内容和置顶状态没有变化。')
      return {
        title: '编辑备忘 · ' + project(c, m.projectId).name,
        detail: m.text + '\n→ ' + next.text + '\n置顶 · ' + (next.pinned ? '是' : '否'),
        payload: { next, baseline: version([m, project(c, m.projectId).name]) },
      }
    },
    apply(c, p) {
      const m = visibleMemory(c, p.next.id)
      unchanged([m, project(c, m.projectId).name], p.baseline)
      saveMemory(c.ctx, p.next)
      return '已更新记忆。'
    },
  },
  {
    name: 'forget_memory',
    description: '遗忘指定记忆。必须明确指定，显示删除影响。',
    schema: z.object({ memoryId: key }),
    prepare(c, a) {
      const m = visibleMemory(c, a.memoryId)
      return {
        title: '遗忘记忆 · ' + project(c, m.projectId).name,
        detail:
          display(m.text) +
          '\n将删除记忆、项目来源及其附件、未派工的关联事项和衍生摘要。今日原对话和已有执行记录保留。',
        payload: { id: m.id, baseline: version([m, project(c, m.projectId).name]) },
      }
    },
    apply(c, p) {
      const m = visibleMemory(c, p.id)
      unchanged([m, project(c, m.projectId).name], p.baseline)
      forget(c.ctx, p.id)
      return '已遗忘该条记忆。'
    },
  },
]
