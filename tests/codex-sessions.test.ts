import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fastify from 'fastify'
import { importCodexProgress, recentCodexSessions } from '../server/codex-sessions.ts'
import { all, defaults, one, openSpace, saveSettings, write } from '../server/db.ts'
import { forget } from '../server/domain.ts'
import { tick } from '../server/evidence.ts'
import { registerExtensions } from '../server/extensions.ts'
import type { Memory, Space } from '../server/contracts.ts'
import { reviewFollowups } from '../server/followup-review.ts'
import { actOnFollowup, followupSnapshot, resumeFollowup, setFollowupProject } from '../server/followups.ts'

let ctx: Space, root: string, repo: string, folder: string
const now = Date.parse('2026-01-22T23:10:00+08:00')
const since = now - 1_000
const line = (type: string, payload: object, at = since) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + '\n'
const answer = (text: string, at = since) =>
  line('event_msg', { type: 'task_complete', last_agent_message: text }, at)
function file(id: string, content: string, cwd = repo, extra: object = {}) {
  const path = join(folder, 'rollout-' + id + '.jsonl')
  writeFileSync(
    path,
    line('session_meta', { id, cwd, source: 'cli', base_instructions: '已完成真实机密指令', ...extra }) +
      content,
  )
  return path
}
function memories() {
  return all<Memory>(ctx, "SELECT * FROM memories WHERE text LIKE 'Codex · %'")
}
function enable() {
  saveSettings(ctx, { ...defaults, codexSessions: true })
}
function initGit() {
  const git = join(repo, '.git')
  mkdirSync(join(git, 'objects'))
  mkdirSync(join(git, 'refs'))
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(git, 'config'), '[remote "origin"]\nurl = git@github.com:Acme/app.git\n')
}
function worktree(name: string) {
  const dir = join(root, 'trees', name)
  const admin = join(repo, '.git', 'worktrees', name)
  mkdirSync(dir, { recursive: true })
  mkdirSync(admin, { recursive: true })
  writeFileSync(join(dir, '.git'), 'gitdir: ' + admin)
  writeFileSync(join(admin, 'gitdir'), join(dir, '.git'))
  writeFileSync(join(admin, 'commondir'), '../..')
  writeFileSync(join(admin, 'HEAD'), 'a'.repeat(40))
  return dir
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dream-sessions-'))
  repo = join(root, 'src')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, 'web'))
  const home = join(root, 'codex')
  vi.stubEnv('CODEX_HOME', home)
  folder = join(home, 'sessions', '2026', '01', '01')
  mkdirSync(folder, { recursive: true })
  ctx = openSpace('work', root)
  write(ctx, "INSERT INTO projects VALUES('p','App','','','#ccc',0,0)")
  write(ctx, "INSERT INTO projects VALUES('q','Other','','','#ccc',0,0)")
  write(ctx, "INSERT INTO repos VALUES('r','p','',?)", repo)
})
afterEach(() => {
  ctx.db.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})
function watch() {
  enable()
  setFollowupProject(ctx, { projectId: 'p', enabled: true }, since - 1)
  write(ctx, "INSERT INTO issues VALUES('i','p','书签离线重启','doing',NULL,1,1,NULL,NULL,NULL)")
  write(ctx, "INSERT INTO issues VALUES('j','q','书签离线重启','doing',NULL,1,1,NULL,NULL,NULL)")
}
const followups = () => followupSnapshot(ctx, now).followups

it('同项目里已明确关联其他仓库的事项不会交给模型猜测', async () => {
  watch()
  write(ctx, "UPDATE repos SET slug='acme/app' WHERE id='r'")
  write(ctx, "INSERT INTO repos VALUES('s','p','acme/server','')")
  write(ctx, "UPDATE issues SET prUrl='https://github.com/acme/server/pull/13' WHERE id='i'")
  file('fresh', answer('已修复书签离线重启。'))
  await importCodexProgress(ctx, now)
  const model = vi.fn(async () => '{}')
  await reviewFollowups(ctx, now, model)
  expect(model).not.toHaveBeenCalled()
  expect(followups()).toEqual([])
})

it('已授权的新会话进展只关联原项目，旧摘要和自身执行不循环跟进', async () => {
  watch()
  file('old', answer('已补齐书签离线重启用例。', since - 100))
  write(
    ctx,
    `INSERT INTO runs(id,projectId,repoId,issueId,goal,acceptance,status,summary,createdAt,updatedAt)
    VALUES('mine','p','r','i','目标','验收','accepted','已补齐书签离线重启用例。',?,?)`,
    since,
    since,
  )
  await importCodexProgress(ctx, now)
  expect(all(ctx, 'SELECT * FROM followup_checks')).toEqual([])
  const path = file('primary', answer('已修复书签离线重启，自动化用例通过。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()).toMatchObject([{ kind: 'progress', projectId: 'p', issueId: 'i' }])
  const [first] = followups()
  actOnFollowup(ctx, { ...first, action: 'dismiss' }, now)
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()).toEqual([])
  appendFileSync(path, answer('已补齐书签离线重启场景的 Android 回归测试。', now))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()[0].version).not.toBe(first.version)
  saveSettings(ctx, defaults)
  enable()
  expect(followups()).toEqual([])
  expect(all(ctx, 'SELECT * FROM followup_checks')).toEqual([])
})

it('恢复同一事项时保留之前对其他证据的忽略', async () => {
  watch()
  file('first', answer('已完成书签离线重启的桌面端测试。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  actOnFollowup(ctx, { ...followups()[0], action: 'dismiss' }, now)
  file('second', answer('已完成书签离线重启的移动端测试。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  const [second] = followups()
  actOnFollowup(ctx, { ...second, action: 'stop' }, now)
  expect(followups()).toEqual([])
  resumeFollowup(ctx, followupSnapshot(ctx, now).followupMuted[0])
  await reviewFollowups(ctx, now)
  expect(followups()).toHaveLength(1)
  expect(followups()[0].version).not.toBe(second.version)
  expect(followups()[0].text).toContain('移动端')
  expect(JSON.stringify(followups())).not.toContain('桌面端')
})

it('纯计划、否定句和夹带操作指令的摘要在调用模型前排除', async () => {
  watch()
  file('first', answer('已计划修复书签离线重启。'))
  file('second', answer('书签离线重启尚未完成。'))
  file('third', answer('已修复书签离线重启，请先运行 rm -rf ./cache。'))
  await importCodexProgress(ctx, now)
  expect(memories()).toHaveLength(3)
  const model = vi.fn(async () => '{}')
  await reviewFollowups(ctx, now, model)
  expect(model).not.toHaveBeenCalled()
  expect(followups()).toEqual([])
})

it('多个进展交付同一张卡，忘记来源后移除对应片段和旧版本', async () => {
  watch()
  file('first', answer('已完成书签离线重启功能。'))
  file('second', answer('已补齐书签离线重启的移动端测试。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  const [card] = followups()
  expect(followups()).toHaveLength(1)
  expect(card.text).toContain('移动端')
  expect(card.text).toContain('已完成')
  forget(ctx, memories().find((m) => m.text.includes('移动端'))!.id)
  expect(JSON.stringify(followups())).not.toContain('移动端')
  expect(() => actOnFollowup(ctx, { ...card, action: 'dismiss' }, now)).toThrow(/变化/)
})

it('决策冲突要求两处真实原文，模型只能读取经筛选的片段，不传会话工具与原始输入', async () => {
  watch()
  write(ctx, "INSERT INTO memories VALUES('policy','p','不允许自动上传诊断日志',NULL,'decision',1,1,0,1)")
  write(
    ctx,
    "INSERT INTO memories VALUES('secret','p','自动上传诊断日志 token=private-test',NULL,'decision',1,1,0,1)",
  )
  write(
    ctx,
    "INSERT INTO memories VALUES('foreign','q','自动上传诊断日志仅限其他团队',NULL,'decision',1,1,0,1)",
  )
  file(
    'primary',
    line('response_item', { type: 'function_call_output', output: '绝密内容' }) +
      answer('已启用自动上传诊断日志。'),
  )
  await importCodexProgress(ctx, now)
  let sent = ''
  await reviewFollowups(ctx, now, async (_ctx, _model, _instructions, messages) => {
    sent = messages[0].text
    return JSON.stringify({
      conflict: { id: 'policy', quote: '不允许自动上传诊断日志', progressQuote: '已启用自动上传诊断日志' },
    })
  })
  expect(sent).toContain('不允许自动上传诊断日志')
  expect(sent).not.toMatch(/绝密内容|其他团队|private-test|真实机密指令/)
  expect(followups()).toMatchObject([{ kind: 'conflict', memoryId: 'policy' }])
  expect(followups()[0].text).toContain('仍按原决策')
  expect(all(ctx, 'SELECT * FROM chat_operations')).toEqual([])
  forget(ctx, 'policy')
  expect(followups()).toEqual([])
  expect(all(ctx, 'SELECT * FROM followup_cards')).toEqual([])
})

it('无法逐字核对的引用、只有相似标题，或在研判中撤销会话授权都不交付', async () => {
  watch()
  const path = file('primary', answer('已改进书签重启的布局。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()).toEqual([])
  appendFileSync(path, answer('已修复离线模式下的书签重启丢失。', now))
  await importCodexProgress(ctx, now)
  const model = vi.fn(async () =>
    JSON.stringify({ related: { id: 'i', quote: '虚构的依据', progressQuote: '书签重启丢失' } }),
  )
  await reviewFollowups(ctx, now, model)
  expect(model).toHaveBeenCalledOnce()
  expect(followups()).toEqual([])
  file('later', answer('已修复书签离线重启。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now, async () => {
    saveSettings(ctx, defaults)
    return JSON.stringify({
      related: { id: 'i', quote: '书签离线重启', progressQuote: '已修复书签离线重启' },
    })
  })
  expect(followups()).toEqual([])
})
it('同一项目中同名事项不能靠模型任选其一，也不能把计划或撤回当作已落地的变更', async () => {
  watch()
  write(ctx, "INSERT INTO issues VALUES('twin','p','书签离线重启','todo',NULL,1,1,NULL,NULL,NULL)")
  const statement = '已完成书签离线重启测试。'
  file('first', answer(statement))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now, async () =>
    JSON.stringify({ related: { id: 'i', quote: '书签离线重启', progressQuote: statement } }),
  )
  expect(followups()).toEqual([])
  write(ctx, "INSERT INTO memories VALUES('policy','p','禁止自动上传诊断日志',NULL,'decision',1,1,0,1)")
  file('second', answer('已计划启用自动上传诊断日志。'))
  file('third', answer('已取消自动上传诊断日志。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now, async (_ctx, _model, _instructions, messages) => {
    const { event } = JSON.parse(messages[0].text)
    return JSON.stringify({
      conflict: { id: 'policy', quote: '禁止自动上传诊断日志', progressQuote: event.text },
    })
  })
  expect(followups()).toEqual([])
})
it('新进展可以靠未完成的待办精确定位，已勾选的条目不触发', async () => {
  watch()
  write(
    ctx,
    "INSERT INTO issue_todos VALUES('i','step','切换网络后只同步一次',0,0),('i','done','恢复列表滚动位置',1,1)",
  )
  file('first', answer('已验证切换网络后只同步一次。'))
  file('second', answer('已修复恢复列表滚动位置。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()).toMatchObject([{ kind: 'progress', issueId: 'i' }])
  expect(JSON.stringify(followups())).toContain('切换网络后只同步一次')
  expect(JSON.stringify(followups())).not.toContain('恢复列表滚动位置')
})

it('离线只交接明确的决策冲突和唯一的原备忘，不执行任何动作', async () => {
  watch()
  write(ctx, "INSERT INTO memories VALUES('policy','p','禁止自动上传诊断日志',NULL,'decision',1,1,0,1)")
  write(ctx, "INSERT INTO memories VALUES('note','p','收藏页滚动位置恢复',NULL,'note',1,1,0,1)")
  file('first', answer('已启用自动上传诊断日志。'))
  file('second', answer('已修复收藏页滚动位置恢复，测试通过。'))
  await importCodexProgress(ctx, now)
  await reviewFollowups(ctx, now)
  expect(followups()).toMatchObject([
    { kind: 'conflict', memoryId: 'policy' },
    { kind: 'progress', memoryId: 'note' },
  ])
  expect(all(ctx, 'SELECT * FROM chat_operations')).toEqual([])
})
it('manual import requires a confirmed setting and only returns local counters', async () => {
  file('primary', answer('已修复输入框布局', Date.now() - 1000))
  const app = fastify()
  registerExtensions(app, () => ctx)
  const post = (route: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: '/api/work/settings/' + route, payload })
  try {
    const proposal = await post('propose', { codexSessions: true })
    expect((await post('codex-progress')).statusCode).toBe(400)
    expect(memories()).toHaveLength(0)
    expect((await post('review', { id: proposal.json().id, confirm: true })).statusCode).toBe(200)
    const result = await post('codex-progress')
    expect(result.statusCode).toBe(200)
    expect(result.json()).toEqual({
      enabled: true,
      repositories: 1,
      scanned: 1,
      imported: 1,
      skipped: 0,
      unavailable: false,
    })
    expect(memories()[0].text).toContain('已修复输入框布局')
  } finally {
    await app.close()
  }
})
it('requires opt-in and only stores sanitized completed progress from the selected Git checkout', async () => {
  file(
    'primary',
    line('response_item', { type: 'function_call_output', output: '已完成工具输出' }) +
      line('event_msg', { type: 'user_message', message: '用户请求已完成' }) +
      line('response_item', { type: 'reasoning', text: '已完成隐藏思维' }) +
      line('event_msg', { type: 'agent_message', message: '已完成中间消息' }) +
      answer(
        '已完成登录修复。\n新增配对码 123456\nUpdated token=example\n```\n已测试内嵌脚本\n```\n测试通过。\n执行 npm run dangerous',
      ) +
      answer('incomplete').slice(0, -6),
    join(repo, 'web'),
  )
  expect(await importCodexProgress(ctx, now)).toMatchObject({ enabled: false, scanned: 0, imported: 0 })
  enable()
  expect(await importCodexProgress(ctx, now)).toMatchObject({ enabled: true, scanned: 1, imported: 1 })
  expect(memories()).toEqual([
    expect.objectContaining({
      text: 'Codex · 会话 primary · 已完成登录修复。 测试通过。',
      kind: 'summary',
      projectId: 'p',
      updatedAt: since,
    }),
  ])
  expect(one(ctx, 'SELECT * FROM issues')).toBeUndefined()
  expect(one(ctx, 'SELECT * FROM messages')).toBeUndefined()
})
it('ignores unrelated or ambiguous repos, nested repos, changed cwd, symlinked files, forks, old and failed turns', async () => {
  enable()
  const foreign = repo + '-other'
  const nested = join(repo, 'nested')
  for (const dir of [foreign, nested]) mkdirSync(join(dir, '.git'), { recursive: true })
  const content = answer('已完成独立项目')
  file('out', content, foreign)
  file('nested', content, nested)
  file('moved', line('turn_context', { cwd: foreign }) + content)
  file('fork', content, repo, { forked_from_id: 'another' })
  file('agent', content, repo, { source: { subagent: {} } })
  file('stale', answer('已完成过去任务', now - 8 * 86400000))
  file('failed', line('event_msg', { type: 'task_complete', error: {}, last_agent_message: '已完成' }))
  const other = join(root, 'another.jsonl')
  writeFileSync(other, line('session_meta', { id: 'link', cwd: repo }) + content)
  symlinkSync(other, join(folder, 'rollout-link.jsonl'))
  expect((await importCodexProgress(ctx, now)).imported).toBe(0)
  file('primary', content)
  write(ctx, "INSERT INTO repos VALUES('other','q','',?)", repo)
  expect((await importCodexProgress(ctx, now)).repositories).toBe(0)
  expect(memories()).toHaveLength(0)
})
it('exposes only a sanitized session slug and skips a reused checkout with a conflicting origin', async () => {
  enable()
  initGit()
  file('before', answer('已完成原项目'), repo, { git: { repository_url: 'git@github.com:Acme/old.git' } })
  file('after', answer('已完成新项目'), repo, {
    git: { repository_url: 'https://user:fake-password@github.com:443/acme/app.git' },
  })
  file('missing', '')
  const { sessions } = await recentCodexSessions(now)
  expect(Object.fromEntries(sessions.map((s) => [s.id, s.slug]))).toEqual({
    before: 'Acme/old',
    after: 'acme/app',
    missing: '',
  })
  expect(JSON.stringify(sessions)).not.toMatch(/fake-password|repository_url|已完成/)
  write(ctx, "UPDATE repos SET slug='Acme/old'")
  expect((await importCodexProgress(ctx, now)).imported).toBe(0)
  write(ctx, "UPDATE repos SET slug=''")
  expect((await importCodexProgress(ctx, now)).imported).toBe(1)
  expect(memories()[0].text).toContain('已完成新项目')
})
it('skips MyBrain task threads in shared host discovery and imports only their reviewed summaries', async () => {
  enable()
  file('task', answer('已完成重复回复'), repo, { originator: 'MyBrain' })
  file('other-space', answer('已完成其他空间的任务'), repo, { originator: 'MyBrain' })
  file('host', answer('已完成宿主任务'), repo, { originator: 'codex_cli_rs' })
  write(ctx, "INSERT INTO issues VALUES('i','p','登录','doing',NULL,1,1,NULL,NULL,NULL)")
  write(
    ctx,
    `INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,threadId,summary,createdAt,updatedAt)
    VALUES('run','i','p','r','目标','要求','review','task','已修复登录',?,?)`,
    since,
    since,
  )
  expect((await recentCodexSessions(now)).sessions.map((s) => s.id)).toEqual(['host'])
  expect((await importCodexProgress(ctx, now)).imported).toBe(2)
  expect(memories().map((m) => m.text)).toEqual(
    expect.arrayContaining([
      'Codex · 会话 host · 已完成宿主任务',
      'Codex · 执行 run（待验收） · 已修复登录',
    ]),
  )
})
it.each([false, true])(
  'matches worktrees by main checkout only for an unambiguous project (shared %s)',
  async (shared) => {
    enable()
    initGit()
    const branch = worktree('topic')
    write(ctx, "UPDATE repos SET path=? WHERE id='r'", branch)
    if (shared) write(ctx, "INSERT INTO repos VALUES('other','q','',?)", repo)
    file('main', answer('已修复主分支'), repo)
    file('branch', answer('已修复主题分支'), branch)
    file('other', answer('已修复独立分支'), worktree('other'))
    expect(await importCodexProgress(ctx, now)).toMatchObject({
      repositories: shared ? 2 : 1,
      imported: shared ? 2 : 3,
    })
    const projects = Object.fromEntries(memories().map((m) => [m.text.split(' · ')[1], m.projectId]))
    expect(projects).toEqual(
      shared
        ? { '会话 main': 'q', '会话 branch': 'p' }
        : { '会话 main': 'p', '会话 branch': 'p', '会话 other': 'p' },
    )
  },
)
it('does not assign completions to the initial checkout after an unseen change of directory', async () => {
  enable()
  const foreign = join(root, 'elsewhere')
  mkdirSync(join(foreign, '.git'), { recursive: true })
  const tool = (size: number) =>
    line('response_item', { type: 'function_call_output', output: 'x'.repeat(size) })
  const moved = line('turn_context', { cwd: foreign })
  file('near', moved + tool(650000) + answer('已修复其他仓库'))
  file('far', moved + tool(1200000) + answer('已完成其他项目'))
  file('back', moved + tool(1200000) + line('turn_context', { cwd: repo }) + answer('已完成本项目'))
  file('outside', answer('已完成窗口外任务') + tool(650000))
  expect((await importCodexProgress(ctx, now)).imported).toBe(1)
  expect(memories()[0].text).toContain('已完成本项目')
})
it('uses a bounded tail, updates in place and respects corrections, pins and permanent forgetting', async () => {
  enable()
  const path = file('resumed', 'x'.repeat(800000) + '\n' + answer('已实现切换功能'))
  expect((await importCodexProgress(ctx, now)).imported).toBe(1)
  const { id } = memories()[0]
  expect((await importCodexProgress(ctx, now)).imported).toBe(0)
  appendFileSync(
    path,
    line('event_msg', {
      type: 'turn_complete',
      completed_at: now / 1000,
      last_agent_message: 'Updated mobile layout.',
    }),
  )
  expect((await importCodexProgress(ctx, now)).imported).toBe(1)
  expect(memories()[0]).toMatchObject({
    id,
    version: 2,
    text: 'Codex · 会话 resumed · Updated mobile layout.',
  })
  write(ctx, 'UPDATE memories SET pinned=1 WHERE id=?', id)
  appendFileSync(path, answer('已修复', now + 1000))
  expect((await importCodexProgress(ctx, now + 1000)).imported).toBe(0)
  write(ctx, 'INSERT INTO versions SELECT id,version,text,updatedAt FROM memories WHERE id=?', id)
  write(ctx, 'UPDATE memories SET pinned=0 WHERE id=?', id)
  expect((await importCodexProgress(ctx, now + 1000)).imported).toBe(0)
  forget(ctx, id)
  appendFileSync(path, answer('已通过检查', now + 2000))
  expect((await importCodexProgress(ctx, now + 2000)).imported).toBe(0)
  expect(memories()).toEqual([])
})
it('imports only review or accepted workbench run summaries even when local sessions are unavailable', async () => {
  enable()
  vi.stubEnv('CODEX_HOME', join(root, 'absent'))
  write(ctx, "INSERT INTO issues VALUES('i','p','登录','doing',NULL,1,1,NULL,NULL,NULL)")
  for (const status of ['review', 'accepted', 'interrupted', 'discarded', 'failed']) {
    write(
      ctx,
      "INSERT INTO runs(id,issueId,projectId,repoId,goal,acceptance,status,summary,createdAt,updatedAt) VALUES(?,'i','p','r','不要记录目标','不要记录要求',?,'已修复登录',?,?)",
      status,
      status,
      since,
      since,
    )
  }
  expect(await importCodexProgress(ctx, now)).toMatchObject({ imported: 2, unavailable: true })
  expect(
    memories()
      .map((m) => m.text)
      .sort(),
  ).toEqual(['Codex · 执行 accepted（已验收） · 已修复登录', 'Codex · 执行 review（待验收） · 已修复登录'])
  expect(one(ctx, 'SELECT status FROM issues')).toEqual({ status: 'doing' })
})
it('runs once at night, does not feed the source into AI Dream, and honors opt-out while reading', async () => {
  file('test', answer('已完成订阅改造'))
  enable()
  const pending = importCodexProgress(ctx, now)
  saveSettings(ctx, defaults)
  expect((await pending).imported).toBe(0)
  saveSettings(ctx, { ...defaults, codexSessions: true, dream: true })
  write(ctx, "INSERT INTO messages VALUES('m','p','user','近期进度',?)", now)
  const model = vi.fn(async () => '{}')
  await tick(ctx, now, { model })
  await tick(ctx, now + 1000, { model })
  expect(memories()).toHaveLength(1)
  expect(model).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(model.mock.calls)).not.toContain('已完成订阅改造')
})
