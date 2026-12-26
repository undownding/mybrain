// Standalone entry point for the transient systemd unit. Keep it independent
// of the application, its database and the candidate's dependencies.
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv, promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const home = homedir()
const state = join(home, '.local/state/mybrain')
const releases = join(state, 'releases')
const link = join(home, '.local/opt/mybrain')
const config = join(home, '.config/mybrain')
const unit = 'mybrain-pm2.service'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const setup = '自身部署未就绪，请按 docs/self-deploy.md 核对源码、独立发布目录、数据目录和 systemd/PM2。'

function reject(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 })
}

export type Target = { revision: string; previous: string; fingerprint: string; branch?: string }
export type Host = {
  inspect: () => Promise<Target>
  schedule: (id: string) => Promise<void>
  build: (id: string, revision: string) => void
  switchTo: (id: string) => void
  restart: () => void
  healthy: (id: string) => Promise<boolean>
}

async function recheck(host: Host, approved: Target) {
  const actual = await host.inspect()
  if (
    actual.revision !== approved.revision ||
    (approved.branch !== undefined && actual.branch !== approved.branch) ||
    actual.previous !== approved.previous ||
    actual.fingerprint !== approved.fingerprint
  )
    reject('提交、当前版本或部署配置已变化，请重新提议并确认。')
}

export function deploymentQueue(file: string, host: Host) {
  const db = new DatabaseSync(file, { timeout: 3000 })
  db.exec(`
    CREATE TABLE IF NOT EXISTS deployments(
      id TEXT PRIMARY KEY, revision TEXT NOT NULL, previous TEXT NOT NULL, fingerprint TEXT NOT NULL,
      phase TEXT NOT NULL, active INTEGER, updated INTEGER NOT NULL, UNIQUE(active)
    );
    CREATE TABLE IF NOT EXISTS progress(id TEXT, phase TEXT, at INTEGER);
  `)
  // Only fixed phase descriptions reach disk. Never persist child output, argv or errors.
  function phase(id: string, label: string, finished = false) {
    db.prepare('UPDATE deployments SET phase=?,active=?,updated=? WHERE id=?').run(
      label,
      finished ? null : 1,
      Date.now(),
      id,
    )
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS record_phase AFTER UPDATE OF phase ON deployments
    BEGIN INSERT INTO progress VALUES(NEW.id,NEW.phase,NEW.updated); END;`)
  function status(id?: string) {
    const fields = 'SELECT id,revision,previous,phase,updated,active FROM deployments'
    const job =
      id === undefined
        ? db.prepare(fields + ' ORDER BY rowid DESC LIMIT 1').get()
        : db.prepare(fields + ' WHERE id=?').get(id)
    if (!job) return { message: '没有找到部署任务。' }
    const { active, ...details } = job
    return {
      ...details,
      finished: active === null,
      progress: db.prepare('SELECT phase,at FROM progress WHERE id=? ORDER BY rowid').all(job.id),
    }
  }
  async function submit(target: Target) {
    await recheck(host, target)
    const id = randomUUID()
    const inserted = db
      .prepare(
        `INSERT INTO deployments VALUES(?,?,?,?,'等待独立任务启动',1,?)
      ON CONFLICT(active) DO NOTHING`,
      )
      .run(id, target.revision, target.previous, target.fingerprint, Date.now())
    if (!inserted.changes) reject('已有部署任务，请查询 get_self_deployment。')
    try {
      await host.schedule(id)
    } catch {
      // A timed-out systemd request may still arrive. Revoke only an unclaimed job.
      const cancelled = db
        .prepare(
          `UPDATE deployments SET phase='独立任务启动失败',active=NULL,updated=?
        WHERE id=? AND phase='等待独立任务启动'`,
        )
        .run(Date.now(), id)
      if (cancelled.changes) reject('无法启动独立 systemd 任务，未切换。请检查用户服务权限。')
    }
    return { id, revision: target.revision, message: '已排队，重连后用 get_self_deployment 查询最终结果。' }
  }
  async function run(id: string) {
    if (!uuid.test(id)) return
    const target = db
      .prepare(
        `UPDATE deployments SET phase='复核版本和服务',updated=?
      WHERE id=? AND active=1 AND phase='等待独立任务启动' RETURNING revision,previous,fingerprint`,
      )
      .get(Date.now(), id) as Target | undefined
    if (!target) return
    let switched = false
    let failure = '复核失败，未切换'
    try {
      await recheck(host, target)
      phase(id, '构建中')
      failure = '构建失败，保留旧服务'
      host.build(id, target.revision)
      failure = '切换前复核失败，保留旧服务'
      await recheck(host, target)
      phase(id, '切换发布目录')
      failure = '切换失败，保留旧服务'
      host.switchTo(id)
      switched = true
      phase(id, '重启 Web 和 Worker')
      host.restart()
      phase(id, '检查新版本')
      if (!(await host.healthy(id))) throw Error()
    } catch {
      if (!switched) return phase(id, failure, true)
      try {
        // A full disk or locked progress database must not prevent rollback.
        try {
          phase(id, '重启或健康检查失败，正在恢复旧版本')
        } catch {}
        host.switchTo(target.previous)
        host.restart()
        if (!(await host.healthy(target.previous))) throw Error()
      } catch {
        return phase(id, '回退未通过验证，需人工恢复', true)
      }
      return phase(id, '部署失败，已恢复并验证旧版本', true)
    }
    phase(id, '部署成功，健康检查通过', true)
  }
  return { submit, run, status, close: () => db.close() }
}

export function localQueue() {
  if (!existsSync(releases)) reject(setup)
  return deploymentQueue(join(state, 'deployments.sqlite'), localHost)
}

const execute = promisify(execFile)
const userEnv = {
  HOME: home,
  PATH: process.env.PATH,
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_ALLOW_PROTOCOL: '',
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
}
function command(bin: string, args: string[], cwd = home) {
  return execute(bin, args, { cwd, env: userEnv, timeout: 5000, maxBuffer: 4 << 20 }).then(({ stdout }) =>
    stdout.trim(),
  )
}
function release(name: string) {
  if (name !== 'initial' && !uuid.test(name)) reject(setup)
  return join(releases, name)
}
function checkFiles(root: string) {
  for (const path of [
    'dist/index.html',
    'ecosystem.yaml',
    'server/main.ts',
    'server/worker.ts',
    'server/self-deploy.ts',
    'deploy/mybrain-pm2.service',
  ]) {
    const file = join(root, path)
    if (realpathSync(file) !== file || !statSync(file).isFile() || !statSync(file).size) reject(setup)
  }
}
export async function cleanRevision(repo: string) {
  const git = (...args: string[]) =>
    command('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], repo)
  if ((await git('rev-parse', '--show-toplevel')) !== repo) reject(setup)
  const revision = await git('rev-parse', '--verify', 'HEAD^{commit}')
  if (
    !sha.test(revision) ||
    (await git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'))
  )
    reject('自身仓库有未提交或未跟踪的改动，请用 git status 核对，明确范围后用 commit_changes 提议提交。')
  return revision
}
async function online(root: string) {
  try {
    const manager = join(state, 'pm2')
    if (!statSync(join(manager, 'rpc.sock')).isSocket()) return false
    await command('systemctl', ['--user', 'is-active', '--quiet', unit])
    const { stdout } = await execute('pm2', ['jlist'], {
      env: { ...userEnv, PM2_HOME: manager },
      timeout: 4000,
      maxBuffer: 4 << 20,
    })
    const apps = JSON.parse(stdout)
    for (const name of ['mybrain-web', 'mybrain-worker']) {
      const matching = apps.filter((app: { name: string }) => app.name === name)
      if (
        matching.length !== 1 ||
        matching[0].pm2_env.status !== 'online' ||
        realpathSync('/proc/' + matching[0].pid + '/cwd') !== root
      )
        return false
    }
    const status = await command('curl', [
      '--disable',
      '--noproxy',
      '*',
      '-fsS',
      '--max-time',
      '2',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      'http://127.0.0.1:4317/',
    ])
    return status === '200'
  } catch {
    return false
  }
}

export function replaceLink(path: string, destination: string) {
  const temp = path + '.' + randomUUID()
  symlinkSync(destination, temp)
  renameSync(temp, path)
}

export function selfRepository() {
  return realpathSync(join(config, 'self-repo'))
}

// A failed or rolled-back job may be newer than the release serving this
// request. Never infer the live revision from the latest queue entry.
export function webRelease() {
  try {
    const root = process.cwd()
    const id = root.slice(releases.length + 1)
    if (uuid.test(id) && root === release(id) && realpathSync(link) === root) return id
  } catch {}
}

export const localHost: Host = {
  async inspect() {
    try {
      const repo = selfRepository()
      const root = realpathSync(link)
      const previous = root.slice(releases.length + 1)
      if (
        !lstatSync(join(config, 'self-repo')).isSymbolicLink() ||
        repo.startsWith(releases + '/') ||
        !lstatSync(link).isSymbolicLink() ||
        root !== release(previous) ||
        process.cwd() !== root ||
        repo === root ||
        JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).name !== 'mybrain'
      )
        reject(setup)
      checkFiles(root)
      const settings = readFileSync(join(config, 'service.env'), 'utf8')
      const cfg = parseEnv(settings)
      if (
        !cfg.PATH ||
        !cfg.MYBRAIN_HOME?.startsWith('/') ||
        realpathSync(cfg.MYBRAIN_HOME) !== cfg.MYBRAIN_HOME ||
        cfg.MYBRAIN_HOME.startsWith(releases + '/') ||
        cfg.PM2_HOME ||
        (!import.meta.main && process.env.MYBRAIN_HOME !== cfg.MYBRAIN_HOME)
      )
        reject(setup)
      const installed = join(home, '.config/systemd/user', unit)
      if (
        !readFileSync(installed).equals(readFileSync(join(root, 'deploy', unit))) ||
        (await command('systemctl', ['--user', 'show', unit, '-p', 'FragmentPath', '--value'])) !==
          installed ||
        (await command('systemctl', ['--user', 'show', unit, '-p', 'DropInPaths', '--value'])) ||
        (await command('systemctl', ['--user', 'show', unit, '-p', 'NeedDaemonReload', '--value'])) !== 'no'
      )
        reject(setup)
      await command('which', ['pnpm', 'tar', 'systemd-run', 'node'])
      if (!(await online(root))) reject('当前 Web 或 Worker 未通过健康检查，请先恢复现有服务。')
      const revision = await cleanRevision(repo)
      const branch = await command('git', ['branch', '--show-current'], repo)
      const domain = join(root, 'deploy/mybrain.env')
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([repo, settings, branch]))
        .update(existsSync(domain) ? readFileSync(domain) : '')
        .digest('hex')
      return { previous, revision, fingerprint, branch }
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) throw error
      reject(setup)
    }
  },
  async schedule(id) {
    await command('systemd-run', [
      '--user',
      '--collect',
      '--unit=mybrain-deploy-' + id,
      '--on-active=3s',
      '--timer-property=AccuracySec=1s',
      '--working-directory=' + process.cwd(),
      '--property=UMask=0077',
      '--property=StandardOutput=null',
      '--property=StandardError=null',
      '--setenv=PATH=' + process.env.PATH,
      process.execPath,
      join(process.cwd(), 'server/self-deploy.ts'),
      id,
    ])
  },
  build(id, revision) {
    const cwd = release(id)
    mkdirSync(cwd, { mode: 0o700 })
    const env = { HOME: home, PATH: process.env.PATH }
    const archive = execFileSync('git', ['archive', '--format=tar', revision], {
      cwd: selfRepository(),
      env: userEnv,
      timeout: 60000,
      maxBuffer: 256 << 20,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    execFileSync('tar', ['-xf', '-'], {
      cwd,
      env,
      input: archive,
      timeout: 60000,
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    for (const args of [['install', '--frozen-lockfile'], ['build']])
      execFileSync('pnpm', args, { cwd, env, timeout: 900000, stdio: 'ignore' })
    checkFiles(cwd)
    if (!readFileSync(join(cwd, 'deploy', unit)).equals(readFileSync(join(link, 'deploy', unit))))
      reject(setup)
    const domain = 'deploy/mybrain.env'
    if (existsSync(join(link, domain)))
      copyFileSync(join(link, domain), join(cwd, domain), constants.COPYFILE_EXCL)
    else if (existsSync(join(cwd, domain))) reject(setup)
  },
  switchTo(id) {
    replaceLink(link, release(id))
  },
  restart() {
    execFileSync('systemctl', ['--user', 'restart', unit], {
      env: userEnv,
      timeout: 120000,
      stdio: 'ignore',
    })
  },
  async healthy(id) {
    let consecutive = 0
    for (let i = 0; i < 30; i++) {
      await sleep(1000)
      consecutive = (await online(release(id))) ? consecutive + 1 : 0
      if (consecutive >= 3) return true
    }
    return false
  },
}

if (import.meta.main && uuid.test(process.argv[2] ?? '')) {
  const queue = localQueue()
  try {
    await queue.run(process.argv[2])
  } finally {
    queue.close()
  }
}
