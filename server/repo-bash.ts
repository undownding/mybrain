import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { invalid } from './ext-policy.ts'
import { readRepoText, visibleFiles } from './repo-target.ts'

// Never bind the checkout itself. Even a read-only mount could expose Git
// credentials, local configuration or the entire MyBrain data directory.
async function snapshot(root: string, dir: string) {
  const files = new Set(await visibleFiles(root))
  const tooLarge = '仓库过大，无法创建 Bash 快照。请用 list_files 和 read_file 缩小查询范围。'
  if (files.size > 5000) invalid(tooLarge)
  let size = 0
  let omitted = 0
  for (const name of files) {
    const text = await readRepoText(root, name).catch(() => null)
    if (text === null) {
      omitted++
      continue
    }
    size += Buffer.byteLength(text)
    if (size > 32 * 1024 * 1024) invalid(tooLarge)
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, { flag: 'wx', mode: 0o600 })
  }
  return omitted
}

type Result = {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
}

async function execute(dir: string, command: string) {
  // The private PID namespace and --die-with-parent also cover children
  // surviving the shell or a forced stop on timeout / excessive output.
  // prettier-ignore
  const args = [
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr/bin', '/usr/bin',
    '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind-try', '/usr/lib64', '/usr/lib64',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind-try', '/usr/bin/awk', '/etc/alternatives/awk',
    '--dev-bind', '/dev/null', '/dev/null',
    '--size', '8388608', '--tmpfs', '/tmp',
    '--ro-bind', dir, '/repo', '--chdir', '/repo', '--remount-ro', '/',
    '--', '/usr/bin/prlimit', '--as=201326592', '--cpu=3', '--core=0',
    '--fsize=1048576', '--nofile=64', '--nproc=32',
    '--', '/bin/bash', '--noprofile', '--norc', '-c', '--', command,
  ]
  const result = await new Promise<Result | null>((resolve) => {
    const child = execFile(
      '/usr/bin/bwrap',
      args,
      {
        cwd: '/',
        env: { LANG: 'C.UTF-8', PATH: '/usr/bin:/bin', HOME: '/tmp' },
        timeout: 4000,
        killSignal: 'SIGKILL',
        maxBuffer: 8192,
      },
      (error, stdout, stderr) => {
        const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        if ((!truncated && typeof error?.code === 'string') || /^(bwrap|prlimit):/.test(stderr))
          return resolve(null)
        resolve({
          stdout,
          stderr,
          exitCode: !error ? 0 : typeof error.code === 'number' ? error.code : null,
          timedOut: !truncated && error?.killed === true,
          truncated,
        })
      },
    )
    child.stdin?.end()
  })
  if (!result) invalid('Bash 沙箱不可用，请检查 Linux 的 bubblewrap、prlimit 和用户命名空间权限。')
  return result
}

export async function runBash(root: string, command: string) {
  const dir = await mkdtemp(join(tmpdir(), 'mybrain-bash-'))
  try {
    const omittedFiles = await snapshot(root, dir)
    return { ...(await execute(dir, command)), omittedFiles }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
