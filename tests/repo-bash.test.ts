import * as processes from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runBash } from '../server/repo-bash.ts'

vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof processes>()) }))

let root: string
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mybrain-test-shell-'))
  await promisify(processes.execFile)('git', ['init', '-q', root])
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'app.txt'), 'one\ntwo\n')
  writeFileSync(join(root, '.gitignore'), 'ignored\n')
  writeFileSync(join(root, 'ignored'), 'hidden')
  writeFileSync(join(root, '.env'), 'private')
  writeFileSync(join(root, 'config.txt'), 'password=private-value')
  writeFileSync(join(root, 'binary'), 'a\0b')
  writeFileSync(join(root, 'large'), Buffer.alloc(512 * 1024 + 1, 65))
  symlinkSync('.env', join(root, 'link'))
  linkSync(join(root, '.env'), join(root, 'hard'))
  vi.stubEnv('MYBRAIN_TEST_PRIVATE', 'secret')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('只挂载过滤后的文本快照，沙箱启动失败时清理快照且不会在主机上重试', async () => {
  let snapshot = ''
  const spy = vi.spyOn(processes, 'execFile').mockImplementation((file, args, options, done) => {
    expect(file).toBe('/usr/bin/bwrap')
    if (!args || !options || !done) throw Error('missing bwrap options')
    expect(args).toContain('--unshare-all')
    expect(args).not.toContain(root)
    expect(options.env?.MYBRAIN_TEST_PRIVATE).toBeUndefined()
    snapshot = args[args.indexOf('/repo') - 1]
    expect(readdirSync(snapshot, { recursive: true })).toEqual(['src', 'src/app.txt'])
    done(Object.assign(new Error(), { code: 1, cmd: file, killed: false }), '', 'bwrap: unavailable')
    return new processes.ChildProcess()
  })
  await expect(runBash(root, 'echo hello')).rejects.toThrow('沙箱不可用')
  expect(spy).toHaveBeenCalledTimes(1)
  expect(snapshot).toBeTruthy()
  expect(existsSync(snapshot)).toBe(false)
})

const live = it.skipIf(process.env.MYBRAIN_TEST_BASH !== '1')
live('隔离运行 Bash 管道，真实仓库、主机环境与系统配置都不可访问', async () => {
  const result = await runBash(
    root,
    `
    set -eu
    test ! -v MYBRAIN_TEST_PRIVATE
    test ! -e /etc/passwd && test ! -e /proc/1/environ || exit 2
    test ! -e .git && test ! -e .env && test ! -e config.txt || exit 3
    if echo changed > src/app.txt 2>/dev/null; then exit 4; fi
    cat src/app.txt | grep two | awk '{print toupper($1)}'
    echo problem >&2
    exit 7
  `,
  )
  expect(result).toMatchObject({
    exitCode: 7,
    stdout: 'TWO\n',
    stderr: expect.stringContaining('problem'),
    omittedFiles: 5,
    timedOut: false,
    truncated: false,
  })
  expect(readFileSync(join(root, 'src/app.txt'), 'utf8')).toBe('one\ntwo\n')
})

live(
  '限制沙箱输出与命令耗时，终止仍在运行的子进程',
  async () => {
    const result = await runBash(root, 'yes test')
    expect(result.truncated).toBe(true)
    expect(result.stdout.length).toBeLessThanOrEqual(8192)
    expect(await runBash(root, 'sleep 60 & wait')).toMatchObject({ timedOut: true, exitCode: null })
  },
  10000,
)
