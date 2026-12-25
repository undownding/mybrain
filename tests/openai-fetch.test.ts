import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, ProxyAgent } from 'undici'
import { openaiFetch, openaiProxyEnv } from '../server/openai-fetch.ts'

const auth = 'https://auth.openai.com/.well-known/openid-configuration'
const api = 'https://api.openai.com/v1/models'
const send = vi.fn(
  async (_input: string | URL | Request, _init: RequestInit & { dispatcher?: EnvHttpProxyAgent }) =>
    new Response('mock'),
)
beforeEach(() => {
  for (const key of [
    'MYBRAIN_HTTPS_PROXY',
    'https_proxy',
    'HTTPS_PROXY',
    'http_proxy',
    'HTTP_PROXY',
    'NO_PROXY',
    'no_proxy',
  ])
    vi.stubEnv(key, undefined)
  vi.stubGlobal('fetch', send)
})
afterEach(() => {
  send.mockClear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('uses ordinary fetch without a proxy, preserving request options while forbidding redirects', async () => {
  const req = new Request(auth)
  const signal = AbortSignal.timeout(1_000)
  expect(openaiProxyEnv()).toEqual({})
  await openaiFetch(req, { signal, redirect: 'follow' })
  expect(send.mock.calls[0][0]).toBe(req)
  expect(send.mock.calls[0][1]).toMatchObject({ signal, redirect: 'error' })
  expect(send.mock.calls[0][1].dispatcher).toBeUndefined()
  for (const target of [
    'http://auth.openai.com',
    'https://api.openai.com:8000',
    'https://api.openai.com.invalid',
    'https://user@api.openai.com',
    'https://localhost/',
  ]) {
    await expect(openaiFetch(target)).rejects.toThrow('地址无效')
  }
  expect(send).toHaveBeenCalledTimes(1)
})

it('selects the dedicated proxy first and exports only normalized proxy settings', () => {
  vi.stubEnv('OTHER_PRIVATE_VALUE', 'private')
  vi.stubEnv('NO_PROXY', 'api.openai.com')
  const keys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'MYBRAIN_HTTPS_PROXY']
  for (const [index, key] of keys.entries()) {
    const proxy = 'http://proxy' + index + '.invalid:1234'
    vi.stubEnv(key, proxy)
    expect(openaiProxyEnv()).toEqual({ HTTPS_PROXY: proxy, NO_PROXY: 'api.openai.com' })
  }
  vi.stubEnv('no_proxy', '*')
  expect(openaiProxyEnv().NO_PROXY).toBe('*')
})

it('routes only eligible OpenAI requests through the proxy and honors NO_PROXY without global changes', async () => {
  const global = getGlobalDispatcher()
  vi.stubEnv('MYBRAIN_HTTPS_PROXY', 'http://proxy.invalid:1234')
  vi.stubEnv('NO_PROXY', 'api.openai.com')
  await openaiFetch(new URL(auth))
  await openaiFetch(api)
  const agent = send.mock.calls[0][1].dispatcher!
  expect(agent).toBeInstanceOf(EnvHttpProxyAgent)
  expect(send.mock.calls[1][1].dispatcher).toBe(agent)
  const proxy = vi.spyOn(ProxyAgent.prototype, 'dispatch').mockReturnValue(true)
  const direct = vi.spyOn(Agent.prototype, 'dispatch').mockReturnValue(true)
  const route = (url: string) =>
    agent.dispatch({ origin: new URL(url).origin, path: '/', method: 'GET' }, {})
  route(auth)
  expect(proxy).toHaveBeenCalledTimes(1)
  route(api)
  expect(direct).toHaveBeenCalledTimes(1)
  vi.stubEnv('no_proxy', '*.openai.com')
  route(auth)
  expect(direct).toHaveBeenCalledTimes(2)
  vi.stubEnv('MYBRAIN_HTTPS_PROXY', undefined)
  await openaiFetch(auth)
  expect(send.mock.calls[2][1].dispatcher).toBeUndefined()
  expect(getGlobalDispatcher()).toBe(global)
})

it('rejects malformed proxy configuration without echoing its credentials or connecting directly', async () => {
  vi.stubEnv('https_proxy', 'http://example:secret@localhost:invalid')
  await expect(openaiFetch(auth)).rejects.toThrow(/^OpenAI 代理地址无效，请检查代理设置。$/)
  expect(send).not.toHaveBeenCalled()
})
