import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { bindOperations, chatTools, decide, toolContext } from '../server/chat-tools.ts'
import type { Space } from '../server/contracts.ts'
import { all, one, openSpace, setSecret, settings, write } from '../server/db.ts'

let root: string, ctx: Space
const slug = 'org/mobile'
const repoId = 'bound'
const token = 'offline-github-secret'
const api = 'https://api.github.com/repos/' + slug + '/pulls'
const request = vi.fn<typeof fetch>()
function pull(changes: object = {}) {
  return {
    title: '修改布局',
    number: 42,
    state: 'open',
    updated_at: new Date(Date.now() - 3000).toISOString(),
    body: '私有变更说明',
    head: { sha: 'a'.repeat(40), ref: 'fix/layout' },
    base: { repo: { full_name: slug } },
    ...changes,
  }
}
function thread(scope = 'today', text = '查看工作台') {
  function message(role: string, body: string, replyTo?: string | number) {
    if (scope === 'today')
      return Number(
        write(
          ctx,
          'INSERT INTO today_messages(role,text,createdAt,replyTo) VALUES(?,?,?,?)',
          role,
          body,
          Date.now(),
          replyTo ?? null,
        ).lastInsertRowid,
      )
    const id = randomUUID()
    write(ctx, 'INSERT INTO messages VALUES(?,?,?,?,?)', id, scope, role, body, Date.now())
    return id
  }
  const userId = message('user', text)
  const { invoke } = chatTools(ctx, scope, userId, text, () => true)
  async function propose(name: string, args: object) {
    const result = await invoke(name, args)
    expect(result).toMatchObject({ state: 'pending' })
    const replyId = message('assistant', '请确认', userId)
    const [card] = bindOperations(ctx, scope, userId, replyId)
    expect(card).toMatchObject({ tool: name, state: 'pending' })
    return {
      card,
      result,
      confirm: async (decision = 'confirm') =>
        (await decide(ctx, { id: card.id, scope, decision })).operation,
    }
  }
  return { invoke, propose }
}
function git(name: string, slug: string) {
  const path = join(root, 'work', name)
  const dir = join(path, '.git')
  for (const part of ['objects', 'refs']) mkdirSync(join(dir, part), { recursive: true })
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(
    join(dir, 'config'),
    '[remote "origin"]\n url = https://user:fixture-only@github.com/' + slug + '.git\n',
  )
  return path
}
function session(cwd: string) {
  const dir = join(root, 'codex', 'sessions', '2026', '01', '01')
  mkdirSync(dir, { recursive: true })
  const id = randomUUID()
  writeFileSync(
    join(dir, 'rollout-' + id + '.jsonl'),
    [
      { type: 'session_meta', payload: { cwd, id, source: 'cli', base_instructions: 'fixture-only' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '私有对话' } },
      {
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: { type: 'task_complete', last_agent_message: '已完成隐私验证。' },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  )
}
type Candidate = { id: string; name: string; groupName: string; slug: string; status: string }
async function preview() {
  const result = await thread().invoke('discover_projects', {})
  expect(result).toMatchObject({ unavailable: false })
  expect(JSON.stringify(result)).not.toContain(root)
  expect(JSON.stringify(result)).not.toMatch(/fixture-only|私有对话|隐私验证/)
  return (result as { candidates: Candidate[] }).candidates
}
function selection({ id, name, groupName }: Candidate) {
  return { items: [{ id, name, groupName }] }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-ops-evidence-'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex'))
  vi.stubGlobal('fetch', request)
  request.mockRejectedValue(Error('禁止外部请求'))
  ctx = openSpace('personal', root)
  setSecret(ctx, 'github', token)
  for (const project of ['p', 'q'])
    write(ctx, "INSERT INTO projects VALUES(?,?,'','工作','#123456',1,1)", project, '项目' + project)
  write(ctx, "INSERT INTO repos VALUES(?,'p',?,'')", repoId, slug)
  write(ctx, "INSERT INTO repos VALUES('other','q','org/other','')")
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  request.mockReset()
  ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})

describe('通过会话按编号查询 GitHub PR', () => {
  it('只请求指定仓库和编号，保留来源，不将会话凭据或 PR 正文带入下一轮', async () => {
    const args = { repoId, number: 42 }
    request.mockResolvedValueOnce(Response.json(pull()))
    const result = await thread('p').invoke('get_pull_request', args)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      api + '/42',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: 'Bearer ' + token }),
      }),
    )
    expect(result).toMatchObject({
      projectId: 'p',
      repoId,
      pull: {
        number: 42,
        source: 'github',
        title: '修改布局',
        body: '私有变更说明',
        branch: 'fix/layout',
        url: 'https://github.com/' + slug + '/pull/42',
      },
    })
    expect(JSON.stringify(result)).not.toContain(token)
    const context = toolContext(ctx, 'p')
    expect(context).toContain(repoId)
    expect(context).not.toContain(token)
    expect(context).not.toContain('私有变更说明')
    expect(all(ctx, 'SELECT * FROM pulls')).toEqual([])
    expect(all(ctx, 'SELECT * FROM chat_operations')).toEqual([])
  })

  it('拒绝越界仓库、非法编号和任意外部 URL，不触发网络访问', async () => {
    const { invoke } = thread('q')
    for (const args of [
      { repoId, number: 42 },
      { repoId: 'other', number: -1 },
      { repoId: 'other', number: 1.1 },
      { repoId: 'other', number: 1, url: 'https://example.com' },
    ])
      expect(await invoke('get_pull_request', args)).toMatchObject({ error: expect.any(String) })
    expect(await invoke('sync_prs', { projectId: 'p' })).toMatchObject({ error: expect.any(String) })
    expect(await invoke('review_work', { projectId: 'p' })).toMatchObject({ error: expect.any(String) })
    expect(request).not.toHaveBeenCalled()
  })

  it('不采用编号、源仓库不匹配或含密钥的响应，也不把失败解释为没有 PR', async () => {
    const args = { repoId, number: 42 }
    for (const data of [pull({ number: 1 }), pull({ base: { repo: { full_name: 'org/other' } } })]) {
      request.mockResolvedValueOnce(Response.json(data))
      expect(await thread().invoke('get_pull_request', args)).toMatchObject({
        pull: { source: 'unavailable', warning: expect.any(String) },
      })
    }
    request.mockResolvedValueOnce(Response.json(pull({ body: 'api_key=private-example' })))
    expect(await thread().invoke('get_pull_request', args)).toMatchObject({ error: expect.any(String) })
    expect(toolContext(ctx, 'today')).not.toContain('private-example')
    write(ctx, "INSERT INTO pulls VALUES(?,42,'旧标题','old-url','旧正文','open',1)", slug)
    request.mockResolvedValueOnce(new Response('denied', { status: 403 }))
    expect(await thread().invoke('get_pull_request', args)).toMatchObject({
      pull: { source: 'stale', cached: { title: '旧标题', updatedAt: 1 }, warning: expect.any(String) },
    })
  })

  it.each(['切换绑定', '撤销凭据'])('查询期间%s，丢弃原始响应', async (change) => {
    request.mockImplementationOnce(async () => {
      if (change === '切换绑定') write(ctx, "UPDATE repos SET slug='org/new' WHERE id=?", repoId)
      else setSecret(ctx, 'github', '')
      return Response.json(pull())
    })
    const result = await thread('p').invoke('get_pull_request', { repoId, number: 42 })
    expect(JSON.stringify(result)).not.toContain('私有变更说明')
    expect(JSON.stringify(result)).not.toContain('"source":"github"')
  })
})

describe('按项目同步 PR、快照和建议', () => {
  it('只核查本项目，其他项目不产生建议或网络流量', async () => {
    write(ctx, "INSERT INTO issues VALUES('i','q','其他项目的阻塞','blocked',NULL,1,1,NULL,NULL,NULL)")
    request.mockImplementation(async () => Response.json([pull()]))
    const { invoke } = thread('p')
    expect(await invoke('sync_prs', {})).toMatchObject([
      { repoId, projectId: 'p', slug, lastComplete: expect.any(Number), error: '' },
    ])
    expect(request).toHaveBeenCalledTimes(2)
    for (const [url] of request.mock.calls)
      expect(String(url)).toMatch(
        /^https:\/\/api\.github\.com\/repos\/org\/mobile\/pulls\?state=(all|open)&/,
      )
    expect(all(ctx, 'SELECT projectId FROM suggestions')).toEqual([])
    expect(await invoke('list_pulls', { query: '布局' })).toMatchObject([
      { slug, number: 42, title: '修改布局', projectId: 'p' },
    ])
    expect(await thread('q').invoke('list_pulls', {})).toEqual([])
    expect(await thread('q').invoke('list_pulls', { repoId })).toMatchObject({ error: expect.any(String) })
    request.mockResolvedValueOnce(new Response('', { status: 500 }))
    expect(await invoke('sync_prs', {})).toMatchObject([{ repoId, error: expect.stringContaining('500') }])
    expect(await invoke('list_pulls', {})).toMatchObject([{ number: 42 }])
  })

  it('同一仓库在老数据中由多个项目共用时，不按其他项目明示的编号查询', async () => {
    write(ctx, "INSERT INTO repos VALUES('old-binding','q',?,'')", slug)
    write(
      ctx,
      "INSERT INTO issues VALUES('other-issue','q','另一个项目','todo',NULL,1,1,NULL,NULL,?)",
      'https://github.com/' + slug + '/pull/99',
    )
    request.mockImplementation(async () => Response.json([]))
    await thread('p').invoke('sync_prs', {})
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.every(([url]) => String(url).startsWith(api + '?'))).toBe(true)
  })
})

describe('仓库绑定和解除', () => {
  it('要求准确的用户路径、项目和确认，拒绝前缀命中和越界', async () => {
    const path = git('new', 'org/new')
    const data = { projectId: 'p', slug: 'org/new', path }
    for (const text of ['绑定仓库', '绑定 ' + path + '-dev', '绑定 ' + path + '/subdir'])
      expect(await thread('p', text).invoke('bind_repo', data)).toMatchObject({ error: expect.any(String) })
    expect(await thread('q', '绑定 ' + path).invoke('bind_repo', data)).toMatchObject({
      error: expect.any(String),
    })
    const refused = await thread('p', '绑定 ' + path).propose('bind_repo', data)
    expect((await refused.confirm('reject'))?.state).toBe('rejected')
    const { card, result, confirm } = await thread('p', '绑定 ' + path).propose('bind_repo', data)
    expect(JSON.stringify(result)).not.toContain(path)
    expect(card.detail).toContain(path)
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', path)).toBeUndefined()
    expect((await confirm())?.state).toBe('applied')
    expect((await confirm())?.state).toBe('applied')
    const rows = all<{ id: string }>(ctx, 'SELECT * FROM repos WHERE path=?', path)
    expect(rows).toMatchObject([{ slug: data.slug, projectId: 'p' }])
    expect(toolContext(ctx, 'p')).not.toContain(path)
    const args = { repoId: rows[0].id }
    expect(await thread('q').invoke('unbind_repo', args)).toMatchObject({ error: expect.any(String) })
    write(ctx, "INSERT INTO pulls VALUES (?,42,'旧记录','旧链接','','open',1)", data.slug)
    const unbind = await thread('p').propose('unbind_repo', args)
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', path)).toBeTruthy()
    expect((await unbind.confirm())?.state).toBe('applied')
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', path)).toBeUndefined()
    expect(one(ctx, 'SELECT 1 FROM pulls WHERE slug=?', data.slug)).toBeUndefined()
    expect(
      one(ctx, 'SELECT 1 FROM discovery_ignored WHERE path=? AND slug=?', path, data.slug),
    ).toBeTruthy()
    expect(existsSync(join(path, '.git', 'HEAD'))).toBe(true)
    expect(request).not.toHaveBeenCalled()
  })

  it('变更时复核远端、项目和原绑定，阻止错误覆盖', async () => {
    const path = git('new', 'org/new')
    const data = { projectId: 'p', slug: 'org/new', path }
    const card = await thread('p', '绑定 ' + path).propose('bind_repo', data)
    git('new', 'org/replaced')
    expect((await card.confirm())?.state).toBe('failed')
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', path)).toBeUndefined()
    const first = await thread('p').propose('unbind_repo', { repoId })
    write(ctx, "UPDATE projects SET name='改名' WHERE id='p'")
    expect((await first.confirm())?.state).toBe('failed')
    const second = await thread('p').propose('unbind_repo', { repoId })
    write(ctx, "UPDATE repos SET slug='org/replaced' WHERE id=?", repoId)
    expect((await second.confirm())?.state).toBe('failed')
    expect(one(ctx, 'SELECT slug FROM repos WHERE id=?', repoId)).toMatchObject({ slug: 'org/replaced' })
    expect(all(ctx, 'SELECT * FROM discovery_ignored')).toEqual([])
  })
})

describe('发现项目和一次性 Dream', () => {
  it('只在今日预览仓库元数据，仅按确认选择导入，保持定时设置不变', async () => {
    const cwd = git('design', 'org/design')
    session(cwd)
    const prev = settings(ctx)
    const project = thread('p')
    for (const name of ['discover_projects', 'manual_dream'])
      expect(await project.invoke(name, {})).toMatchObject({ error: expect.any(String) })
    const [candidate] = await preview()
    expect(candidate).toMatchObject({ status: 'new', slug: 'org/design', groupName: '工作' })
    expect(all(ctx, 'SELECT * FROM projects')).toHaveLength(2)
    expect(all(ctx, 'SELECT * FROM memories')).toEqual([])
    const args = selection({ ...candidate, groupName: '个人', name: '新设计' })
    expect(await project.invoke('import_projects', args)).toMatchObject({ error: expect.any(String) })
    const card = await thread().propose('import_projects', args)
    expect(card.card.detail).toContain(cwd)
    expect(JSON.stringify(card.result)).not.toContain(cwd)
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', cwd)).toBeUndefined()
    expect((await card.confirm())?.state).toBe('applied')
    expect(
      one(
        ctx,
        'SELECT p.name,p.groupName FROM projects p JOIN repos r ON p.id=r.projectId WHERE r.path=?',
        cwd,
      ),
    ).toMatchObject({ name: '新设计', groupName: '个人' })
    expect((await preview())[0].status).toBe('linked')
    expect(await thread().invoke('import_projects', args)).toMatchObject({ error: expect.any(String) })
    expect(all(ctx, 'SELECT * FROM memories')).toEqual([])
    const dream = await thread().propose('manual_dream', {})
    expect(all(ctx, 'SELECT * FROM memories')).toEqual([])
    expect((await dream.confirm())?.state).toBe('applied')
    expect(one(ctx, 'SELECT text FROM memories')).toMatchObject({
      text: expect.stringContaining('隐私验证'),
    })
    const context = toolContext(ctx, 'today')
    expect(context).not.toMatch(/私有对话|隐私验证|fixture-only/)
    expect(context).not.toContain(cwd)
    expect(settings(ctx)).toEqual(prev)
    expect(request).not.toHaveBeenCalled()
  })

  it('不按过时预览导入，Dream 也要求仓库范围未变', async () => {
    const cwd = git('fresh', 'org/fresh')
    session(cwd)
    const [candidate] = await preview()
    const card = await thread().propose('import_projects', selection(candidate))
    git('fresh', 'org/replaced')
    expect((await card.confirm())?.state).toBe('failed')
    expect(one(ctx, 'SELECT 1 FROM repos WHERE path=?', cwd)).toBeUndefined()
    const dream = await thread().propose('manual_dream', {})
    write(ctx, "UPDATE repos SET slug='org/replaced' WHERE id=?", repoId)
    expect((await dream.confirm())?.state).toBe('failed')
    expect(all(ctx, 'SELECT * FROM memories')).toEqual([])
    expect(all(ctx, 'SELECT * FROM projects')).toHaveLength(2)
  })

  it('只补充已有空分组项目的本地路径，不重命名或迁移分组', async () => {
    write(ctx, "UPDATE projects SET groupName='' WHERE id='p'")
    const cwd = git('mobile', slug)
    session(cwd)
    const [candidate] = await preview()
    expect(candidate).toMatchObject({ status: 'bind', name: '项目p', groupName: '' })
    expect(
      await thread().invoke('import_projects', selection({ ...candidate, groupName: '个人' })),
    ).toMatchObject({ error: expect.any(String) })
    const card = await thread().propose('import_projects', selection(candidate))
    expect((await card.confirm())?.state).toBe('applied')
    expect(one(ctx, 'SELECT * FROM repos WHERE id=?', repoId)).toMatchObject({
      projectId: 'p',
      path: cwd,
      slug,
    })
    expect(all(ctx, 'SELECT * FROM projects')).toHaveLength(2)
  })
})
