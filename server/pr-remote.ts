import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Repo } from './contracts.ts'
import { invalid } from './ext-policy.ts'
import { githubEnvironment } from './github-git.ts'
import { pushNewBranch } from './push-remote.ts'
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
}

// Pass the approved text as JSON on stdin. It must never become CLI flags,
// file references, or arguments visible to other processes.
async function pulls(slug: string, input: PullInput, signal: AbortSignal, createAt?: string) {
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'mybrain-pr-'))
  try {
    const { base, head, title, body } = input
    const path = '/repos/' + slug + '/pulls'
    const query = new URLSearchParams({
      state: 'all',
      head: slug.split('/')[0] + ':' + head,
      per_page: '2',
    })
    const args = createAt ? ['POST', path, '--input', '-'] : ['GET', path + '?' + query]
    const result = execute('gh', ['api', '--hostname', 'github.com', '--method', ...args], {
      cwd,
      env: githubEnvironment(cwd),
      signal,
      timeout: 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: 2 << 20,
    })
    if (createAt) {
      result.child.stdin?.on('error', () => {}).end(JSON.stringify({ base, head, title, body }))
    }
    const data = JSON.parse((await result).stdout)
    if (!createAt && Array.isArray(data) && !data.length) return
    const pr = createAt ? data : Array.isArray(data) && data.length === 1 && data[0]
    if (
      !Number.isSafeInteger(pr?.number) ||
      pr.number <= 0 ||
      pr.head?.repo?.full_name?.toLowerCase() !== slug.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== slug.toLowerCase() ||
      pr.head.ref !== head ||
      pr.head.sha !== input.revision ||
      pr.base.ref !== base ||
      (createAt && pr.base.sha !== createAt) ||
      (pr.state !== 'open' && (createAt || pr.state !== 'closed'))
    )
      throw Error()
    return 'https://github.com/' + slug + '/pull/' + pr.number
  } catch {
    // A timeout may mean the PR was created. Never repeat a POST here.
    invalid(
      createAt
        ? '分支已推送，PR 创建结果未能确认。请先核对 GitHub 上的 PR，勿重复创建。'
        : '无法确认任务分支的已有 PR，请核对 GitHub 仓库、分支和权限。',
      409,
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function publishPull(repo: Repo, input: PullInput, signal: AbortSignal): Promise<string> {
  const { head, base, parent, revision } = input
  if (
    !/^mybrain\/[A-Za-z0-9_-]+$/.test(head) ||
    head === base ||
    ![parent, revision].every((id) => /^[0-9a-f]{40}$/.test(id) && !/^0+$/.test(id)) ||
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
    if (refs[headRef] && refs[headRef] !== revision)
      invalid('远端任务分支已有其他提交，不会覆盖。请核对分支。', 409)
    return { tip, pushed: refs[headRef] === revision }
  }

  const { pushed } = await verify()
  // Check closed PRs too, even if GitHub already deleted the task branch.
  const existing = await pulls(repo.slug, input, signal)
  if (existing) return existing
  if (!pushed) {
    signal.throwIfAborted()
    await pushNewBranch(repo, head, revision, signal)
  }
  const current = await verify()
  if (!current.pushed) invalid('未能回读已推送的任务分支，请核对 GitHub。', 409)
  return (await pulls(repo.slug, input, signal, current.tip))!
}
