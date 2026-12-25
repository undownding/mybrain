import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export type FoundRepo = { path: string; slug: string }

// Only return a validated owner/name. Never retain userinfo, a remote URL,
// query parameters, or Git's arbitrary external transport syntax.
export function githubSlug(url: string): string {
  if (url.length > 4096 || /[\x00-\x20\\?#]/.test(url)) return ''
  const remote =
    /^(?:https:\/\/(?:[^/@]+@)?github\.com(?::443)?\/|ssh:\/\/(?:git@)?(?:github\.com(?::22)?|ssh\.github\.com:443)\/|(?:git@)?github\.com:)([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]+)\/?$/i.exec(
      url,
    )
  if (!remote) return ''
  const name = remote[2].replace(/\.git$/i, '')
  if (!name || name.length > 100 || name === '.' || name === '..') return ''
  return remote[1] + '/' + name
}

// Discovery never runs a checkout's Git executable, hooks, config includes,
// or credential helpers. Reject symlinks, special files and oversized records.
async function metadata(path: string, limit = 4096) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > limit) return ''
    const data = Buffer.alloc(stat.size)
    if ((await file.read(data)).bytesRead !== stat.size || data.includes(0)) return ''
    return data.toString('utf8').trimEnd()
  } finally {
    await file.close()
  }
}

// Read simple local config assignments only. Includes, URL rewriting and
// multi-line or escaped values cannot supply an automatic repository binding.
function configEntry(config: string, section: RegExp, key: string) {
  let active = false
  let continued = false
  for (const line of config.split(/\r?\n/)) {
    const value = line.trim()
    const skip = continued
    continued = line.endsWith('\\')
    if (skip || continued) continue
    if (value.startsWith('[')) active = section.test(value)
    if (!active) continue
    const equals = value.indexOf('=')
    if (equals < 0 || value.slice(0, equals).trimEnd().toLowerCase() !== key) continue
    const raw = value.slice(equals + 1).trimStart()
    if (raw.startsWith('"')) return /^"([^"\\]*)"\s*(?:[;#].*)?$/.exec(raw)?.[1]
    const end = raw.search(/[;#]/)
    if (end >= 0 && !/\s/.test(raw[end - 1])) return
    const bare = end < 0 ? raw : raw.slice(0, end).trimEnd()
    if (!/["\\]/.test(bare)) return bare
    return
  }
}

const configFor = (dir: string) => metadata(join(dir, 'config'), 128 * 1024).catch(() => '')
const core = /^\[core\]\s*(?:[;#].*)?$/i
const origin = /^\[remote(?:\s+"origin"|\.origin)\]\s*(?:[;#].*)?$/i

async function validate(dir: string) {
  const head = await metadata(join(dir, 'HEAD'))
  return (
    /^(?:ref: refs\/[^\s]+|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head) &&
    (await lstat(join(dir, 'objects'))).isDirectory() &&
    (await lstat(join(dir, 'refs'))).isDirectory()
  )
}

async function gitdir(root: string) {
  const marker = await metadata(join(root, '.git'))
  if (!/^gitdir: [^\r\n]+$/.test(marker)) return
  return realpath(resolve(root, marker.slice(8)))
}

// A linked checkout has two directions of registration: its .git marker
// points at the admin directory, whose gitdir points back to that marker.
async function fromMarker(root: string, entry: Stats): Promise<FoundRepo | undefined> {
  const marker = join(root, '.git')
  if (!entry.isDirectory() && !entry.isFile()) return
  let common = entry.isDirectory() ? marker : await gitdir(root)
  if (!common) return
  const linked = entry.isFile() && basename(dirname(common)) === 'worktrees'
  if (linked) {
    const admin = common
    const backlink = await metadata(join(admin, 'gitdir'))
    if (!backlink || (await realpath(resolve(admin, backlink))) !== marker) return
    common = await realpath(resolve(admin, await metadata(join(admin, 'commondir'))))
    if (common !== dirname(dirname(admin))) return
  }
  if (!(await validate(common))) return
  const config = await configFor(common)
  if (/^(?:true|yes|on|1)$/i.test(configEntry(config, core, 'bare') ?? '')) return
  if (linked && basename(common) === '.git') {
    root = dirname(common)
  } else if (entry.isFile()) {
    // Submodules have their own repository and point back via core.worktree.
    // Never treat an unchecked gitdir pointer as another project's checkout.
    const worktree = configEntry(config, core, 'worktree')
    if (!worktree || (await realpath(resolve(common, worktree))) !== root) return
  }
  if (root === sep || root.length > 900 || root !== root.trim() || /[\x00-\x1f]/.test(root)) return
  return { path: root, slug: githubSlug(configEntry(config, origin, 'url') ?? '') }
}

export async function discoverGit(cwd: string): Promise<FoundRepo | undefined> {
  if (!isAbsolute(cwd) || cwd.length > 4096 || /[\x00-\x1f]/.test(cwd)) return
  try {
    let dir = await realpath(cwd)
    if (dir.split(sep).includes('.git') || !(await lstat(dir)).isDirectory()) return
    for (let depth = 0; depth < 64 && dir !== sep; depth++, dir = dirname(dir)) {
      // A broken nested checkout is still a boundary. Do not attribute the
      // session to a parent merely because its nearest marker is invalid.
      const marker = await lstat(join(dir, '.git')).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (marker) return await fromMarker(dir, marker)
    }
  } catch {
    // The checkout may have been moved or removed since the last session.
  }
}
