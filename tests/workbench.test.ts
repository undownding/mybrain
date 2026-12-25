import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { all, one, openSpace, saveSettings, settings, secret, setSecret, write } from '../server/db.ts'
import { openWorkbench } from '../server/workbench.ts'
import { prepareAttachments, storeAttachments } from '../server/chat-attachments.ts'
import { deliver, initializePush } from '../server/evidence-push.ts'
import type { Space } from '../server/contracts.ts'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-merge-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})
const endpoint = 'https://fcm.googleapis.com/send/demo'
function seed(ctx: Space, id: string) {
  write(ctx, "INSERT INTO projects VALUES(?,'重名项目','','','#222222',1,1)", id)
  write(ctx, "INSERT INTO messages VALUES(?,?,'user','原始消息',1)", id, id)
  write(ctx, "INSERT INTO issues VALUES(?,?,'待跟进','todo',?,1,1,NULL,NULL,NULL)", id, id, id)
  write(ctx, "INSERT INTO memories VALUES(?,?,'已记下',?,'note',1,1,0,1)", id, id, id)
  write(
    ctx,
    "INSERT INTO suggestions VALUES(?,?,?,'跟进','最近有变更','证据',2,'active','unmatched')",
    id,
    id,
    id,
  )
  initializePush(ctx)
  write(ctx, "INSERT INTO push_devices VALUES(?, 'mock-auth', 'mock-key')", endpoint)
  write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user',?,1)", id)
  write(ctx, "INSERT INTO today_messages(role,text,createdAt,replyTo) VALUES('assistant','收到',2,1)")
  setSecret(ctx, 'github', id)
  saveSettings(ctx, { ...settings(ctx), digestTime: id === 'w' ? '08:15' : '09:15' })
}
it('merges related rows once, preserves active settings, disambiguates project names and delivers a single daily digest', async () => {
  const work = openSpace('work', root),
    personal = openSpace('personal', root)
  seed(work, 'w')
  seed(personal, 'p')
  const sample = [{ name: 'note.txt', mime: 'text/plain', data: 'Ym9keQ==' }]
  storeAttachments(personal, 1, await prepareAttachments('', sample), true)
  storeAttachments(personal, 'p', await prepareAttachments('', sample), true)
  write(personal, "INSERT INTO push_outbox VALUES('2026-12-25',?,'sent',0,1)", endpoint)
  work.db.close()
  personal.db.close()
  const first = openWorkbench(root)
  first.db.close()
  const ctx = openWorkbench(root)
  try {
    expect(all(ctx, 'SELECT name,groupName FROM projects ORDER BY id')).toEqual([
      { name: '重名项目（个人）', groupName: '个人' },
      { name: '重名项目', groupName: '工作' },
    ])
    expect(all(ctx, 'PRAGMA foreign_key_check')).toEqual([])
    expect(
      all(ctx, `SELECT m.text, a.share FROM chat_attachments a JOIN today_messages m ON m.id=a.todayId`),
    ).toEqual([{ text: 'p', share: 0 }])
    expect(all(ctx, `SELECT messageId,share FROM chat_attachments WHERE messageId IS NOT NULL`)).toEqual([
      { messageId: 'p', share: 0 },
    ])
    expect(all(ctx, 'SELECT id FROM memories')).toHaveLength(2)
    expect(all(ctx, 'SELECT id FROM suggestions')).toHaveLength(2)
    expect(
      all(ctx, 'SELECT u.text FROM today_messages a JOIN today_messages u ON u.id=a.replyTo ORDER BY a.id'),
    ).toEqual([{ text: 'w' }, { text: 'p' }])
    expect(one(ctx, 'SELECT role FROM today_messages ORDER BY id DESC LIMIT 1')).toEqual({ role: 'system' })
    expect(settings(ctx).digestTime).toBe('08:15')
    expect(secret(ctx, 'github')).toBe('w')
    const send = vi.fn(async () => ({ statusCode: 201, headers: {}, body: '' }))
    await deliver(ctx, '2026-12-25', 10, 100, send)
    expect(send).not.toHaveBeenCalled()
    write(
      ctx,
      "INSERT INTO suggestions SELECT id||'2',projectId,issueId,title,detail,evidence,11,state,kind FROM suggestions",
    )
    await deliver(ctx, '2026-12-26', 11, 100, send)
    await deliver(ctx, '2026-12-26', 12, 100, send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(all(ctx, 'SELECT * FROM push_devices')).toHaveLength(1)
  } finally {
    ctx.db.close()
  }
  const original = openSpace('personal', root)
  expect(one(original, 'SELECT name FROM projects')).toEqual({ name: '重名项目' })
  original.db.close()
})
it('rolls back the import on conflicting ids instead of mixing project records', () => {
  for (const key of ['work', 'personal'] as const) {
    const ctx = openSpace(key, root)
    seed(ctx, 'same-id')
    ctx.db.close()
  }
  expect(() => openWorkbench(root)).toThrow(/UNIQUE/)
  const ctx = openSpace('work', root)
  expect(all(ctx, 'SELECT groupName FROM projects')).toEqual([{ groupName: '' }])
  expect(all(ctx, 'SELECT * FROM workbench_migrations')).toHaveLength(0)
  ctx.db.close()
})
