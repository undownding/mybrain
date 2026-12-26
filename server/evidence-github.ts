import { execFile } from 'node:child_process'
import type { Pull, Space } from './contracts.ts'
import { secret } from './db.ts'

export const DAY = 86_400_000
export const WEEK = 7 * DAY
export const repoPattern = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/

export type Snapshot = Pull & { branch: string; files: string[] }
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>
type Options = {
  now: number
  token?: string
  lastComplete?: number
  previous: Snapshot[]
  explicit: Set<number>
  paths: boolean
  fetcher?: Fetcher
  useCli?: boolean
}

const apiVersion = '2026-03-10'
type GhStatus = 'ready' | 'missing' | 'unavailable'
let enabled = false
let cached: { status: GhStatus; expires: number } | undefined
let probing: Promise<GhStatus> | undefined

// Only Web and Worker opt into using the host's GitHub login. An isolated
// buildApp (tests, previews) must never probe the host or contact GitHub.
export function enableGithubCli() {
  enabled = true
  void ghStatus()
}

function runGh(args: string[]) {
  const env: NodeJS.ProcessEnv = {
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  }
  for (const name of [
    'HOME',
    'PATH',
    'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'GH_CONFIG_DIR',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'NO_PROXY',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ])
    if (process.env[name]) env[name] = process.env[name]

  return new Promise<{ status: GhStatus; output: string }>((resolve) => {
    execFile(
      'gh',
      args,
      {
        env,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        // Never forward CLI diagnostics, account names or credentials into a
        // snapshot, error or log. The CLI handles its own authentication.
        const status = !error ? 'ready' : error.code === 'ENOENT' ? 'missing' : 'unavailable'
        resolve({ status, output: args[0] === 'api' ? stdout : '' })
      },
    )
  }).catch(() => ({ status: 'unavailable' as const, output: '' }))
}

export async function ghStatus(): Promise<GhStatus> {
  if (!enabled) return 'unavailable'
  if (cached && cached.expires > Date.now()) return cached.status
  probing ??= runGh(['auth', 'status', '--hostname', 'github.com'])
    .then(({ status }) => {
      cached = { status, expires: Date.now() + (status === 'ready' ? 60_000 : 15_000) }
      return status
    })
    .finally(() => {
      probing = undefined
    })
  return probing
}

export function ghReady() {
  void ghStatus()
  return cached?.status === 'ready'
}

export async function ghPage(slug: string, path: string) {
  // Construct every page locally. Following a remote Link with --paginate
  // would bypass our cursor, page budget and github.com host restrictions.
  const { status, output } = await runGh([
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    '--include',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    'X-GitHub-Api-Version: ' + apiVersion,
    '/repos/' + slug + '/pulls' + path,
  ])
  const code = /^HTTP\/[\d.]+\s+(\d{3})\b/.exec(output)?.[1]
  if (code && Number(code) >= 400) throw new Error('GitHub CLI 返回 HTTP ' + code)
  if (status !== 'ready') throw new Error('GitHub CLI 请求失败或超时，请检查 gh 登录和仓库权限')
  const end = /\r?\n\r?\n/.exec(output)
  if (code !== '200' || !end) throw new Error('GitHub CLI 响应不完整')
  const headers = output.slice(0, end.index)
  const next = /^link:[^\r\n]*;\s*rel="next"/im.test(headers)
  try {
    return { data: JSON.parse(output.slice(end.index + end[0].length)) as unknown, next }
  } catch {
    throw new Error('GitHub CLI 响应不完整')
  }
}

export function asPull(slug: string, data: any): Snapshot {
  if (
    !Number.isSafeInteger(data?.number) ||
    data.number < 1 ||
    !['open', 'closed'].includes(data.state) ||
    !Number.isFinite(Date.parse(data.updated_at)) ||
    typeof data.title !== 'string' ||
    (data.body != null && typeof data.body !== 'string') ||
    (data.base?.repo?.full_name != null &&
      (typeof data.base.repo.full_name !== 'string' ||
        data.base.repo.full_name.toLowerCase() !== slug.toLowerCase())) ||
    (data.state === 'open' && data.merged_at != null) ||
    (data.state === 'closed' && data.merged_at !== null && !Number.isFinite(Date.parse(data.merged_at)))
  )
    throw new Error('GitHub 的 PR 数据不完整')
  return {
    slug,
    number: data.number,
    title: data.title,
    body: data.body ?? '',
    ...(data.merged_at &&
      typeof data.merge_commit_sha === 'string' &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.merge_commit_sha) && { mergeSha: data.merge_commit_sha }),
    state: data.merged_at ? 'merged' : data.state,
    url: 'https://github.com/' + slug + '/pull/' + data.number,
    updatedAt: Date.parse(data.updated_at),
    branch: typeof data.head?.ref === 'string' ? data.head.ref : '',
    files: [],
  }
}

// Single verified read shared by the conversation tool and active watches.
// Callers decide whether a stale local snapshot may be shown to the user.
export async function readPull(ctx: Space, slug: string, n: number, fetcher?: Fetcher) {
  if (
    !repoPattern.test(slug) ||
    ['.', '..'].includes(slug.split('/')[1]) ||
    !Number.isSafeInteger(n) ||
    n < 1
  )
    throw Error('仓库或编号无效')
  let data: any
  if (!fetcher && (await ghStatus()) === 'ready') data = (await ghPage(slug, '/' + n)).data
  else {
    const token = secret(ctx, 'github')
    if (!token) throw Error('未连接 GitHub')
    const res = await (fetcher ?? fetch)('https://api.github.com/repos/' + slug + '/pulls/' + n, {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': apiVersion,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw Error('GitHub 返回 HTTP ' + res.status)
    }
    data = await res.json()
    if (secret(ctx, 'github') !== token) throw Error('GitHub 授权已变化')
  }
  const pr = asPull(slug, data)
  if (pr.number !== n) throw Error('PR 编号不一致')
  return { ...pr, head: data.head?.sha, draft: data.draft }
}

/**
 * Nothing is committed until the full multi-page scan has succeeded. The
 * updated endpoint has no "since" parameter, so stop at the first page
 * crossing the cursor. Also scan every open PR (including older drafts).
 */
export async function collectPulls(slug: string, opts: Options): Promise<Snapshot[]> {
  if (!repoPattern.test(slug) || ['.', '..'].includes(slug.split('/')[1]!))
    throw new Error('仓库标识必须为 owner/repo')
  const base = 'https://api.github.com/repos/' + slug + '/pulls'
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': apiVersion,
    'User-Agent': 'MyBrain/1.0',
  }
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token
  let requests = 0
  async function get(path: string) {
    if (++requests > 100) throw new Error('仓库检查超出单次请求限制')
    if (opts.useCli) return ghPage(slug, path)
    let response: Response
    try {
      response = await (opts.fetcher ?? fetch)(base + path, {
        headers,
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      })
    } catch {
      throw new Error('GitHub 连接失败或超时')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('GitHub 返回 HTTP ' + response.status)
    }
    const link = response.headers.get('link') ?? ''
    const data: unknown = await response.json().catch(() => null)
    return { data, next: /;\s*rel="next"/i.test(link) }
  }
  const week = opts.now - WEEK
  const cutoff =
    opts.lastComplete && opts.lastComplete <= opts.now ? Math.max(week, opts.lastComplete - 600_000) : week
  const previous = new Map(opts.previous.map((p) => [p.number, p]))
  const pulls = new Map<number, Snapshot>()
  const open = new Set<number>()
  // The cursor concerns only closed PRs. Rebuild the open set from scratch.
  for (const p of previous.values()) {
    if (p.updatedAt >= week && p.updatedAt < cutoff && p.state !== 'open') pulls.set(p.number, p)
  }
  for (const state of ['all', 'open']) {
    const seen = new Set<number>()
    for (let page = 1; ; ++page) {
      const { data, next } = await get(
        '?state=' + state + '&sort=updated&direction=desc&per_page=100&page=' + page,
      )
      if (!Array.isArray(data) || (data.length === 0 && next)) throw new Error('GitHub 的 PR 分页不完整')
      let pastCursor = false
      for (const item of data) {
        const p = asPull(slug, item)
        if (seen.has(p.number)) throw new Error('PR 列表在分页时发生变化，稍后重试')
        seen.add(p.number)
        if (state === 'open') open.add(p.number)
        if (state === 'all' && p.updatedAt < cutoff) pastCursor = true
        if (state === 'open' || p.updatedAt >= week || opts.explicit.has(p.number)) pulls.set(p.number, p)
      }
      if (!next || pastCursor) break
    }
  }
  // A PR could have been closed between the two queries. Check stale open
  // entries and any links to older PRs individually.
  const missing = new Set([...opts.explicit].filter((n) => !pulls.has(n)))
  for (const p of pulls.values()) {
    if (p.state === 'open' && !open.has(p.number)) missing.add(p.number)
  }
  for (const p of previous.values()) {
    if (p.state === 'open' && !pulls.has(p.number)) missing.add(p.number)
  }
  for (const n of missing) {
    const p = asPull(slug, (await get('/' + n)).data)
    if (n !== p.number) throw new Error('GitHub 返回了错误的 PR 编号')
    pulls.delete(n)
    if (p.updatedAt >= week || p.state === 'open' || opts.explicit.has(n)) pulls.set(n, p)
  }
  if (opts.paths) {
    for (const p of pulls.values()) {
      const old = previous.get(p.number)
      if (old?.updatedAt === p.updatedAt && old.files.length) {
        p.files = old.files
        continue
      }
      for (let page = 1; ; ++page) {
        const { data, next } = await get('/' + p.number + '/files?per_page=100&page=' + page)
        if (!Array.isArray(data) || data.some((f) => typeof f?.filename !== 'string'))
          throw new Error('文件路径检查不完整')
        p.files.push(...data.map((f) => f.filename as string))
        if (p.files.length >= 3000) throw new Error('文件过多，无法确认完整性')
        if (!next) break
      }
    }
  }
  return [...pulls.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}
