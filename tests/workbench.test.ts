import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { all, one, openSpace, saveSettings, settings, secret, setSecret, write } from '../server/db.ts'
import { openWorkbench } from '../server/workbench.ts'
import { issuesWithDetails } from '../server/issue-details.ts'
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

it('upgrades an already unified workspace once, preserving edited bodies and recovering the full memo', () => {
  const work = openSpace('work', root)
  seed(work, 'w')
  const text = '凭据改造 · ' + '核对环境设置'.repeat(380) + '最后一行'
  const manual = '保留手写标题'.repeat(20)
  work.db.exec(`CREATE TABLE workbench_migrations(name TEXT PRIMARY KEY);
    INSERT INTO workbench_migrations VALUES('unify')`)
  write(work, 'UPDATE memories SET text=?', text)
  write(work, 'UPDATE issues SET title=?', text.slice(0, 2000))
  write(work, 'UPDATE suggestions SET title=?', text.slice(0, 2000))
  write(work, "INSERT INTO issues VALUES('edited','w',?,'done',NULL,2,2,NULL,NULL,NULL)", manual)
  write(work, "INSERT INTO issue_bodies VALUES('edited','手写说明')")
  work.db.close()
  const first = openWorkbench(root)
  try {
    expect(issuesWithDetails(first)).toMatchObject([
      { id: 'edited', title: manual, body: '手写说明' },
      { id: 'w', title: '凭据改造', body: text, updatedAt: 1 },
    ])
    expect(one(first, 'SELECT title FROM suggestions')).toEqual({ title: '凭据改造' })
    // The migration must not re-create a body removed by the user.
    write(first, "DELETE FROM issue_bodies WHERE issueId='w'")
    write(first, "UPDATE issues SET title=? WHERE id='w'", manual)
  } finally {
    first.db.close()
  }
  const again = openWorkbench(root)
  try {
    expect(issuesWithDetails(again)[1]).toMatchObject({ title: manual, body: '' })
  } finally {
    again.db.close()
  }
})

it('imports runs without a title column and recovers the original issue separately from follow-ups', () => {
  const legacy = openSpace('personal', root)
  seed(legacy, 'p')
  const goal = '移动端调研｜' + '检查横屏和竖屏。'.repeat(320)
  const full = goal + '\n补充要求：补充截图'
  legacy.db.exec(`ALTER TABLE runs DROP COLUMN title;
    INSERT INTO repos VALUES('repo','p','','/example')`)
  write(legacy, 'UPDATE issues SET sourceId=NULL,title=?', goal.slice(0, 2000))
  write(
    legacy,
    `INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,createdAt,updatedAt)
      VALUES('run','p','p','repo',?,'核对','running',2,3)`,
    full,
  )
  legacy.db.close()
  const ctx = openWorkbench(root)
  try {
    expect(issuesWithDetails(ctx)[0]).toMatchObject({ id: 'p', title: '移动端调研', body: goal })
    expect(one(ctx, 'SELECT title,goal,status FROM runs')).toEqual({
      title: '移动端调研',
      goal: full,
      status: 'interrupted',
    })
    expect(all(ctx, 'PRAGMA foreign_key_check')).toEqual([])
  } finally {
    ctx.db.close()
  }
})

it('adds titles to existing runs without changing their task text, results, or timestamps', () => {
  const work = openSpace('work', root)
  seed(work, 'w')
  work.db.exec(`ALTER TABLE runs DROP COLUMN title;
    INSERT INTO repos VALUES('repo','w','','/example')`)
  const goal = '检查移动端布局\n\n保留完整的任务目标和测试要求。'
  write(
    work,
    "INSERT INTO runs VALUES('old','w','w','repo',?,'核对','review',NULL,NULL,'+diff','已测试',2,3)",
    goal,
  )
  work.db.close()
  for (let pass = 0; pass < 2; pass++) {
    const ctx = openWorkbench(root)
    try {
      expect(one(ctx, 'SELECT title,goal,status,summary,diff,updatedAt FROM runs')).toEqual({
        title: '检查移动端布局',
        goal,
        status: 'review',
        summary: '已测试',
        diff: '+diff',
        updatedAt: 3,
      })
    } finally {
      ctx.db.close()
    }
  }
})
