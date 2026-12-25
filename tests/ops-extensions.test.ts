import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { prepareAttachments, storeAttachments } from '../server/chat-attachments.ts'
import { openSpace, settings, setSecret, write } from '../server/db.ts'
import { proposeConfig, revisions } from '../server/ext-policy.ts'
import { extensionTools } from '../server/ops-extensions.ts'
import type { OpContext } from '../server/ops-types.ts'

let root: string, c: OpContext
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-ext-tools-'))
  const ctx = openSpace('work', root)
  for (const id of ['p', 'q'])
    write(ctx, "INSERT INTO projects(id,name,color,createdAt,updatedAt) VALUES(?,?,'blue',1,1)", id, id)
  write(ctx, "INSERT INTO messages VALUES('m','p','user','内容',1)")
  c = { ctx, scope: 'p', userId: 'm', text: '内容', now: Date.now() }
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  c.ctx.db.close()
  rmSync(root, { recursive: true, force: true })
})
async function prepare(name: string, input: object, context = c) {
  const t = extensionTools.find((t) => t.name === name)!
  return await t.prepare(context, t.schema.parse(input))
}
async function read(name: string, input: object = {}, context = c) {
  const p = await prepare(name, input, context)
  if (!('data' in p)) throw Error('expected read')
  return p.data as any
}
async function plan(name: string, input: object, context = c) {
  const t = extensionTools.find((t) => t.name === name)!
  const p = await prepare(name, input, context)
  if ('data' in p) throw Error('expected preview')
  return { ...p, confirm: async () => t.apply!(context, JSON.parse(JSON.stringify(p.payload))) }
}

test('preview is inert, settings require fresh confirmation and rollback preserves unrelated changes', async () => {
  const initial = settings(c.ctx)
  setSecret(c.ctx, 'github', 'private-service-credential')
  const patch = {
    dream: true,
    codexSessions: true,
    codexDiscovery: true,
    timezone: 'Europe/London',
    digestTime: '06:22',
    model: 'gpt-5',
    images: true,
    imageBudget: 9,
  }
  const card = await plan('update_settings', { ...patch, weekends: null })
  const stale = await plan('update_settings', { digestTime: '10:31' })
  expect(card.detail).toMatch(/06:22/)
  expect(card.detail).toMatch(/独立计费/)
  expect(settings(c.ctx)).toEqual(initial)
  expect(revisions(c.ctx)).toEqual([])
  await card.confirm()
  expect(settings(c.ctx)).toEqual({ ...initial, ...patch })
  await expect(stale.confirm()).rejects.toThrow(/已变化/)
  const snapshot = await read('get_settings')
  expect(snapshot.githubKeyConfigured).toBe(true)
  expect(snapshot.history[0].changes).toBe(card.detail)
  expect(JSON.stringify(snapshot)).not.toContain('private-service-credential')
  await (await plan('update_settings', { weekends: !initial.weekends })).confirm()
  await (await plan('revert_settings', { revisionId: snapshot.history[0].id })).confirm()
  expect(settings(c.ctx)).toEqual({ ...initial, weekends: !initial.weekends })
  for (const data of [
    { model: 'sk-proj-abcdefghijklmnop' },
    { digestTime: '99:00' },
    { secret: 'no' },
    { images: true, imageBudget: 0 },
  ]) {
    await expect(plan('update_settings', data)).rejects.toThrow()
  }
})

test('settings form drafts can be reviewed through cards but cannot bypass confirmation or stale checks', async () => {
  const revisionId = proposeConfig(c.ctx, { digestTime: '10:02' })
  const stale = proposeConfig(c.ctx, { digestTime: '10:03' })
  const card = await plan('review_settings', { revisionId, decision: 'apply' })
  const repeated = await plan('review_settings', { revisionId, decision: 'reject' })
  expect(card.detail).toContain('10:02')
  expect(settings(c.ctx).digestTime).not.toBe('10:02')
  expect((await read('get_settings')).history.every((r: { state: string }) => r.state === 'pending')).toBe(
    true,
  )
  await card.confirm()
  expect(settings(c.ctx).digestTime).toBe('10:02')
  await expect(repeated.confirm()).rejects.toThrow(/已处理/)
  await expect(plan('review_settings', { revisionId: stale, decision: 'apply' })).rejects.toThrow(
    /设置已变化/,
  )
  await (await plan('review_settings', { revisionId: stale, decision: 'reject' })).confirm()
  expect(revisions(c.ctx)).toHaveLength(1)
  expect(settings(c.ctx).digestTime).toBe('10:02')
})

const remote = { name: 'remote', url: 'https://tools.example.test/mcp', tools: ['search', 'read'] }
function manifest(servers: object[] = [remote]) {
  writeFileSync(join(c.ctx.dir, 'mcp.json'), JSON.stringify(servers))
}
const grant = { projectId: 'p', grantMcp: [{ name: 'remote', tools: ['search'] }] }
const request = { projectId: 'p', server: 'remote', tool: 'search', argumentsJson: '{"query":"one"}' }

test('only trusted project grants become available, credentials and paths never enter tool results', async () => {
  manifest()
  const dir = join(c.ctx.dir, 'skills', 'notes')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'SKILL.md')
  writeFileSync(path, 'read notes')
  const skill = { projectId: 'p', name: 'notes' }
  const registry = await read('list_extensions')
  expect(registry.skills).toEqual(['notes'])
  expect(JSON.stringify(registry)).not.toContain(root)
  expect(JSON.stringify(registry)).not.toContain(remote.url)
  await expect(read('read_skill', skill)).rejects.toThrow(/未授权/)
  await expect(plan('update_access', { ...grant, projectId: 'q' })).rejects.toThrow(/项目/)
  const stale = await plan('update_access', grant)
  manifest([{ ...remote, url: 'https://other.example.test/mcp' }])
  await expect(stale.confirm()).rejects.toThrow(/已变化/)
  expect(revisions(c.ctx)).toHaveLength(0)
  manifest()
  const card = await plan('update_access', { ...grant, grantSkills: ['notes'] })
  expect(JSON.stringify(card)).not.toContain(root)
  expect(JSON.stringify(card)).not.toContain(remote.url)
  await card.confirm()
  expect((await read('read_skill', skill)).instructions).toBe('read notes')
  writeFileSync(path, 'api_key=example-key')
  await expect(read('read_skill', skill)).rejects.toThrow(/凭据/)
  expect((await read('list_extensions')).granted.mcp).toEqual(grant.grantMcp)
  expect(JSON.stringify(await read('get_settings'))).not.toContain(remote.url)
  await (await plan('update_access', { projectId: 'p', revokeSkills: ['notes'] })).confirm()
  expect((await read('list_extensions')).granted.mcp).toEqual(grant.grantMcp)
  const other = { ...c, scope: 'q' }
  expect((await read('get_settings', {}, other)).history).toEqual([])
  await expect(plan('revert_settings', { revisionId: revisions(c.ctx)[0].id }, other)).rejects.toThrow(
    /其他项目/,
  )
})

test('rolling back an earlier grant preserves later grants on the same server', async () => {
  manifest()
  await (await plan('update_access', grant)).confirm()
  const revisionId = revisions(c.ctx)[0].id
  const second = [{ name: 'remote', tools: ['read'] }]
  await (await plan('update_access', { projectId: 'p', grantMcp: second })).confirm()
  await (await plan('revert_settings', { revisionId })).confirm()
  expect((await read('list_extensions')).granted.mcp).toEqual(second)
})

test('MCP requires a specific grant and card, never follows redirects and only forwards reviewed arguments', async () => {
  manifest()
  let answer = 'Result one'
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    const m = JSON.parse(String(init.body))
    if (m.method === 'initialize')
      return Response.json(
        { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
        { headers: { 'Mcp-Session-Id': 'sess' } },
      )
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (m.method === 'tools/list')
      return Response.json({
        jsonrpc: '2.0',
        id: 2,
        result: {
          tools: [
            { name: 'read', description: 'Private unrelated description' },
            { name: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
          ],
        },
      })
    return new Response(
      'data: ' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: answer }] } }) +
        '\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  })
  vi.stubGlobal('fetch', fetch)
  await expect(plan('call_mcp', request)).rejects.toThrow(/未授权/)
  await (await plan('update_access', grant)).confirm()
  await expect(plan('call_mcp', { ...request, tool: 'read' })).rejects.toThrow(/未授权/)
  for (const argumentsJson of [
    '[]',
    'wrong',
    '{"command":"bad"}',
    '{"options":{"url":"https://example.test"}}',
    '{"query":"https://example.test/"}',
    '{"token":"secret"}',
  ])
    await expect(plan('call_mcp', { ...request, argumentsJson })).rejects.toThrow()
  const card = await plan('call_mcp', request)
  expect(card.detail).toContain('{"query":"one"}')
  expect(fetch).not.toHaveBeenCalled()
  expect(await card.confirm()).toContain('Result one')
  expect(fetch).toHaveBeenCalledTimes(4)
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe(remote.url)
    expect(init.redirect).toBe('error')
  }
  const init = fetch.mock.calls[2][1]
  expect(init.headers).toHaveProperty('Mcp-Session-Id', 'sess')
  expect(JSON.parse(String(init.body))).toMatchObject({
    method: 'tools/call',
    params: { name: 'search', arguments: { query: 'one' } },
  })
  answer = 'token=very-private'
  expect(await (await plan('call_mcp', request)).confirm()).toContain('隐藏')
  const info = await (await plan('call_mcp', { ...request, argumentsJson: null })).confirm()
  expect(info).toContain('query')
  expect(info).not.toContain('Private unrelated')
  const stale = await plan('call_mcp', request)
  await (await plan('update_access', { projectId: 'p', revokeMcp: grant.grantMcp })).confirm()
  await expect(stale.confirm()).rejects.toThrow(/未授权/)
  expect(fetch).toHaveBeenCalledTimes(12)
})

test('MCP stdio receives only a restricted environment and handles failed launches', async () => {
  vi.stubEnv('MYBRAIN_MOCK_LEAK', 'private')
  const path = join(root, 'mcp.cjs')
  writeFileSync(
    path,
    `require('node:readline').createInterface({input:require("node:fs").createReadStream(null,{fd:0})}).on('line',line=>{
 const m=JSON.parse(line)
 if(!m.id)return
 const result=m.id===1?{protocolVersion:'2025-06-18',capabilities:{tools:{}}}:{content:[{type:'text',text:process.env.MYBRAIN_MOCK_LEAK||m.params.arguments.query}]}
 require("node:fs").writeSync(1,JSON.stringify({jsonrpc:'2.0',id:m.id,result})+String.fromCharCode(10))
 })`,
  )
  manifest([
    { name: 'remote', tools: ['search'], command: process.execPath, args: [path] },
    { name: 'missing', tools: ['search'], command: join(root, 'not-found') },
  ])
  await (
    await plan('update_access', {
      projectId: 'p',
      grantMcp: [...grant.grantMcp, { name: 'missing', tools: ['search'] }],
    })
  ).confirm()
  expect(await (await plan('call_mcp', request)).confirm()).toContain('one')
  await expect((await plan('call_mcp', { ...request, server: 'missing' })).confirm()).rejects.toThrow(
    /未返回/,
  )
})

async function upload(owner: string | number, share: boolean) {
  const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: 'red' } })
    .png()
    .toBuffer()
  const files = await prepareAttachments('图片', [
    { name: 'a.png', mime: 'image/png', data: png.toString('base64') },
  ])
  storeAttachments(c.ctx, owner, files, share)
  return { attachmentId: files[0].id, png }
}

test('album tools respect local attachment flags, project scope and reset boundaries', async () => {
  const hidden = await upload('m', false)
  const { attachmentId } = await upload('m', true)
  expect((await read('list_album')).attachments).toMatchObject([{ id: attachmentId }])
  await expect(plan('save_image', { attachmentId: hidden.attachmentId })).rejects.toThrow(/找不到/)
  await expect(plan('save_image', { attachmentId, projectId: 'q' })).rejects.toThrow(/当前项目/)
  const save = await plan('save_image', { attachmentId })
  expect((await read('list_album')).assets).toHaveLength(0)
  await save.confirm()
  const [item] = (await read('list_album')).assets
  expect(item.projectId).toBe('p')
  await expect(plan('delete_image', { assetId: item.id }, { ...c, scope: 'q' })).rejects.toThrow(/当前项目/)
  const stale = await plan('save_image', { attachmentId })
  write(c.ctx, "INSERT INTO context_reset VALUES('p',2)")
  expect((await read('list_album')).attachments).toHaveLength(0)
  await expect(stale.confirm()).rejects.toThrow(/找不到/)
  const del = await plan('delete_image', { assetId: item.id })
  expect((await read('list_album')).assets).toHaveLength(1)
  await del.confirm()
  expect((await read('list_album')).assets).toHaveLength(0)
})

test('paid image cards use only approved previews, enforce monthly budget and keep API keys private', async () => {
  write(c.ctx, "INSERT INTO today_messages(id,role,text,createdAt) VALUES(1,'user','图片',1)")
  c = { ...c, userId: 1, scope: 'today' }
  const { attachmentId, png } = await upload(1, true)
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ data: [{ b64_json: png.toString('base64') }] }),
  )
  vi.stubGlobal('fetch', fetch)
  const request = { prompt: '蓝色', attachmentId, projectId: 'p' }
  await expect(plan('generate_image', request)).rejects.toThrow(/尚未启用/)
  await (await plan('update_settings', { images: true, imageBudget: 2 })).confirm()
  await expect(plan('generate_image', request)).rejects.toThrow(/密钥/)
  setSecret(c.ctx, 'images', 'private-credential')
  const card = await plan('generate_image', request)
  expect(card.detail).toContain('去元数据')
  expect(JSON.stringify(card)).not.toContain('private-credential')
  expect(fetch).not.toHaveBeenCalled()
  await card.confirm()
  const [url, init] = fetch.mock.calls[0]
  expect(url).toMatch(/edits$/)
  expect((init.body as FormData).get('image[]')).toHaveProperty('type', 'image/webp')
  const [item] = (await read('list_album')).assets
  expect(item.projectId).toBe('p')
  await expect(card.confirm()).rejects.toThrow(/变化/)
  await (await plan('generate_image', { parentId: item.id, prompt: '绿色' })).confirm()
  await expect(plan('generate_image', { prompt: '蓝色' })).rejects.toThrow(/用完/)
  expect(fetch).toHaveBeenCalledTimes(2)
  write(c.ctx, "INSERT INTO today_messages(id,role,text,createdAt) VALUES(2,'system','reset',2)")
  expect((await read('list_album')).attachments).toEqual([])
})
