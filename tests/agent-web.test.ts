import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'

let root: string, app: Awaited<ReturnType<typeof buildApp>>, cookie: string
const host = 'localhost:4317'
const origin = 'http://' + host
const send = vi.fn()
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-oauth-'))
  app = await buildApp(root, 'https://private.test')
  cookie = await pair()
  vi.stubGlobal('fetch', send)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  send.mockReset()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})
async function pair() {
  const db = authDB(root)
  const code = newCode(db)
  db.close()
  const res = await app.inject({
    url: '/api/pair',
    method: 'POST',
    headers: { host, origin, 'content-type': 'application/json' },
    payload: { code },
  })
  expect(res.statusCode).toBe(200)
  return String(res.headers['set-cookie']).split(';')[0]
}
function post(action: string, payload: object = {}, session = cookie, space = 'work', address = origin) {
  return app.inject({
    url: '/api/' + space + '/agent-auth/' + action,
    method: 'POST',
    headers: {
      host: new URL(address).host,
      origin: address,
      cookie: session,
      'content-type': 'application/json',
    },
    payload,
  })
}
async function state(space = 'work') {
  const res = await app.inject({ url: '/api/' + space + '/agent-auth/status', headers: { host, cookie } })
  expect(res.headers['cache-control']).toBe('no-store')
  return res.json()
}
async function start() {
  const res = await post('start')
  expect(res.statusCode).toBe(200)
  const url = new URL(res.json().url)
  expect(url.origin).toBe('https://auth.openai.com')
  expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:4317/auth/callback')
  return url.searchParams.get('state')!
}
function callback(state: string, query = 'code=secret-code&client_id=issued', address = '127.0.0.1:4317') {
  return app.inject({ url: '/auth/callback?state=' + state + '&' + query, headers: { host: address } })
}
async function ticket(state: string, query?: string) {
  const res = await callback(state, query)
  expect(res.statusCode).toBe(303)
  expect(res.headers['cache-control']).toBe('no-store')
  const url = new URL(String(res.headers.location))
  expect(url.origin).toBe(origin)
  expect(url.search).toBe('?space=work')
  expect(url.hash).toMatch(/^#settings\/connection\/[\w-]{43}$/)
  expect(url.href).not.toContain('secret-code')
  return { ticket: url.hash.split('/').at(-1) }
}

it('requires a paired loopback origin, discards superseded attempts, and rejects replay or wrong session', async () => {
  expect((await post('start', {}, '')).statusCode).toBe(401)
  expect((await post('start', {}, cookie, 'work', 'https://private.test')).statusCode).toBe(403)
  const stale = await start()
  const current = await start()
  expect((await callback(stale)).statusCode).toBe(400)
  expect((await callback(current, undefined, host)).statusCode).toBe(400)
  expect((await callback(current, 'state=duplicate')).statusCode).toBe(400)
  const handoff = await ticket(current)
  expect((await callback(current)).statusCode).toBe(400)
  expect((await post('finish', handoff, await pair())).statusCode).toBe(400)
  expect((await post('finish', handoff, cookie, 'personal')).statusCode).toBe(404)
  expect((await post('finish', handoff, cookie, 'work', 'http://localhost:6543')).statusCode).toBe(400)
  expect((await state()).state).toBe('pending')
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(new Response('secret-code private upstream error', { status: 403 }))
  expect((await post('finish', handoff)).json().message).toContain('403')
  expect((await post('finish', handoff)).statusCode).toBe(400)
  expect(send).toHaveBeenCalledTimes(1)
  const status = await state()
  expect(status.state).toBe('failed')
  expect(status.message).toContain('换取 ChatGPT 令牌')
  expect(JSON.stringify(status)).not.toContain('secret-code')
  expect((await post('start', {}, cookie, 'personal')).statusCode).toBe(404)
})
it('displays declined or incomplete consent without any exchange, and expires attempts', async () => {
  for (const query of [
    'error=access_denied&error_description=private-value',
    'code=secret-code',
    'client_id=issued',
  ]) {
    const handoff = await ticket(await start(), query)
    expect((await post('finish', handoff)).statusCode).toBe(400)
    const status = await state()
    expect(status.state).toBe('failed')
    expect(JSON.stringify(status)).not.toContain('private-value')
  }
  const id = await start()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000)
  expect((await callback(id)).statusCode).toBe(400)
  expect(send).not.toHaveBeenCalled()
})
it('invalidates pending authorization on logout and requires explicit disconnection', async () => {
  const id = await start()
  expect((await post('logout')).statusCode).toBe(400)
  expect((await post('logout', { confirmed: true })).statusCode).toBe(200)
  expect((await state()).state).toBe('idle')
  expect((await callback(id)).statusCode).toBe(400)
  const another = await start()
  await app.inject({
    url: '/api/logout',
    method: 'POST',
    headers: { host, origin, cookie, 'content-type': 'application/json' },
    payload: {},
  })
  expect((await callback(another)).statusCode).toBe(400)
  expect(send).not.toHaveBeenCalled()
})
it('identifies a configuration fetch failure, blocks concurrent attempts and does not report success', async () => {
  const handoff = await ticket(await start())
  const gotToken = Promise.withResolvers<void>()
  const metadata = Promise.withResolvers<Response>()
  send
    .mockResolvedValueOnce(
      Response.json({
        id_token: 'id',
        scope: 'chatgpt.tokens.use.direct',
        access_token: 'access',
        refresh_token: 'refresh',
        expires_in: 600,
      }),
    )
    .mockImplementationOnce(() => {
      gotToken.resolve()
      return metadata.promise
    })
  const finishing = post('finish', handoff).then((r) => r)
  await gotToken.promise
  expect((await state()).state).toBe('verifying')
  expect((await post('start')).statusCode).toBe(409)
  expect((await post('logout', { confirmed: true })).statusCode).toBe(409)
  metadata.resolve(new Response('blocked', { status: 403 }))
  expect((await finishing).json().message).toContain('获取 ChatGPT 登录配置')
  expect((await state()).state).toBe('failed')
})
