import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { beginLogin, connected, LoginError, logout } from './agent-auth.ts'
import type { Scope, Space } from './contracts.ts'
import { sessionHash } from './passkeys.ts'
import { fail } from './tasks.ts'

export type AuthStatus = {
  state: 'idle' | 'pending' | 'verifying' | 'failed' | 'connected'
  message?: string
  updatedAt?: number
}

type Attempt = {
  origin: string
  redirect: string
  session: string
  login: ReturnType<typeof beginLogin>
  expires: number
  returned?: { ticket: string; params: URLSearchParams }
  timer: NodeJS.Timeout
}

const base = '/api/:space/agent-auth'
const lifetime = 300_000
const expired = '授权链接已过期或已使用，请回到工作台的「设置 → 连接与权限」重新连接。'
const loginError = (err: unknown) =>
  err instanceof LoginError ? err.message : '无法完成 ChatGPT 授权，请检查服务端网络和本地凭据目录后重试。'

export function registerAgentAuth(
  app: FastifyInstance,
  resolve: (req: FastifyRequest) => Space,
  sessionValid: (hash: string) => boolean,
) {
  // Only the web process owns attempts. Never persist authorization codes,
  // verifiers, or callback tickets. A restart invalidates pending attempts.
  const attempts = new Map<Scope, Attempt>()
  const statuses = new Map<Scope, AuthStatus>()
  function set(scope: Scope, state: AuthStatus['state'], message?: string) {
    statuses.set(scope, { state, message, updatedAt: Date.now() })
  }
  function clear(scope: Scope) {
    clearTimeout(attempts.get(scope)?.timer)
    attempts.delete(scope)
  }
  function busy(scope: Scope) {
    if (statuses.get(scope)?.state === 'verifying') fail('正在验证 ChatGPT 授权，请稍候。', 409)
  }
  app.addHook('onClose', async () => {
    for (const scope of attempts.keys()) clear(scope)
  })
  app.get(base + '/status', (req) => {
    const ctx = resolve(req)
    return statuses.get(ctx.scope) ?? { state: connected(ctx) ? 'connected' : 'idle' }
  })
  app.post(base + '/start', (req) => {
    const ctx = resolve(req)
    const { scope } = ctx
    busy(scope)
    const origin = new URL(req.headers.origin!)
    if (origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname))
      fail('请在运行 MyBrain 的电脑上打开本机工作台完成授权。', 403)
    const callback = new URL('/auth/callback', origin)
    callback.hostname = '127.0.0.1'
    clear(scope)
    try {
      const login = beginLogin(ctx, callback.href)
      const timer = setTimeout(() => {
        if (attempts.get(scope)?.login !== login) return
        clear(scope)
        set(scope, 'failed', expired)
      }, lifetime)
      timer.unref()
      attempts.set(scope, {
        origin: origin.origin,
        redirect: callback.href,
        session: sessionHash(req),
        login,
        expires: Date.now() + lifetime,
        timer,
      })
      set(scope, 'pending')
      return { url: login.url }
    } catch (err) {
      set(scope, 'failed', loginError(err))
      fail(loginError(err))
    }
  })

  // OpenAI returns to an IPv4 loopback literal. localhost cookies cannot be
  // assumed here. Return only an opaque single-use ticket to the original
  // origin, then require its original authenticated session to finish.
  app.get('/auth/callback', { exposeHeadRoute: false }, (req, res) => {
    res.headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    const address = 'http://' + req.headers.host + '/auth/callback'
    const params = new URL(req.url, address).searchParams
    const state = params.get('state')
    const match = [...attempts].find(([, a]) => a.login.state === state)
    if (!match || params.getAll('state').length !== 1)
      return res.code(400).type('text/plain; charset=utf-8').send(expired)
    const [scope, attempt] = match
    if (
      attempt.returned ||
      attempt.redirect !== address ||
      attempt.expires <= Date.now() ||
      !sessionValid(attempt.session)
    )
      return res.code(400).type('text/plain; charset=utf-8').send(expired)
    const ticket = randomBytes(32).toString('base64url')
    const returned = new URLSearchParams()
    for (const key of ['state', 'code', 'client_id', 'error']) {
      const values = params.getAll(key)
      if (values.length > 1) return res.code(400).type('text/plain; charset=utf-8').send('授权回调无效。')
      if (values.length) returned.set(key, values[0])
    }
    attempt.returned = { ticket, params: returned }
    return res.redirect(attempt.origin + '/?space=' + scope + '#settings/connection/' + ticket, 303)
  })

  app.post(base + '/finish', async (req) => {
    const { scope } = resolve(req)
    const { ticket } = z
      .object({ ticket: z.string().regex(/^[\w-]{43}$/) })
      .strict()
      .parse(req.body)
    const attempt = attempts.get(scope)
    if (
      !attempt?.returned ||
      attempt.returned.ticket !== ticket ||
      attempt.expires <= Date.now() ||
      attempt.session !== sessionHash(req) ||
      attempt.origin !== req.headers.origin
    )
      fail(expired, 400)
    // Consume before doing any I/O. No retry can re-use an exchanged code.
    clear(scope)
    set(scope, 'verifying')
    try {
      await attempt.login.complete(attempt.returned.params, () => sessionValid(attempt.session))
      statuses.delete(scope)
      return { connected: true }
    } catch (err) {
      set(scope, 'failed', loginError(err))
      fail(loginError(err))
    }
  })
  app.post(base + '/logout', async (req) => {
    const ctx = resolve(req)
    z.object({ confirmed: z.literal(true) })
      .strict()
      .parse(req.body)
    busy(ctx.scope)
    clear(ctx.scope)
    set(ctx.scope, 'verifying')
    try {
      return { revoked: await logout(ctx) }
    } finally {
      statuses.delete(ctx.scope)
    }
  })
}
