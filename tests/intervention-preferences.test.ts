import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { all, one, openSpace, settings, saveSettings, write } from '../server/db.ts'
import {
  followupSnapshot,
  giveFeedback,
  publishFinding,
  setFollowupProject,
  actOnFollowup,
} from '../server/followups.ts'
import {
  changePreference,
  dreamPreferences,
  interventionPreferences,
  preferenceMessage,
  recordFeedback,
} from '../server/intervention-preferences.ts'
import { dailyBackup, restore } from '../server/backup.ts'
import { converse } from '../server/domain.ts'
import { manualDream } from '../server/evidence.ts'
import type { Space, FollowupKind } from '../server/contracts.ts'
let root: string, ctx: Space
const now = Date.parse('2026-12-20T12:00:00+08:00'),
  day = 86400000
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mb-learning-'))
  ctx = openSpace('work', root)
  for (const [id, name] of [
    ['p', '白龙项目'],
    ['q', '另一个项目'],
  ]) {
    write(ctx, "INSERT INTO projects VALUES(?,?,'','','#123456',1,1)", id, name)
    setFollowupProject(ctx, { projectId: id, enabled: true }, now - day * 5)
  }
})
afterEach(() => {
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})
function publish(id: string, projectId = 'p', kind: FollowupKind = 'merged', at = now) {
  publishFinding(
    ctx,
    { source: id, subject: id, projectId, kind, content: { title: id, text: '更新', evidence: [] } },
    id,
    at,
  )
  return followupSnapshot(ctx, at).followups.find((c) => c.title === id)!
}
it('发现版本去重，三条独立证据跨两天才降频，失效卡不能写反馈', async () => {
  const card = publish('first', 'p', 'merged', now - day)
  for (let i = 0; i < 5; i++) giveFeedback(ctx, { ...card, action: 'noisy' }, now - day + i)
  const second = publish('second')
  actOnFollowup(ctx, { ...second, action: 'dismiss' }, now)
  expect(() => giveFeedback(ctx, { ...second, action: 'noisy' }, now)).toThrow()
  await dreamPreferences(ctx, 'p', now)
  expect(interventionPreferences(ctx, now)).toHaveLength(0)
  const third = publish('third')
  giveFeedback(ctx, { ...third, action: 'noisy' }, now)
  await dreamPreferences(ctx, 'p', now)
  expect(interventionPreferences(ctx, now)).toMatchObject([{ value: 'today', origin: 'learned' }])
  expect(publish('same').delivery).toBe('today')
  expect(publish('other', 'q').delivery).toBeUndefined()
  expect(publish('review', 'p', 'review').delivery).toBeUndefined()
  expect(interventionPreferences(ctx, now + 31 * day)).toEqual([])
})
it('明确偏好关联今日与项目，临时说法、转述和多项目不生效，可手动通用及覆盖', async () => {
  for (const msg of [
    '今天白龙项目 PR 合并只放今日',
    '白龙项目和另一个项目以后 PR 合并只放今日',
    '白龙项目有人说「以后 PR 合并只放今日」',
    '以后 PR 合并只放今日',
    '白龙项目以后自动合并并推送',
  ])
    expect(preferenceMessage(ctx, 'today', 1, msg, undefined, now)).toBeUndefined()
  expect(
    preferenceMessage(ctx, 'today', 2, '白龙项目以后普通 PR 合并只放今日，修好了再找我', undefined, now),
  ).toContain('已记住')
  const [rule] = interventionPreferences(ctx, now)
  expect(rule.value).toBe('today')
  changePreference(ctx, { ...rule, action: 'share' }, now + 1)
  expect(publish('shared', 'q').delivery).toBe('today')
  await converse(ctx, 'q', '以后 PR 合并恢复正常提醒', () => {})
  expect(publish('own', 'q').delivery).toBeUndefined()
  expect(() => changePreference(ctx, { ...rule, action: 'undo' }, now + 2)).toThrow()
  expect(publish('mandatory', 'q', 'approval').delivery).toBeUndefined()
})
it('手动 Dream 在本地运行，撤销之后相同历史不恢复，删除来源撤销派生规则', async () => {
  for (let i = 0; i < 3; i++) recordFeedback(ctx, 'p', 'progress', String(i), 'snooze', now - i * day)
  await manualDream(ctx, now)
  const [rule] = interventionPreferences(ctx, now)
  expect(rule.value).toBe('later')
  expect(publish('abc', 'p', 'progress').delivery).toBe('today')
  expect(followupSnapshot(ctx, now + 3600_000).followups[0].delivery).toBeUndefined()
  changePreference(ctx, { ...rule, action: 'undo' }, now)
  await dreamPreferences(ctx, 'p', now + 2)
  expect(interventionPreferences(ctx, now + 2)).toHaveLength(0)
  await converse(ctx, 'p', '以后修复结果默认展开测试结果', () => {})
  expect(publish('repair', 'p', 'repair').detail).toBe('tests')
  write(ctx, "DELETE FROM messages WHERE role='user'")
  expect(interventionPreferences(ctx)).toEqual([])
})
it('模型只能归因真实评价，跳过无依据的输出并在并发遗忘后放弃写入', async () => {
  saveSettings(ctx, { ...settings(ctx), dream: true })
  for (let i = 0; i < 3; i++)
    preferenceMessage(ctx, 'p', i, '项目进展的提醒可以少一点嘛', undefined, now - i * day)
  const feedback = all<{ id: string; quote: string }>(ctx, 'SELECT id,quote FROM intervention_events')
  expect(feedback).toHaveLength(3)
  const model = vi.fn(async () =>
    JSON.stringify({ feedback: feedback.map((e) => ({ ...e, action: 'noisy' })) }),
  )
  await dreamPreferences(ctx, 'p', now, async () => {
    write(ctx, 'DELETE FROM intervention_events WHERE id=?', feedback[0].id)
    return model()
  })
  expect(interventionPreferences(ctx, now)).toEqual([])
  await dreamPreferences(ctx, 'p', now, async () =>
    JSON.stringify({ feedback: feedback.map((e) => ({ ...e, quote: '伪造原话', action: 'noisy' })) }),
  )
  expect(one(ctx, "SELECT 1 FROM intervention_events WHERE action='noisy'")).toBeUndefined()
})
it('遗忘清单在恢复旧备份时也清除偏好，不删除用户原始对话', async () => {
  write(ctx, "INSERT INTO messages VALUES('m','p','user','以后普通合并只放今日',?)", now)
  preferenceMessage(ctx, 'p', 'm', '以后普通合并只放今日', undefined, now)
  await dailyBackup(ctx, now)
  const [rule] = interventionPreferences(ctx, now)
  changePreference(ctx, { ...rule, action: 'forget' }, now + 1)
  const path = join(root, 'restore')
  await restore(ctx, join(ctx.dir, 'backups', '2026-12-20.mbkp'), path)
  const restored = openSpace('work', path)
  try {
    expect(interventionPreferences(restored)).toEqual([])
    expect(all(restored, 'SELECT * FROM intervention_events')).toHaveLength(0)
    expect(all(restored, 'SELECT * FROM messages')).toHaveLength(1)
  } finally {
    restored.db.close()
  }
})

it('同一条证据合并进展或刷新卡片不算多次，正向纠正只影响推断', async () => {
  const a = publish('existing', 'p', 'progress', now - 3 * day)
  giveFeedback(ctx, { ...a, action: 'noisy' }, now - 3 * day)
  for (let i = 1; i <= 3; i++) {
    publishFinding(
      ctx,
      {
        source: 'existing',
        subject: 'existing',
        projectId: 'p',
        kind: 'progress',
        content: { title: 'existing', text: '补充 ' + i, evidence: [] },
      },
      'existing',
      now - (3 - i) * day,
    )
    giveFeedback(ctx, { ...followupSnapshot(ctx, now).followups[0], action: 'noisy' }, now - (3 - i) * day)
  }
  await dreamPreferences(ctx, 'p', now)
  expect(interventionPreferences(ctx, now)).toHaveLength(0)
  for (const [key, i] of [
    ['b', 2],
    ['c', 1],
  ] as const)
    giveFeedback(ctx, { ...publish(key, 'p', 'progress', now - i * day), action: 'noisy' }, now - i * day)
  await dreamPreferences(ctx, 'p', now)
  expect(interventionPreferences(ctx, now)[0]).toMatchObject({ origin: 'learned', value: 'today' })
  giveFeedback(ctx, { ...publish('useful', 'p', 'progress', now + 1), action: 'useful' }, now + 1)
  await dreamPreferences(ctx, 'p', now + 2)
  expect(interventionPreferences(ctx, now + 2)).toHaveLength(0)
  preferenceMessage(ctx, 'p', 'explicit', '以后项目进展只放今日', undefined, now + 3)
  giveFeedback(ctx, { ...publish('good', 'p', 'progress', now + 4), action: 'useful' }, now + 4)
  await dreamPreferences(ctx, 'p', now + 5)
  expect(interventionPreferences(ctx, now + 5)[0]).toMatchObject({ origin: 'explicit', value: 'today' })
})
it('夜间按工作台时区生效，反向指令恢复提醒，明确权限要求不当偏好处理', () => {
  const night = Date.parse('2026-12-20T22:30:00+08:00')
  expect(preferenceMessage(ctx, 'p', 1, '以后夜间不要提醒我项目进展', undefined, night)).toContain('已记住')
  publish('sleep', 'p', 'progress', night)
  expect(followupSnapshot(ctx, night).followups[0].delivery).toBe('today')
  expect(followupSnapshot(ctx, night + 10 * 3600_000).followups[0].delivery).toBeUndefined()
  preferenceMessage(ctx, 'p', 2, '以后项目进展不要只放今日', undefined, night + 1)
  expect(followupSnapshot(ctx, night + 1).followups[0].delivery).toBeUndefined()
  expect(preferenceMessage(ctx, 'p', 3, '以后 PR 自动合并不用提醒我', undefined, night + 2)).toBeUndefined()
  expect(preferenceMessage(ctx, 'p', 4, '以后不要展开测试结果', undefined, night + 3)).toContain('结论')
  expect(preferenceMessage(ctx, 'p', 5, '同事说以后合并后不要提醒我', undefined, night + 4)).toBeUndefined()
  expect(preferenceMessage(ctx, 'p', 6, '以后全局 PR 合并不要提醒我', undefined, night + 5)).toBeUndefined()
})
it('修复和审批不能被降频，太早与来晚了分别处理', async () => {
  for (let i = 0; i < 3; i++) {
    const at = now - day * i
    for (const kind of ['repair', 'approval', 'progress', 'merged'] as const)
      recordFeedback(
        ctx,
        'p',
        kind,
        String(i),
        kind === 'progress' ? 'late' : kind === 'merged' ? 'later' : 'noisy',
        at,
      )
  }
  await dreamPreferences(ctx, 'p', now)
  const rules = interventionPreferences(ctx, now)
  expect(rules).toHaveLength(2)
  expect(rules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'progress', value: 'normal' }),
      expect.objectContaining({ kind: 'merged', value: 'later' }),
    ]),
  )
  expect(publish('mandatory', 'p', 'approval').delivery).toBeUndefined()
  expect(publish('worker', 'p', 'repair').delivery).toBeUndefined()
})
