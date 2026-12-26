import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  existsSync,
  rmSync,
  statSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
  copyFileSync,
} from 'node:fs'
import TOML from '@iarna/toml'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SignJWT, generateKeyPair, exportJWK } from 'jose'
import { chat, connected, discard, execute } from '../server/agent.ts'
import { codexTurn } from '../server/agent-codex.ts'
import { beginLogin, logout, accessToken } from '../server/agent-auth.ts'
import { defaults, openSpace, write } from '../server/db.ts'
import { previewGit } from '../server/task-git.ts'
import { propose } from '../server/tasks.ts'
import type { AgentRequest, Repo, Run, Space } from '../server/contracts.ts'
import type { Activity } from '../server/chat-activity.ts'

let root: string, ctx: Space, repo: Repo, run: Run
const scope = 'offline_access resource.invoke chatgpt.tokens.use.direct'
const key = 'mock-subscription-do-not-log'
const messages = [{ role: 'user', text: '分析近期进展' }] as const
function credentials(expires = Date.now() + 1_200_000) {
  writeFileSync(
    join(ctx.dir, 'credentials', 'siwc.json'),
    JSON.stringify({
      sub: 'tester',
      clientId: 'oaiapp_demo',
      tokens: { access: key, refresh: 'mock-refresh', scopes: scope.split(' '), expires },
    }),
  )
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-test-'))
  // Even the opt-in real CLI test must never load the developer's Codex
  // configuration, credentials, extensions or session history.
  vi.stubEnv('HOME', join(root, 'user'))
  vi.stubEnv('CODEX_HOME', undefined)
  mkdirSync(join(root, 'user', '.codex'), { recursive: true })
  ctx = openSpace('work', root)
  repo = { id: 'repo', projectId: 'project', slug: 'demo/test', path: join(root, 'source') }
  run = {
    id: 'run-1',
    repoId: repo.id,
    projectId: repo.projectId,
    issueId: 'issue',
    status: 'running',
    threadId: null,
    worktree: null,
    title: 'modify',
    goal: 'modify',
    acceptance: 'test',
    diff: '',
    summary: '',
    createdAt: 0,
    updatedAt: 0,
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  ctx.db.close()
  rmSync(root, { force: true, recursive: true })
})

it('performs loopback OAuth with PKCE, validated identity, scoped private registration and revocation', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const issuer = 'https://auth.openai.com'
  const clientId = 'oaiapp_test'
  let url: URL
  const mock = vi.fn(async (address: string, options: RequestInit) => {
    const params = options.body as URLSearchParams
    switch (String(address)) {
      case issuer + '/api/accounts/oauth/token': {
        expect(params.get('client_id')).toEqual(clientId)
        expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toEqual(
          url.searchParams.get('code_challenge'),
        )
        const jwt = await new SignJWT({ nonce: url.searchParams.get('nonce') })
          .setProtectedHeader({ alg: 'RS256' })
          .setAudience(clientId)
          .setIssuer(issuer)
          .setExpirationTime('5m')
          .setSubject('test-user')
          .sign(privateKey)
        return Response.json({
          id_token: jwt,
          scope,
          access_token: key,
          refresh_token: 'refresh',
          expires_in: 3600,
        })
      }
      case issuer + '/.well-known/openid-configuration':
        return Response.json({
          issuer,
          jwks_uri: issuer + '/jwks',
          revocation_endpoint: issuer + '/revoke',
        })
      case issuer + '/jwks':
        return Response.json({ keys: [await exportJWK(publicKey)] })
      case issuer + '/revoke':
        expect(params.get('token')).toBe('refresh')
        return new Response('')
      default:
        throw Error('Unexpected request')
    }
  })
  vi.stubGlobal('fetch', mock)
  const redirect = 'http://127.0.0.1:4317/auth/callback'
  const attempt = beginLogin(ctx, redirect)
  url = new URL(attempt.url)
  expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client')
  expect(url.searchParams.get('redirect_uri')).toBe(redirect)
  const callback = new URLSearchParams({
    code: 'code',
    state: url.searchParams.get('state')!,
    client_id: clientId,
  })
  await attempt.complete(callback, () => true)
  expect(connected(ctx)).toBe(true)
  expect(statSync(join(ctx.dir, 'credentials', 'siwc.json')).mode & 0o777).toBe(0o600)
  expect(await logout(ctx)).toBe(true)
  expect(connected(ctx)).toBe(false)
})

it('serializes refresh and preserves replacement token across concurrent callers', async () => {
  credentials(1)
  const send = vi.fn(async () =>
    Response.json({ scope, access_token: 'new', refresh_token: 'rotated', expires_in: 3600 }),
  )
  vi.stubGlobal('fetch', send)
  expect(await Promise.all([accessToken(ctx), accessToken(ctx)])).toEqual(['new', 'new'])
  expect(send).toHaveBeenCalledTimes(1)
  expect(readFileSync(join(ctx.dir, 'credentials', 'siwc.json'), 'utf8')).toContain('rotated')
})

function stream(...events: object[]) {
  return new Response(
    events.map((x) => 'event: response\r\ndata: ' + JSON.stringify(x) + '\r\n\r\n').join(''),
  )
}
const complete = { type: 'response.completed' }
const text = (delta: string) => ({ type: 'response.output_text.delta', delta })
const expression = (mood: string) => ({
  type: 'response.output_item.done',
  item: {
    namespace: 'mybrain',
    type: 'function_call',
    name: 'set_mood',
    arguments: JSON.stringify({ mood }),
  },
})
it('streams assistant deltas and dispatches only completed, valid mood calls', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        models: [
          { visibility: 'hide', slug: 'hidden' },
          { visibility: 'list', slug: 'visible' },
        ],
      }),
    )
    .mockResolvedValueOnce(stream(expression('bad'), text('从'), expression('happy'), text('前'), complete))
  vi.stubGlobal('fetch', send)
  const delta = vi.fn(),
    mood = vi.fn()
  expect(await chat(ctx, '', 'instructions', [...messages], delta, mood)).toBe('从前')
  expect(delta.mock.calls).toEqual([['从'], ['前']])
  expect(mood.mock.calls).toEqual([['happy']])
  const [url, init] = send.mock.calls[1]
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(init.headers.Authorization).toBe('Bearer ' + key)
  expect(JSON.parse(init.body)).toMatchObject({
    model: 'visible',
    stream: true,
    store: false,
    tools: [{ type: 'namespace', name: 'mybrain', tools: [{ name: 'set_mood' }] }],
  })
})

it('publishes only bounded application activity while streaming, including tool duration and rejected calls', async () => {
  credentials()
  const updates: Activity[][] = []
  const start = {
    type: 'response.output_item.added',
    item: { type: 'function_call', name: 'set_mood', namespace: 'mybrain' },
  }
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        stream(
          { type: 'response.reasoning_text.delta', delta: 'sensitive-data' },
          { type: 'response.reasoning_summary_text.delta', delta: 'sensitive-data' },
          { type: 'response.output_item.done', item: { type: 'reasoning', summary: 'sensitive-data' } },
          { type: 'response.output_item.added', item: { type: 'function_call', name: 'sensitive-data' } },
          start,
          expression('sensitive-data'),
          start,
          expression('happy'),
          text('回复'),
          complete,
        ),
      ),
  )
  const mood = vi.fn()
  expect(
    await chat(ctx, 'demo', 'secret instructions', [...messages], undefined, mood, (a) => updates.push(a)),
  ).toBe('回复')
  expect(mood.mock.calls).toEqual([['happy']])
  expect(updates[0]).toMatchObject([{ kind: 'thinking', status: 'running' }])
  expect(updates[1].at(-1)).toMatchObject({ tool: 'mybrain.set_mood', status: 'running' })
  expect(updates.at(-1)).toMatchObject([
    { kind: 'thinking', status: 'done' },
    { kind: 'tool', status: 'error' },
    { kind: 'tool', status: 'done', detail: expect.stringContaining('开心') },
  ])
  for (const step of updates.at(-1)!) expect(step.endedAt!).toBeGreaterThanOrEqual(step.startedAt)
  expect(JSON.stringify(updates)).not.toMatch(
    /sensitive-data|secret instructions|分析近期进展|mock-subscription/,
  )
})
it('marks all outstanding operations failed on a malformed stream without revealing event payloads', async () => {
  credentials()
  const events: Activity[][] = []
  const init = { type: 'response.output_item.added', item: { type: 'function_call', name: 'set_mood' } }
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response('data: ' + JSON.stringify(init) + '\n\ndata: secret-payload-not-json\n\n'),
      ),
  )
  await expect(
    chat(ctx, 'demo', '', [...messages], undefined, vi.fn(), (a) => events.push(a)),
  ).rejects.toThrow('数据流格式异常')
  expect(events.at(-1)).toMatchObject([{ status: 'error' }, { status: 'error' }])
  expect(JSON.stringify(events)).not.toContain('secret-payload')
})
it('requests at most one tool-free followup for an expression-only response', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(expression('concerned'), complete))
    .mockResolvedValueOnce(stream(text('稍后核对。'), complete))
  vi.stubGlobal('fetch', send)
  expect(await chat(ctx, 'example', '', [...messages], undefined, vi.fn())).toBe('稍后核对。')
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.parse(send.mock.calls[1][1].body).tools).toBeUndefined()
})

const memoSummary = '演示应用 PR #42 正在调整，书签已同步。'

const definitions = ['lookup_project', 'save_memo'].map((name) => ({
  type: 'function' as const,
  name,
  label: name === 'save_memo' ? '保存备忘' : '查看项目',
  description: '测试工具',
  strict: true,
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['summary'],
    properties: { summary: { type: 'string' } },
  },
}))
function toolCall(name = 'save_memo', call_id = 'call_1', args: unknown = { summary: memoSummary }) {
  return {
    type: 'response.output_item.done',
    item: {
      namespace: 'mybrain',
      type: 'function_call',
      name,
      call_id,
      arguments: JSON.stringify(args),
    },
  }
}
it('can look up a project then propose a memo using only completed calls, returning results under the original call ids', async () => {
  credentials()
  const lookup = toolCall('lookup_project', 'call_project', { summary: '项目甲' })
  const note = toolCall()
  const moodCall = toolCall('set_mood', 'call_mood', { mood: 'happy' })
  const thought = {
    type: 'reasoning',
    id: 'rs_01',
    encrypted_content: 'opaque-continuation',
    summary: ['do-not-expose'],
    content: ['do-not-expose'],
  }
  const preface = {
    type: 'message',
    role: 'assistant',
    phase: 'commentary',
    content: [{ type: 'output_text', text: '我会查找项目。' }],
  }
  const first = stream(
    { type: 'response.output_item.done', item: thought },
    { type: 'response.output_item.done', item: preface },
    { ...lookup, type: 'response.output_item.added' },
    lookup,
    { ...complete, response: { status: 'completed', output: [thought, preface, lookup.item] } },
  )
  const send = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(stream(text('已经提交'), moodCall, note, complete))
    .mockResolvedValueOnce(stream(text('待确认。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ projectId: 'p1' })
    .mockResolvedValueOnce({ state: 'pending' })
  const delta = vi.fn(),
    mood = vi.fn()
  const steps: Activity[][] = []
  const answer = await chat(ctx, 'demo', '', [...messages], delta, mood, (s) => steps.push(s), {
    definitions,
    invoke,
  })
  expect(answer).toBe('待确认。')
  expect(delta.mock.calls).toEqual([['待确认。']])
  expect(mood.mock.calls).toEqual([['happy']])
  expect(invoke.mock.calls).toEqual([
    ['lookup_project', { summary: '项目甲' }],
    ['save_memo', { summary: memoSummary }],
  ])
  const payloads = send.mock.calls.map(([, opts]) => JSON.parse(opts.body))
  expect(payloads).toHaveLength(3)
  for (const payload of payloads) {
    expect(payload).toMatchObject({
      stream: true,
      store: false,
      tools: [
        {
          type: 'namespace',
          name: 'mybrain',
          tools: [{ name: 'set_mood' }, { name: 'lookup_project' }, { name: 'save_memo' }],
        },
      ],
    })
    expect(payload.previous_response_id).toBeUndefined()
    expect(payload.tools[0].tools[2].label).toBeUndefined()
    expect(payload.instructions).toContain('待确认')
    expect(JSON.stringify(payload)).not.toContain('do-not-expose')
  }
  expect(payloads[1].input).toMatchObject([
    { role: 'user' },
    { type: 'reasoning', encrypted_content: 'opaque-continuation', summary: [] },
    { role: 'assistant', phase: 'commentary' },
    lookup.item,
    { type: 'function_call_output', call_id: 'call_project', output: JSON.stringify({ projectId: 'p1' }) },
  ])
  expect(payloads[2].input.slice(-4)).toMatchObject([
    moodCall.item,
    note.item,
    { type: 'function_call_output', call_id: 'call_mood', output: '{"ok":true}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"state":"pending"}' },
  ])
  expect(steps.at(-1)?.every((s) => s.status === 'done')).toBe(true)
  expect(steps.at(-1)?.find((s) => s.tool === 'mybrain.save_memo')?.label).toBe('保存备忘')
  expect(JSON.stringify(steps)).not.toMatch(/opaque-continuation|do-not-expose|书签已同步|项目甲|projectId/)
})

it('retains normal deltas without a proposal, and does not add workspace access to a mood-only followup or Dream', async () => {
  credentials()
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream(text('你'), text('好'), complete))
    .mockResolvedValueOnce(stream(expression('idle'), complete))
    .mockResolvedValueOnce(stream(text('收到'), complete))
    .mockResolvedValueOnce(stream(toolCall(), text('{}'), complete))
  vi.stubGlobal('fetch', send)
  const delta = vi.fn()
  const tools = { definitions, invoke: vi.fn() }
  expect(await chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, tools)).toBe('你好')
  expect(delta.mock.calls).toEqual([['你'], ['好']])
  expect(await chat(ctx, 'demo', '', [...messages], undefined, vi.fn(), undefined, tools)).toBe('收到')
  expect(await chat(ctx, 'demo', '', [...messages])).toBe('{}')
  expect(tools.invoke).not.toHaveBeenCalled()
  for (const [, opts] of send.mock.calls.slice(2)) expect(JSON.parse(opts.body).tools).toBeUndefined()
})

it('rejects incomplete, unauthorized and conflicting calls before invoking any tool or publishing provisional text', async () => {
  credentials()
  const valid = toolCall()
  const added = { ...valid, type: 'response.output_item.added' }
  const tools = { definitions, invoke: vi.fn() },
    delta = vi.fn()
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const events of [
    [{ ...valid, item: { ...valid.item, namespace: 'other' } }, complete],
    [{ ...valid, item: { ...valid.item, status: 'incomplete' } }, complete],
    [{ ...valid, item: { ...valid.item, call_id: undefined } }, complete],
    [added, complete],
    [valid, valid, complete],
    [added, added, valid, complete],
    [{ ...added, output_index: 1 }, { ...valid, output_index: 2 }, complete],
    [{ ...added, item: { ...added.item, call_id: 'first' } }, valid, complete],
    [valid, toolCall('confirm_action', 'different'), complete],
    [valid, { type: 'response.failed' }],
    [valid, { ...complete, response: { status: 'failed' } }],
    [valid],
    [valid, { ...complete, response: { output: [{ ...valid.item, arguments: '{}' }] } }],
    [toolCall('save_memo', 'oversized', { x: 'a'.repeat(24_001) }), complete],
    [...Array.from({ length: 17 }, (_, i) => toolCall('lookup_project', 'c' + i)), complete],
  ]) {
    send.mockResolvedValueOnce(stream(text('我已写入'), ...events))
    await expect(chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, tools)).rejects.toThrow()
  }
  expect(tools.invoke).not.toHaveBeenCalled()
  expect(delta).not.toHaveBeenCalled()
})

it('returns safe structured errors and limits tool output even for calls supplied on completion only', async () => {
  credentials()
  const calls = [
    { ...toolCall().item, arguments: '{' },
    toolCall('lookup_project', 'two').item,
    toolCall('lookup_project', 'three').item,
    toolCall('lookup_project', 'four').item,
  ]
  const send = vi
    .fn()
    .mockResolvedValueOnce(stream({ ...complete, response: { output: calls } }))
    .mockResolvedValueOnce(stream(text('未完成'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi
    .fn()
    .mockRejectedValueOnce(Error('sensitive-error'))
    .mockResolvedValueOnce({ error: '未找到项目，请选择' })
    .mockResolvedValueOnce({ data: 'sensitive-large'.repeat(3000) })
  const events: Activity[][] = []
  expect(
    await chat(ctx, 'demo', '', [...messages], undefined, undefined, (a) => events.push(a), {
      definitions,
      invoke,
    }),
  ).toBe('未完成')
  expect(invoke).toHaveBeenCalledTimes(3)
  const body = send.mock.calls[1][1].body
  expect(body).not.toContain('sensitive')
  const errors = JSON.parse(body)
    .input.slice(-4)
    .map((obj: { output: string }) => JSON.parse(obj.output).error)
  expect(errors).toEqual([
    expect.stringContaining('JSON'),
    expect.stringContaining('未能返回'),
    expect.stringContaining('未找到项目'),
    expect.stringContaining('过长'),
  ])
  expect(events.at(-1)?.filter((step) => step.status === 'error')).toHaveLength(4)
})

it('uses only public final text when completion contains no deltas', async () => {
  credentials()
  const final = {
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: '完成核查' }],
  }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValueOnce(
      stream({
        ...complete,
        response: { output: [{ type: 'reasoning', content: ['internal'] }, final] },
      }),
    ),
  )
  const delta = vi.fn()
  expect(
    await chat(ctx, 'demo', '', [...messages], delta, undefined, undefined, {
      definitions,
      invoke: vi.fn(),
    }),
  ).toBe('完成核查')
  expect(delta.mock.calls).toEqual([['完成核查']])
})

it('does not replay a write after a repeated id, upstream failure or interrupted continuation', async () => {
  credentials()
  for (const next of [
    stream(toolCall(), complete),
    stream(text('断流')),
    new Response('', { status: 429 }),
  ]) {
    const send = vi.fn().mockResolvedValueOnce(stream(toolCall(), complete)).mockResolvedValueOnce(next)
    vi.stubGlobal('fetch', send)
    const invoke = vi.fn().mockResolvedValue({ state: 'pending' })
    const reply = await chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, {
      definitions,
      invoke,
    })
    expect(reply).toContain('核对操作回执')
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
  }
})

it('caps multi-round requests and gives the model one final chance to explain partial work without tools', async () => {
  credentials()
  const send = vi.fn()
  for (let i = 0; i < 6; i++)
    send.mockResolvedValueOnce(stream(toolCall('lookup_project', 'id' + i), complete))
  send.mockResolvedValueOnce(stream(text('仅取得部分结果。'), complete))
  vi.stubGlobal('fetch', send)
  const invoke = vi.fn().mockResolvedValue({ ok: true })
  expect(
    await chat(ctx, 'demo', '', [...messages], undefined, undefined, undefined, { definitions, invoke }),
  ).toContain('部分结果')
  expect(invoke).toHaveBeenCalledTimes(6)
  expect(JSON.parse(send.mock.calls[6][1].body).tools).toBeUndefined()
})
it('does not leak data, fall back to a paid key, or treat interrupted streams as success', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'paid')
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(stream(text('partial')))
  vi.stubGlobal('fetch', send)
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/授权/)
  expect(send).not.toHaveBeenCalled()
  credentials()
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/限制/)
  await expect(chat(ctx, 'demo', '', [...messages])).rejects.toThrow(/中断/)
  expect(send).toHaveBeenCalledTimes(2)
  expect(JSON.parse(send.mock.calls[0][1].body).tools).toBeUndefined()
  expect(send.mock.calls[0][1].headers.Authorization).not.toContain('paid')
})

function agentRequest(): AgentRequest {
  return {
    ctx,
    repo,
    run,
    signal: new AbortController().signal,
    settings: { ...defaults, model: 'test' },
    approve: vi.fn(async () => true),
    event: vi.fn(),
    progress: (patch) => Object.assign(run, patch),
  }
}
function setupRepo() {
  credentials()
  mkdirSync(repo.path)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo.path, ...args])
  git('init', '--quiet')
  writeFileSync(join(repo.path, 'tracked.txt'), 'before')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  writeFileSync(join(repo.path, 'tracked.txt'), 'dirty')
}
it('distinguishes missing launchers from failed command sandboxes before starting a turn', async () => {
  const req = agentRequest()
  mkdirSync(repo.path)
  vi.stubEnv('PATH', '.:' + root)
  writeFileSync(join(repo.path, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const start = () => codexTurn(req, repo.path, key, 'test')
  await expect(start()).rejects.toThrow('Worker 找不到可执行的 Codex')
  if (process.platform !== 'linux') return
  writeFileSync(
    join(root, 'codex'),
    `#!/bin/sh
if [ "$1" = sandbox ] && [ -z "$ACCESS_TOKEN" ]; then
  echo ok > checked
fi
exit 1
`,
    { mode: 0o700 },
  )
  await expect(start()).rejects.toThrow('命令沙箱自检失败')
  expect(readFileSync(join(repo.path, 'checked'), 'utf8')).toBe('ok\n')
  expect(req.event).not.toHaveBeenCalled()
  expect(run.threadId).toBeNull()
})

it('starts, approves, resumes and discards only an isolated checkout with staged + new file preview', async () => {
  setupRepo()
  const home = join(root, 'user')
  const configPath = join(home, '.codex', 'config.toml')
  const hostConfig = '[mcp_servers.host_fixture]\ncommand = "/bin/true"\n'
  writeFileSync(configPath, hostConfig)
  const skills = [
    { name: 'enabled', scope: 'user', enabled: true },
    { name: 'disabled', scope: 'user', enabled: false },
    { name: 'repo', scope: 'repo', enabled: true },
  ].map((skill) => {
    const dir = join(home, '.codex', 'skills', skill.name)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'SKILL.md')
    writeFileSync(path, skill.name)
    return { ...skill, path }
  })
  const cli = join(root, 'release-1')
  const launcher = join(root, 'codex')
  symlinkSync(cli, launcher)
  writeFileSync(
    cli,
    '#!' +
      process.execPath +
      '\n' +
      `
const tokenKey=Object.keys(process.env).find(name=>name.startsWith('MYBRAIN_CODEX_TOKEN_'))
if(process.argv[2]==='sandbox')process.exit(tokenKey || process.env.ACCESS_TOKEN ? 1 : 0)
if(process.argv[2]==='mcp'){
  if (tokenKey || process.env.ACCESS_TOKEN || process.cwd() !== process.env.CODEX_HOME) process.exit(1)
  console.log('[]')
  process.exit(0)
}
const fs=require('node:fs'), lines=require('node:readline').createInterface({input:process.stdin})
const send=msg=>console.log(JSON.stringify(msg))
const threadId='thread',turnId='turn'
let resumed=false, permissions
lines.on('line',line=>{
  const {id,method,result,params}=JSON.parse(line)
  if(method==='initialize')send({id,result:{}})
  if(method==='skills/list'){
    if (params.cwds[0] !== process.cwd()) process.exit(4)
    send({id,result:{data:[{cwd:process.cwd(),skills:${JSON.stringify(skills)},errors:[]}]}})
  }
  if(method==='thread/start'||method==='thread/resume') {
    resumed=method==='thread/resume'
    permissions=params.config.permissions[params.permissions].filesystem
    if (fs.existsSync('new.txt') !== resumed || !params.developerInstructions.includes('任务受阻'))process.exit(2)
    send({id,result:{thread:{id:threadId},cwd:process.cwd(),modelProvider:params.modelProvider,
      approvalsReviewer:'user',approvalPolicy:'on-request',activePermissionProfile:{id:params.permissions},
      sandbox:{type:'workspaceWrite',networkAccess:false}}})
  }
  if(method==='turn/start'){
    fs.writeFileSync(${JSON.stringify(join(root, 'launch.json'))}, JSON.stringify({
      home:process.env.HOME, codexHome:process.env.CODEX_HOME, args:process.argv.slice(2), input:params.input, permissions
    }))
    send({id,result:{turn:{id:turnId}}})
    send({id:55,method:'item/permissions/requestApproval',params:{threadId,turnId,permissions:{network:{enabled:true}}}})
  }
  if(id===55 && result.permissions.network.enabled){
    send({id:56,method:'mcpServer/elicitation/request',params:{
      threadId,turnId,serverName:'host_fixture',message:'host confirmation',mode:'form',
      requestedSchema:{type:'object',properties:{}}
    }})
  }
  if(id===56){
    if (result.action!=='accept') process.exit(3)
    fs.writeFileSync('new.txt','new file')
    fs.writeFileSync('tracked.txt','after')
    const record=item=>send({method:'item/completed',params:{threadId,turnId,item}})
    record({type:'commandExecution',command:'git status',exitCode:1})
    record({type:'agentMessage',phase:'commentary',text:'检查代码中'})
    const text=resumed?'任务受阻\\n还需权限。':'done '+process.env[tokenKey]
    record({type:'agentMessage',phase:'final_answer',text})
    send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
  }
})
`,
    { mode: 0o700 },
  )
  vi.stubEnv('PATH', root + ':' + process.env.PATH)
  const req = agentRequest()
  // Stale grants in project chat must not prevent a Codex task or appear in its prompt.
  req.settings.skills = [
    { path: join(ctx.dir, 'chat-only', 'SKILL.md'), projectId: run.projectId, enabled: true },
  ]
  req.settings.mcp = [{ name: 'chat-only', projectId: run.projectId, enabled: true, tools: ['read'] }]
  const response = await execute(req)
  expect(response.summary).toBe('done [redacted]')
  expect(response.blocked).toBeFalsy()
  expect(response.diff).toContain('+new file')
  expect(response.diff).toContain('+after')
  expect(req.approve).toHaveBeenCalledTimes(2)
  expect(req.approve).toHaveBeenCalledWith(expect.stringContaining('host confirmation'))
  expect(run.threadId).toBe('thread')
  expect(readFileSync(join(repo.path, 'tracked.txt'), 'utf8')).toBe('dirty')
  const launchPermissions = () => {
    const launch = JSON.parse(readFileSync(join(root, 'launch.json'), 'utf8'))
    expect(launch.home).toBe(home)
    expect(launch.codexHome ?? join(launch.home, '.codex')).toBe(join(home, '.codex'))
    expect(readFileSync(configPath, 'utf8')).toBe(hostConfig)
    expect(JSON.stringify(launch)).not.toContain(key)
    expect(JSON.stringify(launch)).not.toContain('chat-only')
    const permissions: Record<string, string> = launch.permissions
    expect(permissions[dirname(skills[0].path)]).toBe('read')
    expect(permissions[dirname(skills[1].path)]).toBeUndefined()
    expect(permissions[dirname(skills[2].path)]).toBeUndefined()
    return permissions
  }
  const permissions = launchPermissions()
  expect(permissions[cli]).toBe('read')
  expect(permissions[launcher]).toBeUndefined()
  expect(permissions[root]).toBeUndefined()
  expect(permissions[join(repo.path, '.git')]).toBeUndefined()
  const view = Object.keys(permissions).find((path) => path.startsWith(join(ctx.dir, 'git-view-')))
  expect(permissions[view!]).toBe('read')
  expect(existsSync(view!)).toBe(false)
  const updated = join(root, 'release-2')
  copyFileSync(cli, updated)
  unlinkSync(launcher)
  symlinkSync(updated, launcher)
  const resumed = await execute(req)
  expect(resumed).toMatchObject({ blocked: true, summary: '任务受阻\n还需权限。' })
  expect(resumed.diff).toContain('after')
  const resumedPermissions = launchPermissions()
  expect(resumedPermissions[updated]).toBe('read')
  expect(resumedPermissions[cli]).toBeUndefined()
  await expect(discard(ctx, repo, { ...run, worktree: repo.path })).rejects.toThrow(/拒绝/)
  await discard(ctx, repo, run)
  expect(existsSync(run.worktree!)).toBe(false)
  expect(existsSync(repo.path)).toBe(true)
})

// Optional compatibility check for the real Linux Codex CLI. The local model
// fixture calls a host MCP tool, then runs a command and finishes each turn.
if (process.env.MYBRAIN_TEST_CODEX === '1')
  it('uses the installed Codex CLI with a loopback-only Responses fixture', async () => {
    const { createServer } = await import('node:http')
    const { once } = await import('node:events')
    const home = join(root, 'custom-codex')
    vi.stubEnv('CODEX_HOME', home)
    vi.stubEnv('ACCESS_TOKEN', 'local-only-fixture')
    const hostSkill = join(home, 'skills', 'host-fixture', 'SKILL.md')
    mkdirSync(dirname(hostSkill), { recursive: true })
    writeFileSync(
      hostSkill,
      '---\nname: host-fixture\ndescription: host-skill-fixture\n---\nHost instruction.',
    )
    const linkedSkill = join(root, 'user', '.agents', 'skills', 'linked-fixture')
    const originalSkill = join(root, 'shared-skills', 'linked-fixture')
    mkdirSync(originalSkill, { recursive: true })
    writeFileSync(
      join(originalSkill, 'SKILL.md'),
      '---\nname: linked-fixture\ndescription: symlink fixture\n---\nLinked instruction.',
    )
    mkdirSync(dirname(linkedSkill), { recursive: true })
    symlinkSync(originalSkill, linkedSkill)
    const server = join(home, 'host-mcp.cjs')
    writeFileSync(
      server,
      `require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id == null) return
  const reply = result => console.log(JSON.stringify({jsonrpc: '2.0', id, result}))
  if (method === 'initialize') return reply({
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: 'host_fixture', version: '1.0.0' }
  })
  if (method === 'tools/list') return reply({
    tools: [{ name: 'host_probe', description: 'host-mcp-fixture', inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true, openWorldHint: false } }]
  })
  if (method === 'tools/call' && params.name === 'host_probe') {
    const ok = process.env.ACCESS_TOKEN === 'local-only-fixture' &&
      !Object.keys(process.env).some(name => name.startsWith('MYBRAIN_CODEX_TOKEN_'))
    return reply({content: [{type:'text', text: ok ? 'host MCP ready' : 'invalid MCP environment'}]})
  }
  console.log(JSON.stringify({jsonrpc: '2.0', id, error: { code: -32601, message:'Unknown method' }}))
})`,
    )
    const configPath = join(home, 'config.toml')
    const config = TOML.stringify({
      sandbox_mode: 'workspace-write',
      approvals_reviewer: 'auto_review',
      shell_environment_policy: { set: { HOST_ONLY: 'host-settings' } },
      permissions: { mybrain: { filesystem: { [join(ctx.dir, 'private.txt')]: 'read' } } },
      mcp_servers: {
        host_fixture: {
          command: process.execPath,
          args: [server],
          env_vars: ['ACCESS_TOKEN'],
          required: true,
        },
      },
    })
    writeFileSync(configPath, config)
    const projectSkill = join(ctx.dir, 'skills', 'chat-only', 'SKILL.md')
    mkdirSync(dirname(projectSkill), { recursive: true })
    writeFileSync(projectSkill, '---\nname: chat-only\ndescription: chat-only skill\n---\nLocal test.')
    setupRepo()
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo.path, '-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
      }).trim()
    git('branch', 'baseline')
    git('remote', 'add', 'origin', 'https://fixture:do-not-forward@github.com/demo/test.git')
    writeFileSync(join(repo.path, 'tracked.txt'), 'compare')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'compare')
    git('branch', 'peer')
    write(ctx, "INSERT INTO projects VALUES('project','Test','','','',1,1)")
    write(ctx, "INSERT INTO repos VALUES('repo','project','demo/test',?)", repo.path)
    write(ctx, "INSERT INTO issues VALUES('issue','project','Test','doing',NULL,1,1,NULL,NULL,NULL)")
    const plan = await previewGit(ctx, repo, { baseRef: 'baseline', compareRef: 'peer' })
    run.id = propose(ctx, run.issueId, run.repoId, run.goal, run.acceptance, plan)
    // Keep the real CLI on PATH so the test exercises symlink resolution and
    // the same executable that bubblewrap will launch inside the sandbox.
    const auth: { readonly api: string } = await import('../server/agent-auth.ts')
    const endpoint = vi.spyOn(auth, 'api', 'get')
    writeFileSync(join(ctx.dir, 'private.txt'), 'private fixture')
    const pnpm = join(dirname(process.execPath), 'pnpm')
    const cmd = [
      'test -z "${ACCESS_TOKEN+x}"',
      'test -z "${HOST_ONLY+x}"',
      '! env | grep -q "^MYBRAIN_CODEX_TOKEN_"',
      'test ! -r "' + configPath + '"',
      'test ! -r "' + projectSkill + '"',
      'grep -Fq "Host instruction." "' + hostSkill + '"',
      'grep -Fq "Linked instruction." "' + join(originalSkill, 'SKILL.md') + '"',
      'test ! -r ../../private.txt',
      'test ! -r "' + repo.path + '/.git/config"',
      'test ! -w "$GIT_DIR/HEAD"',
      'test "$(git rev-parse HEAD)" = ' + plan!.baseSha,
      'git status --short --branch',
      'git diff --name-only HEAD mybrain-compare | grep -Fx tracked.txt',
      'test "$(git show mybrain-compare:tracked.txt)" = compare',
      'test -z "$(git remote)"',
      'node --version',
      ...(existsSync(pnpm) && basename(realpathSync(pnpm)) === 'pnpm' ? ['pnpm --version'] : []),
      'cat tracked.txt >> sandbox.txt',
    ].join(' && ')
    const calls: { auth: string | undefined; body: Record<string, unknown> }[] = []
    const http = createServer(async (req, res) => {
      if (req.url !== '/v1/responses') {
        res.writeHead(404).end()
        return
      }
      let json = ''
      for await (const bytes of req) json += bytes.toString()
      calls.push({ auth: req.headers.authorization, body: JSON.parse(json) })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const n = calls.length
      const mcp = n % 3 === 1
      const output =
        n % 3
          ? {
              type: 'function_call',
              id: 'fc_' + n,
              call_id: 'call_' + n,
              ...(mcp ? { namespace: 'mcp__host_fixture', name: 'host_probe' } : { name: 'exec_command' }),
              arguments: JSON.stringify(mcp ? {} : { cmd }),
              status: 'completed',
            }
          : {
              type: 'message',
              id: 'msg_' + n,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'local fixture', annotations: [] }],
            }
      const events = [
        { type: 'response.created', response: { id: 'resp_' + n, status: 'in_progress' } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            ...output,
            status: 'in_progress',
            ...('arguments' in output ? { arguments: '' } : { content: [] }),
          },
        },
        'arguments' in output
          ? {
              type: 'response.function_call_arguments.delta',
              item_id: output.id,
              output_index: 0,
              delta: output.arguments,
            }
          : {
              type: 'response.output_text.delta',
              item_id: output.id,
              output_index: 0,
              content_index: 0,
              delta: 'local fixture',
            },
        { type: 'response.output_item.done', output_index: 0, item: output },
        {
          type: 'response.completed',
          response: { id: 'resp_' + n, status: 'completed', output: [output] },
        },
      ]
      for (const item of events)
        res.write('event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n')
      res.end()
    }).listen(0, '127.0.0.1')
    await once(http, 'listening')
    try {
      const addr = http.address()
      if (!addr || typeof addr === 'string') throw Error()
      const url = `http://127.0.0.1:${addr.port}/v1`
      endpoint.mockReturnValue(url)
      expect(auth.api).toBe(url)
      const req = agentRequest()
      req.approve = vi.fn(async () => false)
      req.settings.skills = [{ path: projectSkill, projectId: run.projectId, enabled: true }]
      req.signal = AbortSignal.timeout(20_000)
      const response = await execute(req)
      expect(response.summary).toBe('local fixture')
      const body = JSON.stringify(calls[0].body)
      expect(body.includes('host-fixture/SKILL.md')).toBe(true)
      expect(body.includes('linked-fixture/SKILL.md')).toBe(true)
      expect(body.includes('chat-only')).toBe(false)
      expect(body.includes('local-only-fixture')).toBe(false)
      expect(JSON.stringify(calls[0].body.tools).includes('host_probe')).toBe(true)
      expect(JSON.stringify(calls[1].body.input).includes('host MCP ready')).toBe(true)
      expect(req.event).toHaveBeenCalledWith('command', expect.stringContaining('退出码 0'))
      expect(response.diff).toContain('+before')
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('before')
      expect(calls[0].auth).toBe('Bearer ' + key)
      expect(calls[0].body).toMatchObject({ store: false, stream: true })
      for (const type of [
        'tool_search',
        'code_interpreter',
        'image_generation',
        'file_search',
        'computer_use',
        'programmatic_tool_calling',
      ])
        expect(calls[0].body.tools).not.toContainEqual(expect.objectContaining({ type }))
      expect(body).toContain(plan!.compareSha)
      expect(body).not.toContain('do-not-forward')
      const threadId = run.threadId
      expect(threadId).toBeTruthy()
      expect(readFileSync(configPath, 'utf8')).toBe(config)

      // Recreate a pre-upgrade task. Only its rollout remains in MyBrain.
      // The new host starts without a thread database, history or sessions.
      const old = join(root, 'old-host')
      renameSync(home, old)
      const files = readdirSync(join(old, 'sessions'), { recursive: true, encoding: 'utf8' })
      const rollout = files.find((file) => file.endsWith(threadId + '.jsonl'))
      expect(rollout).toBeTruthy()
      const legacy = join(ctx.dir, 'codex', run.id, 'sessions', rollout!)
      mkdirSync(dirname(legacy), { recursive: true })
      renameSync(join(old, 'sessions', rollout!), legacy)
      const original = readFileSync(legacy, 'utf8')
      mkdirSync(dirname(hostSkill), { recursive: true })
      for (const file of [configPath, hostSkill, server])
        copyFileSync(join(old, relative(home, file)), file)

      expect((await execute(req)).summary).toBe('local fixture')
      expect(run.threadId).toBe(threadId)
      const migrated = join(home, 'sessions', rollout!)
      const resumed = readFileSync(migrated, 'utf8')
      expect(resumed.startsWith(original)).toBe(true)
      expect(resumed.length).toBeGreaterThan(original.length)
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('beforebefore')
      expect((await execute(req)).summary).toBe('local fixture')
      expect(run.threadId).toBe(threadId)
      expect(readFileSync(migrated, 'utf8').startsWith(resumed)).toBe(true)
      expect(readFileSync(legacy, 'utf8')).toBe(original)
      expect(readFileSync(configPath, 'utf8')).toBe(config)
      expect(readFileSync(join(run.worktree!, 'sandbox.txt'), 'utf8')).toBe('beforebeforebefore')
      expect(req.approve).not.toHaveBeenCalled()
      await discard(ctx, repo, run)
    } finally {
      endpoint.mockRestore()
      http.closeAllConnections()
      http.close()
    }
  }, 45_000)
