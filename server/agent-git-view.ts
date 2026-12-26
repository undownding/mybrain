import { execFile } from 'node:child_process'
import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

type Revision = { ref: string; sha: string }
const execute = promisify(execFile)
const isolated = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_OPTIONAL_LOCKS: '0',
}
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const privateNames = new Set(['.git', '.codex', '.agents', '.aws', '.ssh', '.mybrain'])
function hidden(path: string) {
  return path
    .toLowerCase()
    .split('/')
    .some((part) => part.startsWith('.env') || privateNames.has(part))
}

async function git(cwd: string, args: string[], env = {}, input?: string) {
  const result = execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', ...isolated, ...env },
    timeout: 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024 * 1024,
    // Preserve arbitrary path bytes between ls-tree -z and update-index -z.
    encoding: 'latin1',
  })
  // A failing child may close its stdin early. Its exit status is authoritative.
  result.child.stdin?.on('error', () => {}).end(input, 'latin1')
  return (await result).stdout
}

// The real worktree .git points outside the sandbox. Build an independent,
// read-only view of exactly the approved tips, never the common object store,
// checkout configuration, refs, alternates, reflogs or parent commits.
export async function gitView(
  tree: string,
  dir: string,
  base: Revision,
  compare?: Revision,
): Promise<Record<string, string>> {
  try {
    if ((await realpath(dir)) !== dir || (await readdir(dir)).length) throw Error()
    const commits = new Set(compare ? [base.sha, compare.sha] : [base.sha])
    const objects = new Set<string>()
    const excluded = new Set<string>()
    const skipped: string[] = []
    for (const sha of commits) {
      if (!oid.test(sha) || sha.length !== base.sha.length) throw Error()
      const [commit, root] = (await git(tree, ['rev-parse', sha + '^{commit}', sha + '^{tree}'])).split(
        '\n',
      )
      if (commit !== sha || !oid.test(root)) throw Error()
      objects.add(sha)
      objects.add(root)
      const entries = await git(tree, ['ls-tree', '-r', '-t', '-z', '--full-tree', sha])
      for (const entry of entries.split('\0')) {
        if (!entry) continue
        const tab = entry.indexOf('\t')
        const [, type, id] = entry.slice(0, tab).split(' ')
        if (tab < 0 || !oid.test(id)) throw Error()
        if (type === 'commit') continue // submodule gitlink
        const path = entry.slice(tab + 1)
        if (type === 'blob' && hidden(path)) {
          excluded.add(id)
          if (sha === base.sha) skipped.push(path)
        } else objects.add(id)
      }
    }
    // A blob may be reachable by more than one path, even across both tips.
    for (const id of excluded) objects.delete(id)
    const env = { ...isolated, GIT_DIR: dir, GIT_WORK_TREE: tree }
    const format = base.sha.length === 64 ? 'sha256' : 'sha1'
    await git(dir, ['init', '--quiet', '--bare', '--template=', '--object-format=' + format, dir])
    // Unlike status, git diff can refresh the index even with optional locks off.
    await git(dir, ['config', '--local', 'diff.autoRefreshIndex', 'false'])
    if (excluded.size) {
      // Avoid loading missing blobs for rename detection or text patches
      // when a protected file differs between commits.
      await git(dir, ['config', '--local', 'diff.renames', 'false'])
      await mkdir(join(dir, 'info'), { recursive: true })
      const attrs = ['.env*', ...privateNames].map((name) => name + ' -diff\n**/' + name + '/** -diff\n')
      await writeFile(join(dir, 'info', 'attributes'), attrs.join(''))
    }
    await git(
      tree,
      [
        'pack-objects',
        '--no-reuse-delta',
        '--window=0',
        '--threads=1',
        '--no-write-bitmap-index',
        join(dir, 'objects', 'pack', 'pack'),
      ],
      {},
      [...objects].join('\n') + '\n',
    )
    await writeFile(join(dir, 'HEAD'), base.sha + '\n')
    await writeFile(join(dir, 'shallow'), [...commits].join('\n') + '\n')
    if (compare) await writeFile(join(dir, 'refs', 'heads', 'mybrain-compare'), compare.sha + '\n')
    await git(tree, ['read-tree', 'HEAD'], env)
    if (skipped.length)
      await git(tree, ['update-index', '--skip-worktree', '-z', '--stdin'], env, skipped.join('\0') + '\0')
    return env
  } catch {
    throw Error('无法准备沙箱只读 Git 快照，请核对本地提交、对象完整性和可用磁盘空间。')
  }
}
