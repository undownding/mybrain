import { EnvHttpProxyAgent } from 'undici'

// Return only the variables needed by the separate Codex model client.
export function openaiProxyEnv(): Record<string, string> {
  const env = process.env
  const proxy =
    env.MYBRAIN_HTTPS_PROXY || (env.https_proxy ?? env.HTTPS_PROXY) || (env.http_proxy ?? env.HTTP_PROXY)
  if (!proxy) return {}
  const bypass = env.no_proxy ?? env.NO_PROXY
  return { HTTPS_PROXY: proxy, ...(bypass && { NO_PROXY: bypass }) }
}

let cached: { proxy: string; agent: EnvHttpProxyAgent } | undefined

function dispatcher() {
  const { HTTPS_PROXY: proxy } = openaiProxyEnv()
  if (cached && proxy !== cached.proxy) {
    void cached.agent.close().catch(() => {})
    cached = undefined
  }
  if (!proxy) return
  // Undici re-reads no_proxy/NO_PROXY for every dispatch. Only HTTPS targets
  // are allowed here, so keep the HTTP route unconfigured.
  if (!cached) {
    try {
      cached = { proxy, agent: new EnvHttpProxyAgent({ httpsProxy: proxy, httpProxy: '' }) }
    } catch {
      // URL parser errors can include the credentials embedded in the proxy URL.
      throw new Error('OpenAI 代理地址无效，请检查代理设置。')
    }
  }
  return cached.agent
}

// Use a request-scoped dispatcher. Changing Node's global proxy would also
// send unrelated traffic, including local requests, through the proxy.
export async function openaiFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input)
  if (
    url.protocol !== 'https:' ||
    !['auth.openai.com', 'api.openai.com'].includes(url.host) ||
    url.username ||
    url.password
  )
    throw new Error('OpenAI 请求地址无效。')
  const options = { ...init, redirect: 'error' as const, dispatcher: dispatcher() }
  return fetch(input, options)
}
