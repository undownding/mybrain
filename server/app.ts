import fastify from 'fastify'
import type { FastifyRequest } from 'fastify'
import serve from '@fastify/static'
import { existsSync, createReadStream, statSync } from 'node:fs'
import {
  issueSession,
  passkeyOrigin,
  publicLoginRoutes,
  registerPasskeys,
  sessionHash,
} from './passkeys.ts'
import { registerAttachments } from './chat-attachments.ts'
import { registerActions } from './chat-tools.ts'
import { registerToday } from './today.ts'
import { registerAgentAuth } from './agent-web.ts'
import { join, resolve } from 'node:path'
import { ZodError } from 'zod'
import { authDB, hash } from './pair.ts'
import { rootDir } from './db.ts'
import { openWorkbench } from './workbench.ts'
import { registerDomain } from './domain.ts'
import { registerExtensions } from './extensions.ts'
import { fail } from './tasks.ts'
import type { Scope } from './contracts.ts'

export async function buildApp(root = rootDir, origin = process.env.MYBRAIN_ORIGIN, assets = root) {
  const allowed = origin ? new URL(origin).origin : null
  const keyOrigin = passkeyOrigin(allowed, process.env.MYBRAIN_PASSKEY_RP_ID)
  const app = fastify({ bodyLimit: 1024 * 1024 })
  const auth = authDB(root)
  const workspace = openWorkbench(root)
  function ctx(req: FastifyRequest) {
    const s = (req.params as { space: Scope }).space
    if (s !== 'work') fail('该入口已停用，请刷新工作台。', 404)
    return workspace
  }
  app.addHook('onClose', async () => {
    auth.close()
    workspace.db.close()
  })
  const valid = (session: string) =>
    !!auth
      .prepare("SELECT 1 FROM tokens WHERE hash=? AND kind='session' AND expires>?")
      .get(session, Date.now())
  app.addHook('onRequest', async (req, res) => {
    const host = req.headers.host || ''
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
    if (!local && (!allowed || 'https://' + host !== allowed)) fail('主机未授权', 403)
    if (
      !local &&
      process.env.MYBRAIN_OWNER &&
      req.headers['tailscale-user-login'] !== process.env.MYBRAIN_OWNER
    )
      fail('此工作台仅限本人访问', 403)
    res.headers({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    })
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (
        req.headers.origin !== (local ? 'http://' + host : allowed) ||
        !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
      )
        fail('请求来源无效', 403)
    }
    // Validate route metadata rather than raw URLs (including encoded paths).
    if (req.routeOptions.url?.startsWith('/api/')) {
      res.header('cache-control', 'no-store')
      if (!publicLoginRoutes.has(req.routeOptions.url) && !valid(sessionHash(req)))
        fail('需要设备配对', 401)
    }
  })
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, res) => {
    if (
      err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' &&
      [
        '/api/:space/chat',
        '/api/:space/conversations',
        '/api/:space/issues',
        '/api/:space/issues/update',
      ].includes(req.routeOptions.url || '')
    )
      return res.code(413).send({ message: '消息过大，附件总大小不能超过 16 MiB。' })
    if (err.code === 'credential') return res.code(400).send({ code: err.code, message: err.message })
    if (err instanceof ZodError)
      return res.code(400).send({ message: '请检查输入内容：' + err.issues[0]?.path.join('.') })
    if (err.message?.includes('UNIQUE constraint')) return res.code(409).send({ message: '记录已存在' })
    const code = err.statusCode || 500
    if (code >= 500) console.error(req.routeOptions.url, err.code || err.name)
    return res.code(code).send({ message: code < 500 ? err.message : '服务器处理失败，请检查本机日志' })
  })
  app.post('/api/pair', (req, res) => {
    const code = String((req.body as { code?: string })?.code || '')
      .trim()
      .toLowerCase()
    if (
      !auth
        .prepare("DELETE FROM tokens WHERE kind='pair' AND hash=? AND expires>?")
        .run(hash(code), Date.now()).changes
    )
      fail('配对码无效或已过期', 403)
    return issueSession(auth, req, res)
  })
  registerPasskeys(app, auth, keyOrigin)
  registerAgentAuth(app, ctx, valid)
  registerToday(app, ctx)
  registerActions(app, ctx)
  registerAttachments(app, ctx)
  app.post('/api/logout', (req, res) => {
    auth.prepare('DELETE FROM tokens WHERE hash=?').run(sessionHash(req))
    res.header('Set-Cookie', 'mb=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict')
    return { ok: true }
  })
  registerDomain(app, ctx)
  registerExtensions(app, ctx)
  app.get('/api/companion/:file', (req, res) => {
    const file = (req.params as { file: string }).file
    if (!/^(idle|happy|thinking|working|concerned|celebrate)\.(webm|png)$/.test(file)) fail('未找到', 404)
    const path = join(assets, 'companion', file)
    if (!existsSync(path)) fail('副官素材未安装', 404)
    const size = statSync(path).size
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
    const start = Number(range?.[1] || 0),
      end = Math.min(Number(range?.[2] || size - 1), size - 1)
    if (start > end) return res.code(416).send()
    res.headers({
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'private, max-age=86400',
    })
    if (range) res.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    return res
      .type(file.endsWith('webm') ? 'video/webm' : 'image/png')
      .send(createReadStream(path, { start, end }))
  })
  const dist = resolve('dist')
  if (existsSync(join(dist, 'index.html'))) await app.register(serve, { root: dist, wildcard: false })
  return app
}
