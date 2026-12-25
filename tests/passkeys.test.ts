import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'

const host = 'localhost:4317'
const headers = { host, origin: 'http://' + host, 'content-type': 'application/json' }
const base = '/api/passkeys'
const name = '常用电脑'
const invalid = { id: 'abcd', type: 'public-key', response: {} }
let app: Awaited<ReturnType<typeof buildApp>>, root: string

function post(path: string, payload: object, cookie = '', extra: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: base + path,
    headers: { ...headers, cookie, ...extra },
    payload,
  })
}
const cookieOf = (res: { headers: Record<string, unknown> }) =>
  String(res.headers['set-cookie']).split(';')[0]
async function pair() {
  const db = authDB(root)
  const code = newCode(db)
  db.close()
  const res = await app.inject({ method: 'POST', url: '/api/pair', headers, payload: { code } })
  expect(res.statusCode).toBe(200)
  return cookieOf(res)
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-passkeys-'))
  app = await buildApp(root)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

it('keeps enrollment, management and today private while allowing discoverable login', async () => {
  for (const url of [base, '/api/work/chat', '/api/personal/chat'])
    expect((await app.inject({ url, headers: { host } })).statusCode).toBe(401)
  for (const path of ['/register/options', '/register/verify', '/rename', '/delete'])
    expect((await post(path, { name })).statusCode).toBe(401)
  const login = await post('/login/options', {})
  expect(login.statusCode).toBe(200)
  expect(login.headers['cache-control']).toBe('no-store')
  expect(login.headers['set-cookie']).toContain('HttpOnly')
  expect(login.json()).toMatchObject({ rpId: 'localhost', userVerification: 'required' })
  expect(login.json().allowCredentials ?? []).toEqual([])
  expect((await post('/login/verify', invalid, cookieOf(login))).statusCode).toBe(401)
  expect((await post('/login/verify', invalid, cookieOf(login))).statusCode).toBe(400)
})

it('uses a stable owner handle, fresh challenges, and a hostname with an exact origin', async () => {
  const cookie = await pair()
  const a = await post('/register/options', { name }, cookie)
  expect(a.statusCode).toBe(200)
  expect(a.json()).toMatchObject({
    rp: { id: 'localhost' },
    authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
  })
  const b = await post('/register/options', { name }, await pair())
  expect(a.json().user.id).toBe(b.json().user.id)
  expect(a.json().challenge).not.toBe(b.json().challenge)
  expect((await post('/register/options', { name: '  ' }, cookie)).statusCode).toBe(400)
  expect(
    (await post('/register/options', { name }, cookie, { origin: 'http://localhost:9876' })).statusCode,
  ).toBe(403)
  expect(
    (
      await post('/login/options', {}, '', { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317' })
    ).json().message,
  ).toContain('localhost')
  const otherPort = await post('/register/verify', invalid, cookie + '; ' + cookieOf(a), {
    host: 'localhost:9876',
    origin: 'http://localhost:9876',
  })
  expect(otherPort.json().message).toContain('过期')
})

it('binds enrollment to its paired session and purpose, consuming even unsuccessful challenges', async () => {
  const a = await pair(),
    b = await pair()
  const start = async () => cookieOf(await post('/register/options', { name }, a))
  const nonce = await start()
  const verify = (session: string, challenge: string) =>
    post('/register/verify', invalid, session + '; ' + challenge)
  expect((await verify(b, nonce)).json().message).toContain('过期')
  expect((await verify(a, nonce)).json().message).toContain('过期')
  expect((await post('/login/verify', invalid, await start())).json().message).toContain('过期')
  expect((await verify(a, cookieOf(await post('/login/options', {})))).json().message).toContain('过期')
  const current = await start()
  expect((await verify(a, current)).json().message).toContain('未能验证')
  expect((await verify(a, current)).json().message).toContain('过期')
  const old = await start()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121000)
  expect((await verify(a, old)).json().message).toContain('过期')
  expect((await app.inject({ url: base, headers: { host, cookie: a } })).json()).toEqual({ keys: [] })
})
