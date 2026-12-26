import { spawn, execFile } from 'node:child_process'
import { hostTools, bunHome } from './host-toolchain.ts'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { RepairPolicy, Space, TestReceipt } from './contracts.ts'
import { lockfiles } from './repair-policy.ts'
import { lockedArtifacts, lockedMirror, mirror } from './repair-registry.ts'
import { exportRepairTree } from './repair-git.ts'
import { hasCredential } from './chat-safety.ts'

const maxOutput = 4 * 1024 * 1024
const timeout = 10 * 60_000
type Tools = { args: string[]; env: Record<string, string>; target?: string }
type Pipe = { directory: string; file: (path: string) => Promise<Buffer> }
async function toolchain(recipe: RepairPolicy['recipe']): Promise<Tools> {
  const env: Record<string, string> = {
    HOME: '/tmp/home',
    LANG: 'C.UTF-8',
    TMPDIR: '/tmp',
    CI: '1',
    NO_COLOR: '1',
    PATH: '/tools:/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    npm_config_registry: mirror + '/',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_fetch_retries: '0',
    PNPM_HOME: '/tmp/pnpm',
    BUN_INSTALL_CACHE_DIR: '/tmp/bun',
  }
  const args = ['--ro-bind', await realpath(process.execPath), '/tools/node']
  let target: string | undefined
  const host = await hostTools()
  if (recipe !== 'cargo') {
    const bin = host[recipe]
    if (!bin) throw Error('未找到宿主 ' + recipe + '，请核对 Worker 工具链。')
    args.push('--ro-bind', bin, '/tools/' + recipe)
  } else {
    const rust = host.rust
    if (!rust) throw Error('未找到宿主 Cargo 与 Rust 编译器，请核对 Worker 工具链。')
    // Resolve the host target without passing through the repository's
    // rustup overrides. Cargo otherwise fetches unused platforms as well.
    const { stdout } = await promisify(execFile)(rust.compiler, ['-vV'], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin' },
      timeout: 5000,
    })
    target = /^host: ([\w.-]+)$/m.exec(stdout)?.[1]
    if (!target) throw Error('无法确认宿主 Rust 编译目标。')
    if (rust.root) args.push('--ro-bind', rust.root, '/rust')
    else args.push('--ro-bind', rust.cargo, '/tools/cargo', '--ro-bind', rust.compiler, '/tools/rustc')
    args.push('--ro-bind-try', '/usr/libexec/gcc', '/usr/libexec/gcc')
    env.PATH = '/rust/bin:' + env.PATH
    env.CARGO_HOME = '/cargo'
    env.CARGO_BUILD_JOBS = '2'
    env.CARGO_NET_RETRY = '0'
    env.CARGO_TERM_COLOR = 'never'
  }
  return { env, args, target }
}
function logText(text: string) {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '')
  return clean
    .split('\n')
    .map((line) =>
      hasCredential(line) || /(?:https?:\/\/[^/\s]+@|BEGIN .* KEY|\/home\/)/i.test(line)
        ? '（敏感内容已隐藏）'
        : line,
    )
    .join('\n')
}
// Give only the installer a disposable, copy-on-write view of a package
// cache. Test scripts and the agent never see global stores or home dirs.
async function installerTools(tools: Tools, recipe: RepairPolicy['recipe']) {
  if (recipe === 'cargo') return tools
  const paths =
    recipe === 'bun'
      ? [process.env.BUN_INSTALL_CACHE_DIR, join(bunHome(), 'install', 'cache')]
      : [
          process.env.PNPM_STORE_DIR,
          join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'pnpm', 'store'),
        ]
  for (const dir of paths) {
    if (!dir || !isAbsolute(dir)) continue
    const path = recipe === 'bun' ? dir : join(dir, 'v11')
    if (
      path === '/' ||
      path === homedir() ||
      !(await lstat(path).catch(() => null))?.isDirectory() ||
      (await realpath(path)) !== path
    )
      continue
    const dest = recipe === 'bun' ? '/tmp/bun' : '/tmp/pnpm-store/v11'
    const args = [...tools.args, '--overlay-src', path, '--tmp-overlay', dest]
    const metadata = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pnpm')
    if (recipe === 'pnpm' && (await lstat(metadata).catch(() => null))?.isDirectory())
      args.push('--overlay-src', metadata, '--tmp-overlay', '/tmp/home/.cache/pnpm')
    return { ...tools, args }
  }
  return tools
}

async function sandbox(
  tools: Tools,
  root: string,
  cargo: string,
  cmd: string[],
  signal: AbortSignal,
  pipe?: Pipe,
) {
  signal.throwIfAborted()
  const args = [
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr/bin',
    '/usr/bin',
    '--ro-bind',
    '/usr/lib',
    '/usr/lib',
    '--ro-bind-try',
    '/usr/lib64',
    '/usr/lib64',
    '--ro-bind-try',
    '/usr/include',
    '/usr/include',
    '--ro-bind-try',
    '/etc/alternatives',
    '/etc/alternatives',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--size',
    '536870912',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/tmp/home',
    ...tools.args,
    '--bind',
    root,
    '/repo',
    '--bind',
    cargo,
    '/cargo',
    '--chdir',
    '/repo',
  ]
  if (pipe)
    args.push(
      '--ro-bind',
      join(import.meta.dirname, 'repair-mirror.ts'),
      '/mirror.ts',
      '--ro-bind',
      pipe.directory,
      '/transfers',
    )
  args.push(
    '--remount-ro',
    '/',
    '--',
    '/usr/bin/prlimit',
    '--core=0',
    '--nproc=512',
    '--cpu=600',
    '--nofile=2048',
    '--fsize=536870912',
    '--',
    ...(pipe ? ['/tools/node', '/mirror.ts'] : []),
    ...cmd,
  )
  const child = spawn('/usr/bin/bwrap', args, { cwd: '/', env: tools.env, stdio: 'pipe' })
  let output = '',
    size = 0,
    killed = '',
    error = ''
  const pending = new Set<Promise<void>>()
  function stop(reason: string) {
    killed = reason
    child.kill('SIGKILL')
  }
  const abort = () => stop('测试已取消')
  const timer = setTimeout(() => stop('命令超时'), timeout)
  signal.addEventListener('abort', abort, { once: true })
  const collect = (b: Buffer) => {
    size += b.length
    if (size > maxOutput) return stop('命令输出过长')
    output += b.toString()
  }
  child.stderr.on('data', collect)
  child.stdin.on('error', () => {})
  if (pipe) {
    const reader = createInterface({ input: child.stdout })
    const seen = new Set<number>()
    reader.on('line', (line) => {
      try {
        const [id, path] = JSON.parse(line)
        if (
          !Number.isSafeInteger(id) ||
          id < 1 ||
          id > 6500 ||
          seen.has(id) ||
          typeof path !== 'string' ||
          path.length > 900 ||
          pending.size >= 128
        )
          return stop('依赖请求异常')
        seen.add(id)
        const task = pipe
          .file(path)
          .then((bytes) => writeFile(join(pipe.directory, String(id)), bytes, { flag: 'wx', mode: 0o600 }))
          .then(
            () => {
              child.stdin.write(id + ' ok\n')
            },
            () => {
              error = '有依赖不在锁文件内、未缓存或无法验证。'
              child.stdin.write(id + ' denied\n')
            },
          )
          .finally(() => pending.delete(task))
        pending.add(task)
      } catch {
        stop('依赖安装通道异常')
      }
    })
  } else {
    child.stdin.end()
    child.stdout.on('data', collect)
  }
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve)
      child.once('error', () => reject(Error('无法启动 Linux 测试沙箱。')))
    })
    await Promise.allSettled(pending)
    signal.throwIfAborted()
    if (killed || error || code === null || /^(?:bwrap|prlimit):/m.test(output))
      throw Error(killed || error || '测试沙箱不可用或命令异常终止。')
    return { code, output: logText(output) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

// Remove local configs and secrets before running any package manager. Git
// checkouts are freshly exported, never linked back to users' files.
async function sanitize(dir: string, top = true) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const path = join(dir, e.name)
    if (e.isSymbolicLink()) throw Error('测试快照含有符号链接，已停止。')
    if (
      e.name.startsWith('.') ||
      ['node_modules', 'bunfig.toml', 'pnpmfile.cjs', 'credentials'].includes(e.name) ||
      /(?:\.(?:pem|key|p12|pfx|db|sqlite|mbkp)|^secrets?\.json)$/i.test(e.name)
    )
      await rm(path, { recursive: true, force: true })
    else if (e.isDirectory()) await sanitize(path, false)
    else if (!e.isFile() || (!top && e.name === 'pnpm-workspace.yaml'))
      throw Error('测试快照包含不支持的文件。')
  }
}
function failureOutput(error: unknown) {
  return error instanceof Error ? logText(error.message).slice(0, 600) : '命令未能正常结束。'
}
type Report = (receipt: TestReceipt) => void
export type VerificationEnv = {
  check: (
    tree: string,
    phase: TestReceipt['phase'],
    command: string,
  ) => Promise<{ code: number; output: string }>
  dispose: () => Promise<void>
}
export async function prepareVerification(
  ctx: Space,
  root: string,
  base: string,
  policy: RepairPolicy,
  signal: AbortSignal,
  report: Report,
): Promise<VerificationEnv> {
  const dir = await mkdtemp(join(ctx.dir, 'repair-check-'))
  const install = join(dir, 'install')
  const transfers = join(dir, 'transfers')
  const home = join(dir, 'cargo')
  const dispose = () => rm(dir, { force: true, recursive: true })
  const started = Date.now()
  let reported = false
  const cmd =
    policy.recipe === 'cargo'
      ? ['cargo', 'fetch', '--locked']
      : policy.recipe === 'bun'
        ? [
            'bun',
            'install',
            '--frozen-lockfile',
            '--ignore-scripts',
            '--backend',
            'copyfile',
            '--registry',
            mirror,
          ]
        : [
            'pnpm',
            'install',
            '--store-dir',
            '/tmp/pnpm-store',
            '--ignore-scripts',
            '--ignore-pnpmfile',
            '--frozen-lockfile',
            '--reporter=append-only',
          ]
  try {
    const tools = await toolchain(policy.recipe)
    if (tools.target) cmd.push('--target', tools.target)
    await mkdir(transfers)
    await mkdir(home)
    await exportRepairTree(ctx, root, base, install)
    await sanitize(install)
    const path = join(install, lockfiles[policy.recipe])
    const raw = await readFile(path, 'utf8')
    const artifacts = lockedArtifacts(policy.recipe, raw)
    if (policy.recipe === 'cargo') {
      await writeFile(
        join(home, 'config.toml'),
        `[source.crates-io]\nreplace-with="locked"\n[source.locked]\nregistry="sparse+${mirror}/index/"\n`,
      )
    } else {
      const manifest = JSON.parse(await readFile(join(install, 'package.json'), 'utf8'))
      for (const command of policy.commands) {
        if (command !== 'bun test' && typeof manifest.scripts?.[command.split(' ').at(-1)!] !== 'string')
          throw Error('当前测试入口已变化，请核对仓库授权。')
      }
      // No untrusted package manager selection, custom hooks or endpoints.
      if (policy.recipe === 'pnpm')
        await writeFile(
          join(install, 'pnpm-workspace.yaml'),
          `packages: ['.']\nregistry: ${mirror}/\nignoreScripts: true\nignorePnpmfile: true\nfetchRetries: 0\npackageImportMethod: copy\npmOnFail: ignore\n`,
        )
    }
    const stats = { host: 0, cached: 0, downloaded: 0, metadata: 0 }
    const installer = await installerTools(tools, policy.recipe)
    const offline =
      installer !== tools ? [...(policy.recipe === 'bun' ? cmd.slice(0, -2) : cmd), '--offline'] : null
    const offlineTools = {
      ...installer,
      env: { ...installer.env, npm_config_registry: 'https://registry.npmjs.org/' },
    }
    const workspace = join(install, 'pnpm-workspace.yaml')
    const config = policy.recipe === 'pnpm' ? await readFile(workspace, 'utf8') : ''
    if (config && offline) await writeFile(workspace, config.replace(mirror, 'https://registry.npmjs.org'))
    let result = offline ? await sandbox(offlineTools, install, home, offline, signal) : null
    const warm = result?.code === 0
    if (!warm) {
      if (config) await writeFile(workspace, config)
      if (offline) await rm(join(install, 'node_modules'), { force: true, recursive: true })
      if (policy.recipe === 'bun' && installer !== tools) {
        // Bun namespaces extracted packages by registry. Alias already installed
        // public versions in the disposable overlay while fetching only misses.
        const names = Array.from(artifacts.keys())
          .filter((k) => k.startsWith('/-/npm/v1/attestations/'))
          .map((k) => k.slice('/-/npm/v1/attestations/'.length))
        await writeFile(join(transfers, 'cached.json'), JSON.stringify(names))
      }
      result = await sandbox(installer, install, home, cmd, signal, {
        directory: transfers,
        file: lockedMirror(ctx, policy, artifacts, signal, stats),
      })
    }
    if (!result) throw Error('无法准备依赖。')
    const origin =
      '宿主 ' +
      policy.recipe +
      ' · ' +
      (warm
        ? '缓存命中 · 离线准备完成 · 新下载 0 个归档'
        : (installer !== tools ? '优先使用宿主缓存 · ' : '宿主归档 ' + stats.host + ' · ') +
          '本地归档 ' +
          stats.cached +
          ' · 新下载 ' +
          stats.downloaded +
          ' 个归档 · 查询元数据 ' +
          stats.metadata +
          ' 次')
    report({
      phase: 'prepare',
      command: (warm ? offline! : cmd).join(' '),
      tree: base,
      elapsed: Date.now() - started,
      code: result.code,
      output: origin + '\n' + result.output.slice(-1200),
    })
    reported = true
    if (result.code !== 0 || raw !== (await readFile(path, 'utf8')))
      throw Error('依赖准备没有完成，请核对锁文件、测试工具链与受限下载设置。')
    await rm(transfers, { recursive: true })
    return {
      dispose,
      check: async (tree, phase, command) => {
        if (!policy.commands.includes(command)) throw Error('测试命令未经授权。')
        const stage = await mkdtemp(join(dir, 'test-'))
        const cwd = join(stage, 'repo'),
          cargo = join(stage, 'cargo')
        const start = Date.now()
        try {
          await exportRepairTree(ctx, root, tree, cwd)
          await sanitize(cwd)
          await cp(home, cargo, { recursive: true, verbatimSymlinks: true })
          const modules = join(install, 'node_modules')
          if (policy.recipe !== 'cargo' && existsSync(modules))
            await cp(modules, join(cwd, 'node_modules'), { recursive: true, verbatimSymlinks: true })
          const result = await sandbox(tools, cwd, cargo, command.split(' '), signal)
          report({
            phase,
            command,
            tree,
            elapsed: Date.now() - start,
            code: result.code,
            output: result.output.slice(-2400),
          })
          return result
        } catch (error) {
          report({
            phase,
            command,
            tree,
            elapsed: Date.now() - start,
            code: null,
            output: failureOutput(error),
          })
          throw error
        } finally {
          await rm(stage, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    if (!reported)
      report({
        phase: 'prepare',
        command: cmd.join(' '),
        tree: base,
        elapsed: Date.now() - started,
        code: null,
        output: failureOutput(error),
      })
    await dispose()
    throw error
  }
}
