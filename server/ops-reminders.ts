import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type webpush from 'web-push'
import type { Space } from './contracts.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { all, one, settings, tx, write } from './db.ts'
import { invalid } from './ext-policy.ts'
import { assertNoCredential, hasCredential } from './chat-safety.ts'
import { initializePush, notifyDevice } from './evidence-push.ts'

const initialized = new WeakSet<Space>()
export function initializeReminders(ctx: Space) {
  if (initialized.has(ctx)) return
  initializePush(ctx)
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS reminders(
      id TEXT PRIMARY KEY, projectId TEXT REFERENCES projects(id) ON DELETE CASCADE,
      issueId TEXT REFERENCES issues(id) ON DELETE CASCADE, text TEXT NOT NULL, at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('scheduled','delivered','cancelled')),
      version INTEGER NOT NULL,createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      messageId INTEGER UNIQUE REFERENCES today_messages(id) ON DELETE SET NULL,
      CHECK(issueId IS NULL OR projectId IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS reminders_due ON reminders(state,at);
    CREATE TABLE IF NOT EXISTS reminder_outbox(
      reminderId TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL REFERENCES push_devices(endpoint) ON DELETE CASCADE,
      state TEXT NOT NULL, available INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(reminderId,endpoint)
    );
    CREATE INDEX IF NOT EXISTS reminder_push_due ON reminder_outbox(state,available);
  `)
  if (!ctx.db.isTransaction) initialized.add(ctx)
}

type Reminder = {
  id: string
  projectId: string | null
  issueId: string | null
  text: string
  at: number
  state: 'scheduled' | 'delivered' | 'cancelled'
  version: number
}
const relation = z.string().min(1).max(128).nullish()
const when = z
  .string()
  .min(17)
  .max(35)
  .describe('ISO 8601 时间，带日期及明确的 UTC 偏移量或 Z，例如 2026-12-28T09:00:00+08:00')
const create = z.strictObject({
  text: z.string().trim().min(1).max(500),
  at: when,
  projectId: relation,
  issueId: relation,
})
const list = z.strictObject({
  projectId: relation,
  issueId: relation,
  state: z.enum(['scheduled', 'delivered', 'cancelled', 'all']).nullish(),
  query: z.string().trim().max(100).nullish(),
  offset: z.number().int().nonnegative().max(1000000).nullish(),
})
const reminderId = z.string().uuid()
const reschedule = z.strictObject({ reminderId, at: when })
const cancel = z.strictObject({ reminderId })

const iso = z.union([
  z.iso.datetime({ offset: true, precision: -1 }),
  z.iso.datetime({ offset: true, precision: 0 }),
  z.iso.datetime({ offset: true, precision: 3 }),
])
function time(value: string, now: number) {
  const at = Date.parse(value)
  if (
    !iso.safeParse(value).success ||
    !Number.isSafeInteger(at) ||
    !/(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.test(value)
  )
    invalid('请提供带日期和时区偏移的准确时间。')
  if (at <= now) invalid('提醒时间已过，请选择未来时间。', 409)
  return at
}

function display(at: number, zone: string) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(at)
  const { year, month, day, hour, minute, second, timeZoneName } = Object.fromEntries(
    parts.map((p) => [p.type, p.value]),
  )
  const subsecond = at % 1000 ? '.' + String(at % 1000).padStart(3, '0') : ''
  return `${year}-${month}-${day} ${hour}:${minute}:${second}${subsecond} ${timeZoneName}`
}

function safeLabel(value: string) {
  return hasCredential(value)
    ? '（内容已隐藏）'
    : value.replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 100)
}

type Target = { projectId?: string | null; issueId?: string | null }
function target(c: OpContext, request: Target) {
  const scope = c.replyProjectId ?? c.scope
  const issueId = request.issueId ?? null
  const issue = issueId
    ? one<{ projectId: string; title: string }>(
        c.ctx,
        "SELECT projectId,title FROM issues WHERE id=? AND (?='today' OR projectId=?)",
        issueId,
        scope,
        scope,
      )
    : undefined
  if (issueId && !issue) invalid('找不到要提醒的事项。', 404)
  const projectId = request.projectId ?? issue?.projectId ?? (scope === 'today' ? null : scope)
  if ((scope !== 'today' && projectId !== scope) || (issue && issue.projectId !== projectId))
    invalid('请核对提醒的项目和事项归属。', 403)
  const project = projectId
    ? one<{ name: string }>(c.ctx, 'SELECT name FROM projects WHERE id=?', projectId)
    : undefined
  if (projectId && !project) invalid('找不到要提醒的项目。', 404)
  const label = project
    ? '项目「' + safeLabel(project.name) + '」' + (issue ? ' · ' + safeLabel(issue.title) : '')
    : '全局提醒'
  const zone = settings(c.ctx).timezone
  return { projectId, issueId, label, zone }
}

// Only server-side plans carry ids, versions and display labels. Re-check
// them when the user confirms, including the active project and time zone.
function plan(c: OpContext, args: z.infer<typeof create>) {
  const text = args.text.trim()
  assertNoCredential(text)
  if (/[\u202a-\u202e\u2066-\u2069]/.test(text)) invalid('请移除提醒中的方向控制字符。')
  const at = time(args.at, c.now)
  const binding = target(c, args)
  const detail = [
    binding.label,
    display(at, binding.zone) + ' · ' + binding.zone,
    text,
    '到时写入「今日」，向已订阅设备推送不含详情的提示。',
  ].join('\n')
  return { title: '创建单次提醒', detail, payload: { args, binding } }
}

function add(c: OpContext, payload: ReturnType<typeof plan>['payload']) {
  initializeReminders(c.ctx)
  return tx(c.ctx, () => {
    const { args, binding } = payload
    const current = plan(c, args).payload.binding
    if (
      current.label !== binding.label ||
      current.zone !== binding.zone ||
      current.issueId !== binding.issueId ||
      current.projectId !== binding.projectId
    )
      invalid('提醒的项目、事项或时区已变化，请重新确认。', 409)
    const at = time(args.at, c.now)
    write(
      c.ctx,
      `INSERT INTO reminders (id,projectId,issueId,text,at,state,version,createdAt,updatedAt)
      VALUES (?,?,?,?,?,'scheduled',1,?,?)`,
      randomUUID(),
      current.projectId,
      current.issueId,
      args.text.trim(),
      at,
      c.now,
      c.now,
    )
    return '提醒已设置 · ' + display(at, current.zone)
  })
}

function find(c: OpContext, args: z.infer<typeof list>) {
  initializeReminders(c.ctx)
  const { projectId, issueId, zone } = target(c, args)
  const state = args.state ?? 'scheduled'
  const offset = args.offset ?? 0
  const rows = all<Reminder>(
    c.ctx,
    `
    SELECT id,projectId,issueId,text,state,at FROM reminders
    WHERE (? IS NULL OR projectId=?) AND (? IS NULL OR issueId=?) AND (?='all' OR state=?)
      AND instr(lower(text),lower(?))>0
    ORDER BY CASE WHEN state='scheduled' THEN at ELSE -at END,id LIMIT 21 OFFSET ?`,
    projectId,
    projectId,
    issueId,
    issueId,
    state,
    state,
    args.query ?? '',
    offset,
  )
  return {
    data: {
      timezone: zone,
      now: display(c.now, zone),
      reminders: rows
        .slice(0, 20)
        .map((r) => ({ ...r, at: new Date(r.at).toISOString(), local: display(r.at, zone) })),
      nextOffset: rows.length > 20 ? offset + 20 : null,
    },
  }
}

function change(c: OpContext, args: z.infer<typeof cancel> | z.infer<typeof reschedule>) {
  initializeReminders(c.ctx)
  const row = one<Reminder>(c.ctx, 'SELECT * FROM reminders WHERE id=?', args.reminderId)
  const scope = c.replyProjectId ?? c.scope
  if (!row || (scope !== 'today' && row.projectId !== scope)) invalid('在当前范围找不到该提醒。', 404)
  if (row.state !== 'scheduled' || row.at <= c.now) invalid('该提醒已到期或已取消。', 409)
  const binding = target(c, row)
  const at = 'at' in args ? time(args.at, c.now) : null
  if (at === row.at) invalid('提醒时间没有变化。')
  const date = display(row.at, binding.zone) + (at === null ? '' : ' → ' + display(at, binding.zone))
  return {
    title: at === null ? '取消单次提醒' : '修改提醒时间',
    detail: [binding.label, date + ' · ' + binding.zone, row.text].join('\n'),
    payload: { args, version: row.version, binding, at },
  }
}
function update(c: OpContext, payload: ReturnType<typeof change>['payload']) {
  return tx(c.ctx, () => {
    const { args, version, binding, at } = payload
    const current = change(c, args).payload
    if (
      current.version !== version ||
      binding.projectId !== current.binding.projectId ||
      binding.issueId !== current.binding.issueId ||
      binding.label !== current.binding.label ||
      binding.zone !== current.binding.zone ||
      current.at !== at
    )
      invalid('提醒或时区已变化，请重新确认。', 409)
    if (
      !write(
        c.ctx,
        `UPDATE reminders SET at=coalesce(?,at),state=?,version=version+1,updatedAt=?
      WHERE id=? AND version=? AND state='scheduled'`,
        at,
        at === null ? 'cancelled' : 'scheduled',
        c.now,
        args.reminderId,
        version,
      ).changes
    )
      invalid('提醒已变化，请重新确认。', 409)
    return at === null ? '已取消提醒。' : '已改期 · ' + display(at, binding.zone)
  })
}

export const reminderTools: OpTool[] = [
  {
    name: 'list_reminders',
    description:
      '按项目、事项、关键词查询单次提醒，返回工作台时区、当前时间及提醒 ID。默认查待触发，翻页使用 nextOffset。',
    schema: list,
    prepare: find,
  },
  {
    name: 'create_reminder',
    description:
      '提出单次提醒。仅在用户明确要求时设置，关联已有项目或事项，今日都留空为全局。at 用带 UTC 偏移的 ISO 时间，按工作台时区计算，时间不明确先询问。用户确认后生效。',
    schema: create,
    prepare: plan,
    apply: add,
  },
  {
    name: 'reschedule_reminder',
    description: '先查询提醒，按提醒 ID 提出改期。at 必须带 UTC 偏移，需用户确认。',
    schema: reschedule,
    prepare: change,
    apply: update,
  },
  {
    name: 'cancel_reminder',
    description: '先查询提醒，按提醒 ID 提出取消单次提醒，需用户确认。',
    schema: cancel,
    prepare: change,
    apply: update,
  },
]

// Delivery to Today and the queue snapshot commit as one unit. No model
// request, no dependency on the digest window and no network inside the lock.
export function publishDueReminders(ctx: Space, now = Date.now()) {
  initializeReminders(ctx)
  if (!one(ctx, "SELECT 1 FROM reminders WHERE state='scheduled' AND at<=? LIMIT 1", now)) return 0
  return tx(ctx, () => {
    const rows = all<Reminder & { project: string | null }>(
      ctx,
      `SELECT r.*,p.name project FROM reminders r
      LEFT JOIN projects p ON p.id=r.projectId WHERE r.state='scheduled' AND at<=? ORDER BY at,id LIMIT 100`,
      now,
    )
    const zone = settings(ctx).timezone
    for (const row of rows) {
      const content = (row.project ? '「' + safeLabel(row.project) + '」 ' : '') + row.text
      // Quote user-supplied Markdown instead of turning it into live links.
      const text =
        '**定时提醒** · ' + display(row.at, zone) + '\n\n    ' + content.replace(/\r\n?|\n/g, '\n    ')
      const message = write(
        ctx,
        "INSERT INTO today_messages(role,text,createdAt) VALUES('assistant',?,?)",
        text,
        now,
      )
      write(
        ctx,
        `UPDATE reminders SET state='delivered',messageId=?,updatedAt=?,version=version+1 WHERE id=?`,
        message.lastInsertRowid,
        now,
        row.id,
      )
      write(
        ctx,
        `INSERT INTO reminder_outbox(reminderId,endpoint,state,available)
        SELECT ?,endpoint,'waiting',? FROM push_devices`,
        row.id,
        now,
      )
    }
    return rows.length
  })
}

type Device = { endpoint: string; auth: string; p256dh: string; attempts: number; reminderId: string }
export async function deliverReminderPush(
  ctx: Space,
  now = Date.now(),
  send?: typeof webpush.sendNotification,
) {
  initializeReminders(ctx)
  const devices = all<Device>(
    ctx,
    `SELECT reminderId,endpoint,auth,p256dh,attempts FROM reminder_outbox
    JOIN push_devices USING(endpoint) WHERE state='waiting' AND available<=?
    ORDER BY available LIMIT 50`,
    now,
  )
  for (const device of devices) {
    const { reminderId, endpoint, attempts } = device
    const retry = now + 60_000 * 5 ** attempts
    if (
      !write(
        ctx,
        `UPDATE reminder_outbox SET attempts=attempts+1,available=?
      WHERE reminderId=? AND endpoint=? AND state='waiting' AND attempts=? AND available<=?`,
        retry,
        reminderId,
        endpoint,
        attempts,
        now,
      ).changes
    )
      continue
    let state = 'sent'
    try {
      const tag = 'mbr-' + reminderId.replaceAll('-', '').slice(0, 28)
      await notifyDevice(ctx, device, 'reminder', tag, 3600, send)
    } catch (error) {
      const code = (error as { statusCode?: number })?.statusCode
      if (code === 404 || code === 410) {
        write(ctx, 'DELETE FROM push_devices WHERE endpoint=?', endpoint)
        continue
      }
      state = attempts >= 2 ? 'failed' : 'waiting'
    }
    write(
      ctx,
      `UPDATE reminder_outbox SET state=? WHERE reminderId=? AND endpoint=? AND attempts=?`,
      state,
      reminderId,
      endpoint,
      attempts + 1,
    )
  }
}
