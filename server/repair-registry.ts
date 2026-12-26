import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseAllDocuments } from 'yaml'
import { parse as jsonc, type ParseError } from 'jsonc-parser'
import TOML from '@iarna/toml'
import { cargoHome } from './host-toolchain.ts'
import type { RepairPolicy, Space } from './contracts.ts'

// The installer has no network. This process never fetches a URL supplied
// by the installer. Exact public artifact paths and hashes come from HEAD.
export const mirror = 'http://127.0.0.1:32846'
type Artifact = {
  url: string
  integrity: string
  index?: Map<string, string>
  meta?: boolean
  attestation?: boolean
}
const invalid = (): never => {
  throw Error('锁文件包含无法验证的依赖或非公共包源。')
}
const npmName = /^((?:@[a-z0-9_~-][a-z0-9_.~-]*\/)?[a-z0-9_~-][a-z0-9_.~-]*)@([0-9][0-9a-z.+-]*)$/i
function npm(map: Map<string, Artifact>, spec: string, integrity: unknown) {
  const m = npmName.exec(spec)
  if (!m || typeof integrity !== 'string' || !/^sha512-[a-zA-Z0-9+/]{86}==$/.test(integrity))
    return invalid()
  const name = m[1],
    filename = name.split('/').at(-1)
  const path = '/' + name + '/-/' + filename + '-' + m[2] + '.tgz'
  if (map.has(path) && map.get(path)?.integrity !== integrity) return invalid()
  map.set(path, { url: 'https://registry.npmjs.org' + path, integrity })
  // pnpm 12 verifies published package metadata and provenance even with a
  // frozen lock. Allow lookups only for these exact names and versions.
  map.set('/' + name, {
    url: 'https://registry.npmjs.org/' + name.replace('/', '%2f'),
    integrity: '',
    meta: true,
  })
  const attestation = '/-/npm/v1/attestations/' + spec
  map.set(attestation, {
    url: 'https://registry.npmjs.org' + attestation,
    integrity: '',
    attestation: true,
  })
}
function cratePath(name: string) {
  const n = name.toLowerCase()
  return (
    (n.length <= 2
      ? String(n.length)
      : n.length === 3
        ? '3/' + n[0]
        : n.slice(0, 2) + '/' + n.slice(2, 4)) +
    '/' +
    n
  )
}
export function lockedArtifacts(recipe: RepairPolicy['recipe'], raw: string) {
  if (Buffer.byteLength(raw) > 8 << 20) return invalid()
  const map = new Map<string, Artifact>()
  if (recipe === 'cargo') {
    const lock = TOML.parse(raw) as unknown as {
      package?: { name: string; version: string; source?: string; checksum?: string }[]
    }
    for (const { name, version, source, checksum } of lock.package ?? []) {
      if (!source) continue // local workspaces are resolved wholly inside the sandbox
      if (
        source !== 'registry+https://github.com/rust-lang/crates.io-index' ||
        !/^[a-z0-9_-]+$/i.test(name) ||
        !/^[0-9][0-9a-z.+-]*$/i.test(version) ||
        !checksum ||
        !/^[0-9a-f]{64}$/.test(checksum)
      )
        return invalid()
      const index = cratePath(name)
      const key = '/index/' + index
      if (!map.has(key))
        map.set(key, { url: 'https://index.crates.io/' + index, integrity: '', index: new Map() })
      map.get(key)!.index!.set(version, checksum)
      map.set('/crates/' + name + '/' + version + '/download', {
        url: 'https://static.crates.io/crates/' + name + '/' + name + '-' + version + '.crate',
        integrity: checksum,
      })
    }
  } else if (recipe === 'bun') {
    const errors: ParseError[] = []
    const lock = jsonc(raw, errors, { allowTrailingComma: true })
    if (errors.length || !lock || typeof lock.packages !== 'object') return invalid()
    for (const item of Object.values(lock.packages)) {
      if (
        !Array.isArray(item) ||
        typeof item[0] !== 'string' ||
        (item[1] && !/^https:\/\/registry\.npmjs\.org\//.test(item[1]))
      )
        return invalid()
      npm(map, item[0], item.at(-1))
    }
  } else {
    for (const doc of parseAllDocuments(raw, { logLevel: 'silent' })) {
      if (doc.errors.length) return invalid()
      const lock = doc.toJS({ maxAliasCount: 0 })
      if (!lock || !lock.lockfileVersion) return invalid()
      for (const [key, entry] of Object.entries(lock.packages ?? {})) {
        const r = (entry as { resolution?: Record<string, unknown> }).resolution
        if (!r || r.tarball || r.repo || r.directory) return invalid()
        npm(map, key, r.integrity)
      }
    }
  }
  if (map.size > 18000) return invalid()
  return map
}

function verified(file: Artifact, bytes: Buffer) {
  if (file.meta || file.attestation) {
    if (file.attestation && !bytes.length) return bytes
    if (typeof JSON.parse(bytes.toString('utf8')) !== 'object') return invalid()
    return bytes
  }
  if (!file.index) {
    const sha = file.integrity.startsWith('sha512-')
      ? 'sha512-' + createHash('sha512').update(bytes).digest('base64')
      : createHash('sha256').update(bytes).digest('hex')
    if (sha !== file.integrity) return invalid()
    return bytes
  }
  // Cargo also needs the sparse index to resolve features. Serve only
  // records for the locked crate versions with exactly the locked checksums.
  const versions = new Set<string>()
  const lines = bytes
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .filter((line) => {
      const item = JSON.parse(line)
      if (
        typeof item.cksum !== 'string' ||
        file.index!.get(item.vers) !== item.cksum ||
        versions.has(item.vers)
      )
        return false
      versions.add(item.vers)
      return true
    })
  if (versions.size !== file.index.size) return invalid()
  return Buffer.from(lines.join('\n') + '\n')
}
const limit = 96 << 20
async function fetchVerified(file: Artifact, signal: AbortSignal) {
  const res = await fetch(file.url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
  })
  if (file.attestation && res.status === 404) {
    await res.body?.cancel()
    return Buffer.alloc(0)
  }
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel()
    throw Error('无法从公共包源下载已锁定的依赖。')
  }
  const data: Buffer[] = []
  let size = 0
  for await (const bytes of res.body) {
    size += bytes.length
    if (size > limit) return invalid()
    data.push(Buffer.from(bytes))
  }
  return verified(file, Buffer.concat(data))
}
// Cargo stores the original signed-off-by-lock archives as well as its
// NUL-delimited sparse index. Read only the requested version and recheck
// checksums before serving it through the same local package endpoint.
async function cargoCache(file: Artifact) {
  const registry = join(cargoHome(), 'registry')
  const index = file.index
  const root = join(registry, index ? 'index' : 'cache')
  const name = index ? '.cache/' + new URL(file.url).pathname.slice(1) : file.url.split('/').at(-1)!
  for (const dir of await readdir(root).catch(() => [])) {
    if (!/^index\.crates\.io-[\da-f]+$/.test(dir)) continue
    const path = join(root, dir, name)
    try {
      const st = await lstat(path)
      if (!st.isFile() || st.size > limit || (await realpath(path)) !== path) continue
      const bytes = await readFile(path)
      return verified(
        file,
        index
          ? Buffer.from(
              bytes
                .toString()
                .split('\0')
                .filter((r) => r.startsWith('{'))
                .join('\n'),
            )
          : bytes,
      )
    } catch {
      /* missing or outdated host cache, try the worker's cache */
    }
  }
}
export type InstallStats = { host: number; cached: number; downloaded: number; metadata: number }
export function lockedMirror(
  ctx: Space,
  policy: RepairPolicy,
  artifacts: Map<string, Artifact>,
  signal: AbortSignal,
  stats?: InstallStats,
) {
  const cache = join(ctx.dir, 'repair-cache')
  let total = 0
  const pending = new Map<string, Promise<Buffer>>()
  async function load(file: Artifact) {
    const metadata = !!(file.index || file.meta || file.attestation)
    if (policy.recipe === 'cargo') {
      const bytes = await cargoCache(file)
      if (bytes) {
        if (stats && !metadata) stats.host++
        return bytes
      }
    }
    const key = createHash('sha256')
      .update(JSON.stringify([file.url, file.integrity, ...(file.index ?? [])]))
      .digest('hex')
    const path = join(cache, key)
    try {
      const bytes = verified(file, await readFile(path))
      if (stats && !metadata) stats.cached++
      return bytes
    } catch {
      if (!policy.download) throw Error('缺少离线依赖，请在仓库中授权受限下载。')
    }
    const bytes = await fetchVerified(file, signal)
    if (stats) {
      if (metadata) stats.metadata++
      else stats.downloaded++
    }
    total += bytes.length
    if (total > 1024 * 1024 * 1024) throw Error('本次依赖准备超过 1 GiB。')
    await mkdir(cache, { recursive: true, mode: 0o700 })
    const tmp = join(cache, randomUUID())
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
    return bytes
  }
  return async (path: string) => {
    signal.throwIfAborted()
    if (path === '/index/config.json' && policy.recipe === 'cargo')
      return Buffer.from(JSON.stringify({ dl: mirror + '/crates' }))
    const file = artifacts.get(decodeURIComponent(path))
    if (!file) return invalid()
    if (!pending.has(file.url))
      pending.set(
        file.url,
        load(file).finally(() => pending.delete(file.url)),
      )
    return pending.get(file.url)!
  }
}
