import { randomUUID } from 'node:crypto'
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import webpush from 'web-push'
import type { Space } from './contracts.ts'
import { all, one, tx, write } from './db.ts'

/** A single subscription per browser endpoint. */
function keys(ctx: Space) {
  const file = join(ctx.dir, '..', 'webpush.json')
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as webpush.VapidKeys
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const pair = webpush.generateVAPIDKeys()
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(pair), { mode: 0o600, flag: 'wx' })
  try {
    linkSync(temp, file)
    return pair
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return JSON.parse(readFileSync(file, 'utf8')) as webpush.VapidKeys
  } finally {
    unlinkSync(temp)
  }
}

export function initializePush(ctx: Space) {
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS push_devices (
      endpoint TEXT PRIMARY KEY, auth TEXT NOT NULL, p256dh TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_outbox (
      day TEXT NOT NULL, endpoint TEXT NOT NULL REFERENCES push_devices(endpoint) ON DELETE CASCADE,
      state TEXT NOT NULL, available INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(day,endpoint)
    );
    CREATE TABLE IF NOT EXISTS push_items (
      id TEXT PRIMARY KEY, day TEXT NOT NULL
    );
  `)
}

export function pushKey(ctx: Space) {
  return keys(ctx).publicKey
}

function checkEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== 'string' || endpoint.length > 4096) throw new Error('推送地址无效')
  const url = new URL(endpoint)
  // Push endpoints are submitted by clients. Never POST to arbitrary hosts.
  const allowed =
    /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[\w-]+\.)*push\.apple\.com|(?:[\w-]+\.)*notify\.windows\.com)$/
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !allowed.test(url.hostname)
  )
    throw new Error('不支持的推送服务地址')
  return url.href
}

export function subscribe(ctx: Space, subscription: unknown, remove = false) {
  const device = subscription as Partial<webpush.PushSubscription> | null
  const endpoint = checkEndpoint(device?.endpoint)
  initializePush(ctx)
  if (remove) {
    write(ctx, 'DELETE FROM push_devices WHERE endpoint=?', endpoint)
    return
  }
  const { auth, p256dh } = device?.keys ?? {}
  if (
    typeof auth !== 'string' ||
    typeof p256dh !== 'string' ||
    !/^[a-zA-Z0-9_-]{22}(==)?$/.test(auth) ||
    !/^[a-zA-Z0-9_-]{87}=?$/.test(p256dh) ||
    Buffer.from(p256dh, 'base64url')[0] !== 4
  )
    throw new Error('推送密钥无效')
  write(
    ctx,
    `INSERT INTO push_devices(endpoint,auth,p256dh) VALUES(?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET auth=excluded.auth,p256dh=excluded.p256dh`,
    endpoint,
    auth,
    p256dh,
  )
}

type Device = { endpoint: string; auth: string; p256dh: string; attempts: number }

// Both queues share endpoint validation and the device-safe payload. No
// project, issue, prompt, contact, path or reminder text goes to the provider.
export function notifyDevice(
  ctx: Space,
  device: Device,
  kind: 'digest' | 'reminder',
  tag: string,
  ttl: number,
  send = webpush.sendNotification,
) {
  const payload = {
    title: 'MyBrain',
    body:
      kind === 'reminder' ? '有一条提醒到时间了，打开工作台查看。' : '今日有待确认事项，打开工作台查看。',
    url: '/#today',
    tag,
    ...(kind === 'reminder' && { kind }),
  }
  return send(
    { endpoint: checkEndpoint(device.endpoint), keys: { auth: device.auth, p256dh: device.p256dh } },
    JSON.stringify(payload),
    {
      TTL: ttl,
      topic: tag,
      timeout: 10_000,
      vapidDetails: {
        subject: process.env.MYBRAIN_PUSH_SUBJECT || 'mailto:admin@mybrain.local',
        ...keys(ctx),
      },
    },
  )
}

/**
 * Topics/tags coalesce messages at the device. Persist the attempt before
 * sending so repeated scheduler ticks don't re-queue accepted deliveries.
 */
export async function deliver(
  ctx: Space,
  day: string,
  now: number,
  ttl: number,
  send = webpush.sendNotification,
) {
  initializePush(ctx)
  tx(ctx, () => {
    write(ctx, 'DELETE FROM push_outbox WHERE day<>?', day)
    write(
      ctx,
      `INSERT OR IGNORE INTO push_items(id,day)
      SELECT id,? FROM suggestions WHERE state='active' AND kind<>'incomplete'`,
      day,
    )
    write(
      ctx,
      `INSERT OR IGNORE INTO push_outbox(day,endpoint,state,available)
      SELECT ?,endpoint,'waiting',? FROM push_devices WHERE EXISTS (
        SELECT 1 FROM push_items p JOIN suggestions s ON s.id=p.id WHERE p.day=? AND s.state='active'
      )`,
      day,
      now,
      day,
    )
  })
  const due = all<Device>(
    ctx,
    `SELECT endpoint,auth,p256dh,attempts FROM push_devices
    JOIN push_outbox USING(endpoint) WHERE day=? AND state='waiting' AND available<=?`,
    day,
    now,
  )
  if (!due.length) return
  for (const device of due) {
    if (
      !one(
        ctx,
        `SELECT 1 FROM push_items p JOIN suggestions s ON p.id=s.id
      JOIN issues i ON i.id=s.issueId WHERE p.day=? AND s.state='active'
      AND i.updatedAt<=s.createdAt AND i.status<>'done' AND (i.snoozeUntil IS NULL OR i.snoozeUntil<=?)`,
        day,
        now,
      )
    )
      break
    if (
      !write(
        ctx,
        `UPDATE push_outbox SET attempts=attempts+1,available=?
      WHERE endpoint=? AND day=? AND state='waiting' AND available<=?`,
        now + 600_000,
        device.endpoint,
        day,
        now,
      ).changes
    )
      continue
    try {
      await notifyDevice(ctx, device, 'digest', 'mybrain-' + day, ttl, send)
      write(ctx, "UPDATE push_outbox SET state='sent' WHERE endpoint=? AND day=?", device.endpoint, day)
    } catch (error) {
      const code = (error as { statusCode?: number })?.statusCode
      if (code === 404 || code === 410)
        write(ctx, 'DELETE FROM push_devices WHERE endpoint=?', device.endpoint)
      else if (device.attempts >= 2)
        write(ctx, "UPDATE push_outbox SET state='failed' WHERE endpoint=? AND day=?", device.endpoint, day)
    }
  }
}
