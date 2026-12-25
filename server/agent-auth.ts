import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { openaiFetch } from './openai-fetch.ts'
import { z } from 'zod'
import type { Space } from './contracts.ts'

const issuer = 'https://auth.openai.com'
export const api = 'https://api.openai.com/v1'
const dynamic = 'dynamic_agent_client'
const planScope = 'chatgpt.tokens.use.direct'
const registration = z.object({
  clientId: z
    .string()
    .min(1)
    .refine((id) => id !== dynamic),
  sub: z.string().min(1),
  tokens: z
    .object({
      access: z.string().min(1),
      refresh: z.string().min(1),
      expires: z.number(),
      scopes: z.array(z.string()).refine((set) => set.includes(planScope)),
    })
    .optional(),
})
type Registration = z.infer<typeof registration>
export class LoginError extends Error {}
const retryLogin = new LoginError('请在「设置 → 连接与权限」重新授权 ChatGPT 订阅')
const random = () => randomBytes(32).toString('base64url')

function credentialPath(ctx: Space) {
  return join(ctx.dir, 'credentials', 'siwc.json')
}
function read(ctx: Space) {
  const path = credentialPath(ctx)
  if (!existsSync(path)) return undefined
  try {
    return registration.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    throw retryLogin
  }
}
function save(ctx: Space, data: Registration) {
  const path = credentialPath(ctx)
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true })
  renameSync(temp, path)
}

export function connected(ctx: Space) {
  try {
    return !!read(ctx)?.tokens
  } catch {
    return false
  }
}

// A SQLite writer lock is released by the OS on crashes. Never block the event
// loop while another process or in-process request refreshes a rotating token.
async function exclusive<T>(ctx: Space, op: () => Promise<T>) {
  const dir = join(ctx.dir, 'credentials')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(dir, 'oauth-lock.sqlite'))
  try {
    const start = Date.now()
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() - start > 25_000)
          throw new LoginError('ChatGPT 授权锁不可用，请稍后重试。')
        await delay(100)
      }
    }
    return await op()
  } finally {
    lock.close()
  }
}

async function authRequest(url: string, stage: string, params?: Record<string, string>) {
  if (new URL(url).origin !== issuer) throw new LoginError('授权服务地址错误')
  const response = await openaiFetch(url, {
    method: params ? 'POST' : 'GET',
    body: params && new URLSearchParams(params),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new LoginError(stage + '失败，请检查服务端网络和代理设置。')
  })
  if (!response.ok) {
    // Never expose an upstream response body, authorization code, URL or token.
    const hint = response.status === 403 ? '，请检查服务端代理和 ChatGPT 访问权限。' : '，请重新授权。'
    throw new LoginError(stage + '失败（HTTP ' + response.status + '）' + hint)
  }
  return response
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string(),
  id_token: z.string().optional(),
})
async function exchange(clientId: string, fields: Record<string, string>) {
  const response = await authRequest(
    issuer + '/api/accounts/oauth/token',
    fields.grant_type === 'refresh_token' ? '刷新 ChatGPT 令牌' : '换取 ChatGPT 令牌',
    {
      client_id: clientId,
      resource: api,
      ...fields,
    },
  )
  const parsed = tokenResponse.safeParse(await response.json())
  if (!parsed.success) throw retryLogin
  const data = parsed.data
  const scopes = data.scope.split(/\s+/)
  if (!scopes.includes(planScope)) throw new LoginError('未授予 ChatGPT 订阅额度权限，请重新授权')
  return {
    id: data.id_token,
    tokens: {
      access: data.access_token,
      refresh: data.refresh_token,
      scopes,
      expires: Date.now() + data.expires_in * 1_000,
    },
  }
}
export async function accessToken(ctx: Space) {
  const entry = read(ctx)
  if (!entry?.tokens) throw retryLogin
  if (entry.tokens.expires > Date.now() + 120_000) return entry.tokens.access
  return exclusive(ctx, async () => {
    const saved = read(ctx)
    if (!saved?.tokens) throw retryLogin
    if (saved.tokens.expires > Date.now() + 120_000) return saved.tokens.access
    const { tokens } = await exchange(saved.clientId, {
      grant_type: 'refresh_token',
      refresh_token: saved.tokens.refresh,
    })
    save(ctx, { ...saved, tokens })
    return tokens.access
  })
}

async function discovery() {
  const response = await authRequest(issuer + '/.well-known/openid-configuration', '获取 ChatGPT 登录配置')
  const metadata = z
    .object({
      issuer: z.literal(issuer),
      jwks_uri: z.string().url(),
      revocation_endpoint: z.string().url().optional(),
    })
    .parse(await response.json())
  if (new URL(metadata.jwks_uri).origin !== issuer) throw new Error('授权公钥地址错误')
  return metadata
}

function hostId(ctx: Space) {
  const path = join(ctx.dir, '..', '.siwc-host')
  try {
    writeFileSync(path, 'urn:uuid:' + randomUUID(), { mode: 0o600, flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  return readFileSync(path, 'utf8').trim()
}

// Secrets stay in this short-lived closure. The browser gets only the public
// authorization URL. The callback must be finished by the original session.
export function beginLogin(ctx: Space, redirect: string) {
  const saved = read(ctx)
  const previous = saved && { clientId: saved.clientId, sub: saved.sub }
  const state = random(),
    nonce = random(),
    verifier = random()
  const url = new URL(issuer + '/api/accounts/authorize')
  url.search = new URLSearchParams({
    client_id: previous?.clientId ?? dynamic,
    ...(previous ? {} : { agent_name_hint: 'MyBrain' }),
    ext_agent_host_id: hostId(ctx),
    response_type: 'code',
    redirect_uri: redirect,
    scope: 'openid profile email offline_access resource.invoke ' + planScope,
    resource: api,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()

  async function complete(params: URLSearchParams, active: () => boolean) {
    if (params.get('state') !== state) throw new LoginError('授权请求无效，请重新连接。')
    if (params.has('error'))
      throw new LoginError(
        params.get('error') === 'access_denied'
          ? '未同意 ChatGPT 授权，可以重新连接。'
          : 'ChatGPT 未完成授权，请重试。',
      )
    const code = params.get('code')
    const clientId = params.get('client_id') ?? previous?.clientId
    if (!code || !clientId || clientId === dynamic || (previous && clientId !== previous.clientId))
      throw new LoginError('授权回调信息不完整或与原有注册不一致，请重新连接。')
    const result = await exchange(clientId, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    })
    if (!result.id) throw retryLogin
    const meta = await discovery()
    const jwks = createRemoteJWKSet(new URL(meta.jwks_uri), {
      [customFetch]: (address, options) => openaiFetch(address, options),
      timeoutDuration: 15_000,
    })
    const { payload } = await jwtVerify(result.id, jwks, {
      issuer,
      audience: clientId,
      requiredClaims: ['exp', 'nonce', 'sub'],
      algorithms: ['RS256', 'ES256'],
    }).catch(() => {
      throw new LoginError('ChatGPT 身份校验失败，请检查服务端网络、时间并重试。')
    })
    if (!payload.sub || payload.nonce !== nonce || (previous && payload.sub !== previous.sub))
      throw new LoginError('ChatGPT 身份与此次请求或已绑定账号不一致。')
    const sub = payload.sub
    await exclusive(ctx, async () => {
      if (!active() || read(ctx)?.clientId !== previous?.clientId) throw retryLogin
      save(ctx, { clientId, sub, tokens: result.tokens })
    })
  }
  return { state, url: url.href, complete }
}

export async function logout(ctx: Space) {
  return exclusive(ctx, async () => {
    const entry = read(ctx)
    if (!entry?.tokens) return true
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const endpoint = (await discovery()).revocation_endpoint
          if (!endpoint) return false
          await authRequest(endpoint, '撤销 ChatGPT 授权', {
            token: entry.tokens.refresh,
            token_type_hint: 'refresh_token',
            client_id: entry.clientId,
          })
          return true
        } catch {
          if (!attempt) await delay(800)
        }
      }
      return false
    } finally {
      save(ctx, { clientId: entry.clientId, sub: entry.sub })
    }
  })
}

export function modelError(status: number) {
  if (status === 401 || status === 403) return retryLogin
  if (status === 429) return new Error('ChatGPT 达到用量限制，请检查订阅额度')
  return new Error('ChatGPT 请求失败 (' + status + ')')
}
export async function models(token: string) {
  const response = await openaiFetch(api + '/models', {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
  })
  if (!response.ok) throw modelError(response.status)
  const list = z
    .object({ models: z.array(z.object({ visibility: z.string().optional(), slug: z.string() })) })
    .safeParse(await response.json())
  if (!list.success) throw new Error('无法读取 ChatGPT 模型目录')
  const names = list.data.models.filter((model) => model.visibility === 'list').map((model) => model.slug)
  if (!names.length) throw new Error('此账号没有可用的订阅模型')
  return names
}
export async function selectModel(token: string, model: string) {
  return model && model !== 'auto' ? model : (await models(token))[0]!
}
