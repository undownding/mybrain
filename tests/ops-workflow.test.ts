import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, it, expect, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'
import { openSpace, all, one, write, settings, saveSettings, setSecret } from '../server/db.ts'
import { runNext } from '../server/tasks.ts'
import { runMaterials } from '../server/agent-codex.ts'
import { publishDueReminders } from '../server/ops-reminders.ts'
import { toolContext } from '../server/chat-tools.ts'
import type { Space, ChatOperation, Issue, Run } from '../server/contracts.ts'

let app: Awaited<ReturnType<typeof buildApp>>,
  root: string,
  ctx: Space,
  projectId: string,
  other: string,
  repoId: string
const headers = { origin: 'http://localhost', host: 'localhost', cookie: '' }
const post = (path: string, payload: object) =>
  app.inject({ method: 'POST', url: '/api/work/' + path, headers, payload })
const get = (path: string) => app.inject({ url: '/api/work/' + path, headers })
type Prompt = {
  instructions: string
  input: { type: string; output?: string }[]
  tools: { tools: { name: string }[] }[]
}
const requests: Prompt[] = []
const replies: Response[] = []
function calls(...tools: [string, object][]) {
  const output = tools.map(([name, args]) => ({
    type: 'function_call',
    name,
    namespace: 'mybrain',
    call_id: randomUUID(),
    arguments: JSON.stringify(args),
  }))
  replies.push(
    new Response(
      'data: ' +
        JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } }) +
        '\n\n',
    ),
  )
}
function answer(text = '请核对结果') {
  replies.push(
    new Response(
      'data: ' +
        JSON.stringify({ type: 'response.output_text.delta', delta: text }) +
        '\n\ndata: {"type":"response.completed"}\n\n',
    ),
  )
}
const results = () =>
  requests
    .at(-1)!
    .input.filter((x) => x.type === 'function_call_output')
    .map((x) => JSON.parse(x.output!))
const cards = async (scope = 'today'): Promise<ChatOperation[]> =>
  (await get(scope === 'today' ? 'chat' : 'today')).json().messages.at(-1)?.operations ?? []
async function decide(op: ChatOperation, decision = 'confirm', scope = 'today'): Promise<ChatOperation> {
  const r = await post('chat/actions', { id: op.id, decision, scope })
  expect(r.statusCode).toBe(200)
  return r.json().operation
}
const file = (name: string, text: string) => ({ name, data: Buffer.from(text).toString('base64') })
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mb-ops-'))
  requests.length = 0
  replies.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (url === 'https://api.github.com/repos/example/demo-cloud/pulls/42')
        return Response.json({
          title: '书签同步',
          number: 42,
          state: 'open',
          updated_at: new Date().toISOString(),
          body: '独立核验内容',
          head: { ref: 'bookmarks' },
        })
      requests.push(JSON.parse(String(init.body)))
      return replies.shift() ?? new Response(null, { status: 500 })
    }),
  )
  app = await buildApp(root)
  ctx = openSpace('work', root)
  const auth = authDB(root)
  headers.cookie = ''
  const login = await app.inject({
    url: '/api/pair',
    method: 'POST',
    headers,
    payload: { code: newCode(auth) },
  })
  auth.close()
  headers.cookie = 'mb=' + login.cookies.find((c) => c.name === 'mb')!.value
  projectId = (
    await post('projects', {
      name: 'demo-cloud',
      description: '示例阅读器',
      groupName: '个人',
      color: '#ff1234',
    })
  ).json().id
  other = (await post('projects', { name: 'other' })).json().id
  await post('repos', { projectId, slug: 'example/demo-cloud', path: '/mock/demo-cloud' })
  repoId = one<{ id: string }>(ctx, 'SELECT id FROM repos')!.id
  saveSettings(ctx, { ...settings(ctx), model: 'demo', codexSessions: false })
  setSecret(ctx, 'github', 'test-credential')
  writeFileSync(
    join(ctx.dir, 'credentials', 'siwc.json'),
    JSON.stringify({
      sub: 'tester',
      clientId: 'oaiapp_demo',
      tokens: {
        access: 'mock-access',
        refresh: 'mock-refresh',
        scopes: ['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'],
        expires: Date.now() + 1200000,
      },
    }),
  )
})
afterEach(async () => {
  ctx.db.close()
  await app.close()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})
it('从今日跨轮查原备忘与指定 PR，更新原事项、到时提醒、带资料派工并按执行证据验收', async () => {
  await post('chat', { mode: 'memo', text: 'demo-cloud 书签同步待联调' })
  const { id: issueId } = one<Issue>(ctx, 'SELECT * FROM issues')!
  const memoryId = one<{ id: string }>(ctx, 'SELECT id FROM memories')!.id
  calls(['list_projects', { query: 'demo-cloud' }])
  calls(['search_memories', { projectId, query: '书签' }], ['get_pull_request', { repoId, number: 42 }])
  calls(['get_memory', { memoryId }])
  answer('找到书签同步原话与 PR')
  await post('chat', { text: '查 demo-cloud 上次 书签同步的备忘和 PR #42' })
  const tools = requests[0].tools[0].tools.map((t) => t.name)
  expect(tools).toContain('get_run')
  expect(tools).not.toContain('confirm')
  expect(requests[0].instructions).toContain(memoryId)
  expect(results()[1][0].issueId).toBe(issueId)
  expect(results()[2].pull.body).toBe('独立核验内容')
  expect(results()[3].source.text).toContain('同步待联调')
  const at = new Date(Date.now() + 3600000).toISOString()
  const prUrl = 'https://github.com/example/demo-cloud/pull/42'
  calls(
    ['update_issue', { issueId, status: 'doing', prUrl, dueAt: at }],
    ['create_reminder', { issueId, text: '检查书签同步进度', at }],
  )
  answer()
  await post('chat', { text: '关联这个 PR，标记为联调中，一小时后提醒我检查书签同步进度' })
  expect(requests.at(-2)!.instructions).toContain(issueId)
  const [update, reminder] = await cards()
  expect(one(ctx, 'SELECT status FROM issues')).toEqual({ status: 'inbox' })
  expect((await decide(update)).state).toBe('applied')
  expect((await decide(reminder)).state).toBe('applied')
  expect(all(ctx, 'SELECT status,prUrl,dueAt FROM issues')).toEqual([
    { status: 'doing', prUrl, dueAt: Date.parse(at) },
  ])
  await publishDueReminders(ctx, Date.parse(at))
  expect((await get('chat')).json().messages.at(-1).text).toContain('检查书签同步进度')
  calls(['list_attachments', { projectId }])
  answer('已看到方案')
  await post('chat', {
    text: '这是联调方案',
    shareAttachments: true,
    attachments: [file('联调.md', '约定测试覆盖断线恢复')],
  })
  const attachmentId = results()[0][0].id
  calls(['read_attachment', { attachmentId }])
  const task = {
    repoId,
    issueId,
    goal: '按书签同步方案验证断线恢复',
    acceptance: '移动端自动化用例通过',
    attachmentIds: [attachmentId],
  }
  calls(['dispatch_task', task], ['dispatch_task', task])
  answer()
  const req = { text: '按方案让 Codex 补测试', requestId: randomUUID() }
  await post('chat', req)
  expect(results()[0].text).toContain('断线恢复')
  const dispatch = await cards()
  expect(dispatch).toHaveLength(1)
  expect(dispatch[0].detail).toContain('原事项')
  expect(dispatch[0].detail).toContain(task.acceptance)
  expect(dispatch[0].detail).toContain('联调.md')
  expect(all(ctx, 'SELECT * FROM runs')).toEqual([])
  expect((await post('chat', req)).body).toContain('duplicate')
  expect(
    (
      await post('chat/actions', {
        id: dispatch[0].id,
        scope: 'today',
        decision: 'confirm',
        payload: { goal: '替换目标' },
      })
    ).statusCode,
  ).toBe(400)
  await Promise.all([decide(dispatch[0]), decide(dispatch[0])])
  expect(all(ctx, 'SELECT issueId,status FROM runs')).toEqual([{ issueId, status: 'queued' }])
  const runId = one<Run>(ctx, 'SELECT * FROM runs')!.id
  expect(
    await runNext(ctx, async (request) => {
      if (!JSON.stringify(runMaterials(request)).includes('约定测试覆盖断线恢复'))
        throw Error('missing material')
      request.event('command', 'pnpm test 通过')
      return { summary: '断线恢复用例通过', diff: '+ recoveryTest()' }
    }),
  ).toBe(true)
  calls(['list_runs', { issueId }], ['get_run', { runId }])
  answer('测试通过，等待验收')
  await post('chat', { text: '测试过了吗，给我看改动' })
  expect(results()[1]).toMatchObject({
    summary: '断线恢复用例通过',
    diff: '+ recoveryTest()',
    status: 'review',
  })
  calls(['run_action', { runId, action: 'accept' }])
  answer()
  await post('chat', { text: '验收这次测试' })
  expect(one(ctx, 'SELECT status FROM issues')).toEqual({ status: 'review' })
  expect((await decide((await cards())[0])).state).toBe('applied')
  expect(all(ctx, 'SELECT id,status FROM issues')).toEqual([{ id: issueId, status: 'done' }])
  expect(one(ctx, 'SELECT status FROM runs')).toEqual({ status: 'accepted' })
  expect(one(ctx, 'PRAGMA foreign_key_check')).toBeUndefined()
})
it('派工可分别填写标题与正文，旧调用按完整目标查重', async () => {
  async function dispatch(goal: string, title?: string) {
    calls(['dispatch_task', { repoId, title, goal, acceptance: '检查结果' }])
    answer()
    await post('chat', { text: '请派工' })
    const [card] = await cards()
    if (card) expect((await decide(card)).state).toBe('applied')
    return card
  }
  const initial = '检查登录\n' + '重试'.repeat(1200)
  expect(await dispatch(initial)).toBeDefined()
  expect(await dispatch(initial)).toBeUndefined()
  expect(results()[0]).toHaveProperty('error')
  const other = initial + '另一个平台'
  expect(await dispatch(other)).toBeDefined()
  expect(await dispatch('验证附件上传', '附件检查')).toBeDefined()
  const rows = all(
    ctx,
    `SELECT i.title,b.body,r.goal,r.title task FROM issues i JOIN issue_bodies b ON i.id=b.issueId
     JOIN runs r ON r.issueId=i.id ORDER BY i.rowid`,
  )
  expect(rows).toEqual([
    { title: '检查登录', body: initial, goal: initial, task: '检查登录' },
    { title: '检查登录', body: other, goal: other, task: '检查登录' },
    { title: '附件检查', body: '验证附件上传', goal: '验证附件上传', task: '附件检查' },
  ])
})
it('拒绝越权、旧卡、重置和模型伪造权限，项目局部补丁保留其他字段', async () => {
  calls(['update_project', { projectId, name: 'demo-next' }], ['list_projects', {}])
  answer()
  await post('chat', { text: '改名' })
  const [card] = await cards()
  expect((await decide(card)).state).toBe('applied')
  expect(one(ctx, 'SELECT * FROM projects WHERE id=?', projectId)).toMatchObject({
    groupName: '个人',
    description: '示例阅读器',
    color: '#ff1234',
    name: 'demo-next',
  })
  calls(
    ['create_issue', { projectId: other, title: '越权' }],
    ['update_project', { projectId, groupName: '工作', confirm: true }],
    ['get_settings', {}],
  )
  answer()
  await post('conversations', { projectId, text: '检查设置' })
  expect(results()[0]).toHaveProperty('error')
  expect(results()[1]).toHaveProperty('error')
  expect(results()[2].githubKeyConfigured).toBe(true)
  expect(await cards(projectId)).toHaveLength(0)
  calls([
    'group_projects',
    {
      items: [
        { projectId: other, groupName: '娱乐' },
        { projectId, groupName: '工作' },
      ],
    },
  ])
  answer()
  await post('chat', { text: '修改分组' })
  const [stale] = await cards()
  write(ctx, "UPDATE projects SET name='moved' WHERE id=?", projectId)
  expect((await decide(stale)).state).toBe('failed')
  expect(one(ctx, 'SELECT groupName FROM projects WHERE id=?', other)).toEqual({ groupName: '工作' })
  calls(
    ['create_issue', { projectId, title: '不再需要' }],
    ['create_issue', { projectId, title: '重置后不可用' }],
  )
  answer()
  await post('chat', { text: '准备两项' })
  const [cancel, pending] = await cards()
  expect((await decide(cancel, 'reject')).state).toBe('rejected')
  expect((await decide(cancel)).state).toBe('rejected')
  await post('chat', { text: '/reset' })
  expect((await decide(pending)).state).toBe('expired')
  expect(toolContext(ctx, 'today')).not.toContain('update_project')
  expect(all(ctx, 'SELECT * FROM issues')).toEqual([])
})
it('仅本地资料、旧凭据、未启用的会话摘要及其他项目的共享附件不进入模型', async () => {
  const hidden = 'sk-proj-staleFakeTokenQwerty'
  write(ctx, "INSERT INTO memories VALUES('codex',?,'Codex · 隐私记录',NULL,'summary',1,1,1,1)", projectId)
  write(ctx, "INSERT INTO messages VALUES('old',?,'user',?,1)", projectId, hidden)
  write(ctx, 'UPDATE projects SET description=? WHERE id=?', hidden, projectId)
  await post('conversations', {
    projectId,
    mode: 'memo',
    attachments: [file('隐藏文件名.md', '仅本机秘密')],
  })
  const id = one<{ id: string }>(ctx, 'SELECT id FROM chat_attachments')!.id
  const memoryId = one<{ id: string }>(ctx, "SELECT id FROM memories WHERE kind='note'")!.id
  answer()
  await post('conversations', {
    projectId: other,
    text: '资料',
    shareAttachments: true,
    attachments: [file('其他项目.md', '其他项目文件')],
  })
  const otherFile = one<{ id: string }>(ctx, 'SELECT id FROM chat_attachments WHERE share=1')!.id
  requests.length = 0
  calls(
    ['get_memory', { memoryId }],
    ['search_memories', {}],
    ['get_memory', { memoryId: 'codex' }],
    ['list_attachments', {}],
    ['read_attachment', { attachmentId: id }],
    ['read_attachment', { attachmentId: otherFile }],
    ['dispatch_task', { repoId, attachmentIds: [id], goal: '伪造派工', acceptance: '无' }],
  )
  answer()
  await post('conversations', { projectId, text: '查文档' })
  expect(results()[0].files).toEqual([])
  for (const i of [2, 4, 5, 6]) expect(results()[i]).toHaveProperty('error')
  expect(results()[3]).toEqual([])
  expect(JSON.stringify(requests)).not.toMatch(/隐藏文件名|仅本机秘密|其他项目文件|隐私记录|staleFakeToken/)
  expect(await cards(projectId)).toEqual([])
})
it('备忘原文以外的内容先预览，编辑和遗忘后仍有不含旧内容的回执', async () => {
  const text = '书签已同步'
  calls([
    'save_memo',
    { projectId, quote: text, summary: '外部工具捏造的事实', kind: 'fact', track: false },
  ])
  answer()
  await post('conversations', { projectId, text })
  expect(all(ctx, 'SELECT * FROM memories')).toEqual([])
  await decide((await cards(projectId))[0], 'reject', projectId)
  await post('conversations', { mode: 'memo', projectId, text })
  const memoryId = one<{ id: string }>(ctx, 'SELECT id FROM memories')!.id
  for (const tool of ['update_memory', 'forget_memory']) {
    calls([
      tool,
      tool === 'update_memory' ? { memoryId, text: '核对书签同步状态', pinned: true } : { memoryId },
    ])
    answer()
    await post('conversations', { projectId, text: '核对书签' })
    const [op] = await cards(projectId)
    expect((await decide(op, 'confirm', projectId)).state).toBe('applied')
    expect((await cards(projectId))[0]).toMatchObject({
      state: 'applied',
      detail: '相关记忆已更正或移除。',
    })
  }
  expect(all(ctx, 'select id from memories')).toEqual([])
})
