import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isIP } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { z } from 'zod'
import { fail } from './tasks.ts'
import { hash } from './pair.ts'

export const publicLoginRoutes = new Set([
  '/api/pair',
  '/api/passkeys/config',
  '/api/passkeys/login/options',
  '/api/passkeys/login/verify',
])
export const sessionHash = (req: FastifyRequest) =>
  hash(req.headers.cookie?.match(/(?:^|;\s*)mb=([\da-f]{64})(?:;|$)/)?.[1] || '')

function cookie(req: FastifyRequest, name: string, value: string, seconds: number) {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')
  return (
    name +
    '=' +
    value +
    '; SameSite=Strict; HttpOnly; Path=/; Max-Age=' +
    seconds +
    (local ? '' : '; Secure')
  )
}

export function issueSession(db: DatabaseSync, req: FastifyRequest, res: FastifyReply, key?: string) {
  const value = randomBytes(32).toString('hex')
  const id = hash(value)
  db.prepare("INSERT INTO tokens VALUES(?,'session',?)").run(id, Date.now() + 30 * 86400000)
  if (key) db.prepare('INSERT INTO passkey_sessions VALUES(?,?)').run(id, key)
  res.header('Set-Cookie', cookie(req, 'mb', value, 2592000))
  return { ok: true }
}

const keyName = z.string().trim().min(1).max(64)
const registration = z.object({ name: keyName })
const credential = z
  .object({
    id: z.string().min(1).max(2048),
    type: z.literal('public-key'),
    response: z.object({}).passthrough(),
  })
  .passthrough()
type Ceremony = { challenge: string; origin: string; expires: number; session?: string; name?: string }
type SavedKey = { id: string; publicKey: Uint8Array; counter: number; credentialId: string }
const timeout = 120_000
const challengeCookie = (req: FastifyRequest) =>
  req.headers.cookie?.match(/(?:^|;\s*)mb_challenge=([a-f0-9]{64})(?:;|$)/)?.[1] || ''

const isAddress = (url: URL) => isIP(url.hostname.replace(/^\[|\]$/g, ''))

export function passkeyOrigin(allowed: string | null, rpID: string | undefined) {
  if (rpID === undefined) return null
  const url = allowed && new URL(allowed)
  if (!url || url.protocol !== 'https:' || isAddress(url) || url.hostname !== rpID.toLowerCase())
    throw new Error('MYBRAIN_PASSKEY_RP_ID 必须与 MYBRAIN_ORIGIN 的 HTTPS 域名一致，不含协议和端口。')
  return url.origin
}

export function registerPasskeys(app: FastifyInstance, db: DatabaseSync, keyOrigin: string | null) {
  // Host and Origin have already passed the application allowlist. A pinned
  // installation still allows local pairing, but only one WebAuthn origin.
  function relyingParty(req: FastifyRequest) {
    const origin = req.headers.origin!
    if (keyOrigin && origin !== keyOrigin) fail(`请前往 ${keyOrigin} 创建或使用 Passkey。`, 403)
    const url = new URL(origin)
    if (isAddress(url) || (url.protocol !== 'https:' && url.hostname !== 'localhost'))
      fail('请使用 localhost 或 HTTPS 域名登录。')
    return { origin, rpID: url.hostname }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS passkey_owner (id INTEGER PRIMARY KEY CHECK(id=1), handle BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY, credentialId TEXT NOT NULL UNIQUE, rpID TEXT NOT NULL, name TEXT NOT NULL,
      publicKey BLOB NOT NULL, counter INTEGER NOT NULL, createdAt INTEGER NOT NULL, lastUsedAt INTEGER
    );
    CREATE TABLE IF NOT EXISTS passkey_sessions (
      hash TEXT PRIMARY KEY REFERENCES tokens ON DELETE CASCADE,
      keyId TEXT NOT NULL REFERENCES passkeys ON DELETE CASCADE
    );
  `)
  db.prepare('INSERT OR IGNORE INTO passkey_owner VALUES(1,?)').run(randomBytes(32))
  const owner = db.prepare('SELECT handle FROM passkey_owner WHERE id=1').get()!.handle as Uint8Array
  const userID = Uint8Array.from(owner)
  const pending = new Map<string, Ceremony>()
  function begin(req: FastifyRequest, res: FastifyReply, challenge: string, name?: string) {
    const now = Date.now()
    pending.delete(challengeCookie(req))
    for (const [key, value] of pending) if (value.expires <= now) pending.delete(key)
    if (pending.size >= 256) fail('验证请求过多，请稍后再试。', 429)
    const nonce = randomBytes(32).toString('hex')
    pending.set(nonce, {
      challenge,
      origin: req.headers.origin!,
      expires: now + timeout,
      ...(name && { name, session: sessionHash(req) }),
    })
    res.header('Set-Cookie', cookie(req, 'mb_challenge', nonce, timeout / 1000))
  }
  function consume(req: FastifyRequest, register: boolean) {
    const nonce = challengeCookie(req)
    const entry = pending.get(nonce)
    pending.delete(nonce)
    if (
      !entry ||
      entry.expires <= Date.now() ||
      entry.origin !== req.headers.origin ||
      entry.session !== (register ? sessionHash(req) : undefined)
    )
      fail('验证已过期，请重新操作。', 400)
    return entry
  }

  app.get('/api/passkeys/config', () => ({ origin: keyOrigin }))
  app.get('/api/passkeys', (req) => ({
    keys: db
      .prepare(
        `SELECT id, name, rpID, createdAt,lastUsedAt,
     EXISTS(SELECT 1 FROM passkey_sessions WHERE hash=? AND keyId=passkeys.id) AS current
     FROM passkeys ORDER BY createdAt DESC`,
      )
      .all(sessionHash(req)),
  }))
  app.post('/api/passkeys/register/options', async (req, res) => {
    const { rpID } = relyingParty(req)
    const { name } = registration.parse(req.body)
    const options = await generateRegistrationOptions({
      rpID,
      rpName: 'MyBrain',
      userID,
      userName: 'MyBrain',
      userDisplayName: 'MyBrain 工作台',
      attestationType: 'none',
      timeout,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: db.prepare('SELECT credentialId AS id FROM passkeys WHERE rpID=?').all(rpID) as {
        id: string
      }[],
    })
    begin(req, res, options.challenge, name)
    return options
  })
  app.post('/api/passkeys/register/verify', { bodyLimit: 128 * 1024 }, async (req) => {
    const { origin, rpID } = relyingParty(req)
    const entry = consume(req, true)
    const response = credential.parse(req.body) as unknown as RegistrationResponseJSON
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      requireUserPresence: true,
    }).catch(() => fail('未能验证此通行密钥，请重试。'))
    if (!result.verified) fail('未能验证此通行密钥。')
    const key = result.registrationInfo.credential
    if (
      !db
        .prepare("SELECT 1 FROM tokens WHERE kind='session' AND hash=? AND expires>?")
        .get(entry.session!, Date.now())
    )
      fail('登录已失效', 401)
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,?,?,?,?,NULL)').run(
      randomUUID(),
      key.id,
      rpID,
      entry.name!,
      key.publicKey,
      key.counter,
      Date.now(),
    )
    return { ok: true }
  })
  app.post('/api/passkeys/login/options', async (req, res) => {
    const { rpID } = relyingParty(req)
    // Discoverable credentials let the authenticator select this installation's
    // key without publishing any enrolled credential IDs before sign-in.
    const options = await generateAuthenticationOptions({ rpID, timeout, userVerification: 'required' })
    begin(req, res, options.challenge)
    return options
  })
  app.post('/api/passkeys/login/verify', { bodyLimit: 128 * 1024 }, async (req, res) => {
    const { origin, rpID } = relyingParty(req)
    const entry = consume(req, false)
    const response = credential.parse(req.body) as unknown as AuthenticationResponseJSON
    const saved = db
      .prepare('SELECT * FROM passkeys WHERE rpID=? AND credentialId=?')
      .get(rpID, response.id) as SavedKey | undefined
    const error = '此通行密钥无法登录，请重试或使用配对码。'
    if (!saved || response.response.userHandle !== Buffer.from(userID).toString('base64url'))
      fail(error, 401)
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: saved.credentialId,
        publicKey: Uint8Array.from(saved.publicKey),
        counter: saved.counter,
      },
      requireUserVerification: true,
    }).catch(() => fail(error, 401))
    if (!result.verified) fail(error, 401)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (
        !db
          .prepare('UPDATE passkeys SET lastUsedAt=?,counter=? WHERE id=? AND counter=?')
          .run(Date.now(), result.authenticationInfo.newCounter, saved.id, saved.counter).changes
      )
        fail(error, 401)
      const session = issueSession(db, req, res, saved.id)
      db.exec('COMMIT')
      return session
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })
  app.post('/api/passkeys/rename', (req) => {
    const { id, name } = registration.extend({ id: z.string().uuid() }).parse(req.body)
    if (!db.prepare('UPDATE passkeys SET name=? WHERE id=?').run(name, id).changes)
      fail('通行密钥不存在', 404)
    return { ok: true }
  })
  app.post('/api/passkeys/delete', (req, res) => {
    const { id } = z.object({ id: z.string().uuid(), confirmed: z.literal(true) }).parse(req.body)
    db.exec('BEGIN IMMEDIATE')
    try {
      const signedOut = !!db
        .prepare('SELECT 1 FROM passkey_sessions WHERE hash=? AND keyId=?')
        .get(sessionHash(req), id)
      db.prepare('DELETE FROM tokens WHERE hash IN (SELECT hash FROM passkey_sessions WHERE keyId=?)').run(
        id,
      )
      if (!db.prepare('DELETE FROM passkeys WHERE id=?').run(id).changes) fail('通行密钥不存在', 404)
      db.exec('COMMIT')
      if (signedOut) res.header('Set-Cookie', cookie(req, 'mb', '', 0))
      return { signedOut }
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })
}
