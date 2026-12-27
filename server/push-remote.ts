import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo } from './contracts.ts'
import { discoverGit } from './discovery-git.ts'
import { ghStatus } from './evidence-github.ts'
import { invalid } from './ext-policy.ts'
import { githubEnvironment, githubObjects } from './github-git.ts'

const execute = promisify(execFile)
const sha = /^[0-9a-f]{40}$/
const absent = '0'.repeat(40)

// Git's ordinary fast-forward check alone would still allow a concurrent
// rewind or branch deletion. Check the *advertised* old SHA inside this push.
// receive-pack then atomically checks it again when updating the reference.
// Only this fixed script can run. Neither checkout hooks nor config are used.
const prePush = `#!/bin/sh
set -eu
read -r src new ref old
[ "$new" = "$APPROVED_NEW" ] && [ "$ref" = "$APPROVED_REF" ] && [ "$old" = "$APPROVED_OLD" ] || exit 1
if read -r extra; then exit 1; fi
`

export function pushFastForward(
  repo: Repo,
  branch: string,
  before: string,
  revision: string,
  signal?: AbortSignal,
) {
  return push(repo, branch, before, revision, signal)
}

export function pushNewBranch(repo: Repo, branch: string, revision: string, signal: AbortSignal) {
  return push(repo, branch, null, revision, signal)
}

async function push(
  repo: Repo,
  branch: string,
  before: string | null,
  revision: string,
  signal?: AbortSignal,
) {
  const source = await discoverGit(repo.path)
  if (
    !source?.slug ||
    source.path !== repo.path ||
    source.slug.toLowerCase() !== repo.slug.toLowerCase() ||
    !/^[\p{L}\p{N}_][\p{L}\p{N}._/-]{0,199}$/u.test(branch) ||
    (before !== null && (!sha.test(before) || before === absent)) ||
    !sha.test(revision) ||
    revision === absent ||
    before === revision ||
    (await ghStatus()) !== 'ready'
  )
    invalid('推送条件已变化，请重新核对 GitHub 绑定、分支与授权。', 409)

  const ref = 'refs/heads/' + branch
  const cwd = await mkdtemp(join(tmpdir(), 'mybrain-push-'))
  try {
    const env = githubEnvironment(cwd)
    const options = {
      cwd,
      env,
      signal,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      killSignal: 'SIGKILL' as const,
    }
    await execute('git', ['init', '--quiet', '--bare', '--template='], options)
    const hook = join(cwd, 'pre-push')
    await writeFile(hook, prePush, { mode: 0o700, flag: 'wx' })
    await access(hook, constants.X_OK)
    env.GIT_OBJECT_DIRECTORY = await githubObjects(source.path)
    env.APPROVED_REF = ref
    env.APPROVED_OLD = before ?? absent
    env.APPROVED_NEW = revision
    const { stdout } = await execute(
      'git',
      [
        '-c',
        'core.hooksPath=' + cwd,
        '-c',
        'credential.helper=!gh auth git-credential',
        '-c',
        'http.followRedirects=false',
        'push',
        '--porcelain',
        '--no-follow-tags',
        '--recurse-submodules=no',
        '--',
        'https://github.com/' + source.slug + '.git',
        revision + ':' + ref,
      ],
      { ...options, timeout: 90_000 },
    )
    // Git distinguishes a newly created ref (*) from a fast-forward (space).
    const updates = stdout.split('\n').filter((line) => line[1] === '\t')
    const expected = (before === null ? '*' : ' ') + '\t' + revision + ':' + ref + '\t'
    if (updates.length !== 1 || !updates[0].startsWith(expected)) throw Error()
  } catch {
    // Never expose the command, remote output or authentication diagnostics.
    invalid('推送未获确认，请先核对远端同名分支的实际 SHA，勿直接重试。', 409)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
