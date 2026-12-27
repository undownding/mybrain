import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo } from './contracts.ts'
import { invalid } from './ext-policy.ts'
import { githubEnvironment } from './github-git.ts'
import { pushFastForward, pushNewBranch } from './push-remote.ts'
import { repoGit } from './repo-target.ts'
import { queryRemoteHeads } from './task-remote.ts'

const execute = promisify(execFile)
type PullInput = {
  base: string
  head: string
  parent: string
  revision: string
  title: string
  body: string
  previous?: { url: string; revision: string }
}
type PullCheck =
  | { action: 'create'; tip: string }
  | { action: 'verify'; tip: string; number: number; revision: string }

function validSha(id: string) {
  return /^[0-9a-f]{40}$/.test(id) && !/^0+$/.test(id)
}

function pullNumber(slug: string, url: string) {
  const number = Number(url.split('/').at(-1))
  if (
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    url !== 'https://github.com/' + slug + '/pull/' + number
  )
    invalid('请核对原 PR 链接。')
  return number
}

// Pass the approved text as JSON on stdin. It must never become CLI flags,
// file references, or arguments visible to other processes.
async function pulls(slug: string, input: PullInput, signal: AbortSignal, check?: PullCheck) {
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'mybrain-pr-'))
  const create = check?.action === 'create'
  const verify = check?.action === 'verify'
  try {
    const { base, head, title, body } = input
    const path = '/repos/' + slug + '/pulls'
    const query = new URLSearchParams({
      state: 'all',
      head: slug.split('/')[0] + ':' + head,
      per_page: '2',
    })
    const args = create
      ? ['POST', path, '--input', '-']
      : ['GET', verify ? path + '/' + check.number : path + '?' + query]
    const result = execute('gh', ['api', '--hostname', 'github.com', '--method', ...args], {
      cwd,
      env: githubEnvironment(cwd),
      signal,
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: 2 << 20,
    })
    if (create) {
      result.child.stdin?.on('error', () => {}).end(JSON.stringify({ base, head, title, body }))
    }
    const data = JSON.parse((await result).stdout)
    if (!check && Array.isArray(data) && !data.length) return
    const pr = check ? data : Array.isArray(data) && data.length === 1 && data[0]
    if (
      !Number.isSafeInteger(pr?.number) ||
      pr.number <= 0 ||
      pr.head?.repo?.full_name?.toLowerCase() !== slug.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== slug.toLowerCase() ||
      pr.head.ref !== head ||
      pr.head.sha !== (verify ? check.revision : input.revision) ||
      pr.base.ref !== base ||
      (check && pr.base.sha !== check.tip) ||
      (verify && (pr.number !== check.number || pr.merged || pr.merged_at != null)) ||
      (pr.state !== 'open' && (check || pr.state !== 'closed'))
    )
      throw Error()
    return 'https://github.com/' + slug + '/pull/' + pr.number
  } catch {
    // A timeout may mean the PR was created. Never repeat a POST here.
    invalid(
      create
        ? '分支已推送，PR 创建结果未能确认。请先核对 GitHub 上的 PR，勿重复创建。'
        : verify
          ? '无法确认原 PR 仍开放且分支、提交匹配，请核对 GitHub 上的 PR。'
          : '无法确认任务分支的已有 PR，请核对 GitHub 仓库、分支和权限。',
      409,
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function publishPull(repo: Repo, input: PullInput, signal: AbortSignal): Promise<string> {
  const { head, base, parent, revision, previous } = input
  if (
    !/^mybrain\/[A-Za-z0-9_-]+$/.test(head) ||
    head === base ||
    !validSha(parent) ||
    !validSha(revision) ||
    (previous !== undefined && !validSha(previous?.revision)) ||
    revision === parent
  )
    invalid('请核对任务分支与提交。')
  const baseRef = 'refs/heads/' + base
  const headRef = 'refs/heads/' + head
  async function verify() {
    signal.throwIfAborted()
    const refs = await queryRemoteHeads(repo, [baseRef, headRef], signal)
    const tip = refs[baseRef]
    if (!tip) invalid('远端目标分支不存在，请重新核对。', 409)
    if (tip !== parent)
      await repoGit(repo.path, ['merge-base', '--is-ancestor', parent, tip]).catch(() =>
        invalid('无法核实任务基线仍在目标分支历史中，请重新核对。', 409),
      )
    const remote = refs[headRef]
    if (remote !== revision && remote !== previous?.revision)
      invalid('远端任务分支与预期不符，不会覆盖或重建。请核对分支。', 409)
    return { tip, pushed: remote === revision }
  }

  if (previous) {
    const number = pullNumber(repo.slug, previous.url)
    const { tip, pushed } = await verify()
    // A retry can find our new revision already published. In either case
    // check this exact PR, never create another one or edit its metadata.
    const confirm = (sha: string) =>
      pulls(repo.slug, input, signal, { action: 'verify', tip, number, revision: sha })
    await confirm(pushed ? revision : previous.revision)
    if (!pushed) {
      signal.throwIfAborted()
      await pushFastForward(repo, head, previous.revision, revision, signal)
      const current = await verify()
      if (!current.pushed || current.tip !== tip)
        invalid('推送后未能核实任务分支和目标提交，请核对 GitHub 上的 PR。', 409)
      await confirm(revision)
    }
    return previous.url
  }
  // Check closed PRs too, even if GitHub already deleted the task branch.
  const { pushed } = await verify()
  const existing = await pulls(repo.slug, input, signal)
  if (existing) return existing
  if (!pushed) {
    signal.throwIfAborted()
    await pushNewBranch(repo, head, revision, signal)
  }
  const current = await verify()
  if (!current.pushed) invalid('未能回读已推送的任务分支，请核对 GitHub。', 409)
  return (await pulls(repo.slug, input, signal, { action: 'create', tip: current.tip }))!
}
