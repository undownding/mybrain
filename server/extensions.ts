import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Space } from './contracts.ts'
import { one, secret, setSecret } from './db.ts'
import { catalog, invalid, proposeConfig, revert, review, revisions } from './ext-policy.ts'
import { ghStatus } from './evidence-github.ts'
import { importCodexProgress } from './codex-sessions.ts'
import { registerImages } from './ext-images.ts'

export { proposeConfig } from './ext-policy.ts'
const id = z.string().uuid()
const decision = z.object({ id, confirm: z.boolean() }).strict()
const credentials = z
  .object({
    name: z.enum(['github', 'images']),
    value: z
      .string()
      .max(4096)
      .regex(/^[\x21-\x7e]*$/),
    confirmed: z.literal(true),
  })
  .strict()

export function registerExtensions(app: FastifyInstance, resolve: (request: FastifyRequest) => Space) {
  const base = '/api/:space/settings'
  app.post(base + '/codex-progress', async (req) => {
    const ctx = resolve(req)
    const result = await importCodexProgress(ctx)
    if (!result.enabled) invalid('请先开启并确认「整理 Codex 会话」。')
    return result
  })
  app.get(base, async (req) => {
    const ctx = resolve(req)
    return {
      ...catalog(ctx),
      revisions: revisions(ctx),
      imagesKey: !!secret(ctx, 'images'),
      githubCli: await ghStatus(),
      githubKey: !!secret(ctx, 'github'),
    }
  })
  app.post(base + '/propose', (req) => ({ id: proposeConfig(resolve(req), req.body) }))
  app.post(base + '/review', (req) => {
    const body = decision.safeParse(req.body)
    if (!body.success) invalid('无效的变更。')
    review(resolve(req), body.data.id, body.data.confirm)
    return { ok: true }
  })
  app.post(base + '/revert', (req) => {
    const body = z.object({ id }).safeParse(req.body)
    if (!body.success) invalid('无效的版本。')
    return { id: revert(resolve(req), body.data.id) }
  })
  app.post(base + '/credentials', (req) => {
    const body = credentials.safeParse(req.body)
    if (!body.success) invalid('请确认使用有效凭据。')
    setSecret(resolve(req), body.data.name, body.data.value)
    return { ok: true }
  })
  app.post(base + '/push-state', (req) => {
    const ctx = resolve(req)
    const body = z.object({ endpoint: z.string().max(4096) }).safeParse(req.body)
    if (!body.success) invalid('无效的订阅。')
    const table = one(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='push_devices'")
    return {
      subscribed: !!table && !!one(ctx, 'SELECT 1 FROM push_devices WHERE endpoint=?', body.data.endpoint),
    }
  })
  registerImages(app, resolve)
}
