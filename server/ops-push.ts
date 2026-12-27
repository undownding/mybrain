import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { hasCredential } from './chat-safety.ts'
import { checkRepoPatch, RepoCheckError } from './repo-safety.ts'
import { githubSlug } from './discovery-git.ts'
import { invalid } from './ext-policy.ts'
import { key, unchanged, version } from './ops-guard.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import { pushFastForward } from './push-remote.ts'
import { repoGit, repoTarget, repoWrite } from './repo-target.ts'
import { remoteHeads } from './task-remote.ts'

const schema = z.strictObject({ repoId: key })
type Args = z.infer<typeof schema>
const sha = /^[0-9a-f]{40}$/

async function localSource(c: OpContext, a: Args) {
  const target = await repoTarget(c, a)
  const { root, repo, branch, revision } = target
  if (!branch || !sha.test(revision) || !repo.slug)
    invalid('推送需要已绑定 GitHub 仓库的本地分支。请核对绑定、分支和提交。')
  if ((await repoGit(root, ['symbolic-ref', '-q', 'HEAD'])) !== 'refs/heads/' + branch + '\n')
    invalid('无法核对本地分支，请先检查当前 HEAD。')
  return { target, origin: await pushOrigin(root, repo.slug, branch) }
}

export async function pushOrigin(root: string, slug: string, branch: string) {
  // Don't silently override a different push destination, multiple URLs,
  // config includes or ref mappings, even though the transport is isolated.
  const names = (await repoGit(root, ['config', '--null', '--name-only', '--list'])).split('\0')
  if (
    names.filter((n) => n === 'remote.origin.url').length !== 1 ||
    names.some((n) =>
      /^(?:include(?:if)?\.|url\..*\.(?:push)?insteadof$|remote\.origin\.(?:pushurl|push|mirror|receivepack|vcs)$)/i.test(
        n,
      ),
    )
  )
    invalid('origin 配置不唯一或存在地址、推送规则覆盖。请先人工核对 Git 配置。')
  const raw = await repoGit(root, ['config', '--null', '--get-all', 'remote.origin.url'])
  const url = raw.slice(0, -1)
  if (
    !raw.endsWith('\0') ||
    /^https:\/\/[^/]*@/i.test(url) ||
    !slug ||
    githubSlug(url).toLowerCase() !== slug.toLowerCase() ||
    hasCredential(slug + ' ' + branch)
  )
    invalid('请检查 origin 是否为与绑定匹配且不含凭据的 GitHub 仓库。')
  if (
    existsSync(join(root, '.git', 'info', 'grafts')) ||
    (await repoGit(root, ['rev-parse', '--is-shallow-repository'])).trim() !== 'false'
  )
    invalid('无法完整核对提交历史，请先人工核对仓库。')
  return version(url)
}

type Target = Awaited<ReturnType<typeof repoTarget>>
async function liveHead({ repo, branch }: Target) {
  const ref = 'refs/heads/' + branch
  const result = (await remoteHeads(repo, [ref]))[ref]
  if (!sha.test(result)) invalid('远端同名分支不存在或提交无法核实。')
  return result
}

async function preview(c: OpContext, a: Args, expected?: { target: Target; origin: string }) {
  const source = await localSource(c, a)
  // A rebound repo must not even trigger a lookup of the new destination
  // using an old approval.
  if (expected) unchanged(source, version(expected))
  const { target } = source
  const { root, revision } = target
  const before = await liveHead(target)
  let commits: string[] = []
  if (before !== revision) {
    await repoGit(root, ['merge-base', '--is-ancestor', before, revision]).catch(() =>
      invalid('远端领先、已分叉或本地缺少远端提交。请先核对并整合历史，再重新预览。', 409),
    )
    const range = before + '..' + revision
    const log = await repoGit(root, [
      'log',
      '--no-color',
      '--no-notes',
      '--topo-order',
      '--reverse',
      '-z',
      '--format=%H %s%x00%B',
      range,
      '--',
    ])
    const entries = log.split('\0')
    if (entries.pop() !== '' || entries.length % 2) invalid('无法核对待推提交。')
    commits = entries.filter((_, i) => i % 2 === 0)
    for (let i = 1; i < entries.length; i += 2) {
      if (hasCredential(entries[i]) || /https?:\/\/[^\s/@]+@/i.test(entries[i]))
        throw new RepoCheckError(
          '待推提交 ' + commits[(i - 1) / 2].slice(0, 12) + ' 的提交说明可能含有凭据，请在本机核对。',
        )
    }
    if (
      !commits.at(-1)?.startsWith(revision + ' ') ||
      commits.some((line) => !/^[a-f0-9]{40} [^\x00-\x1f\x7f\u2028\u2029]*$/.test(line)) ||
      commits.join('\n').length > 22000
    )
      invalid('无法在单张卡中完整展示全部待推提交。请人工核对历史。')
    // Check intermediate changes too, including secrets removed again later.
    const history = await repoGit(root, [
      'log',
      '--no-color',
      '--no-notes',
      '--format=',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--no-ext-diff',
      '--no-textconv',
      '--text',
      '--no-renames',
      '--diff-merges=first-parent',
      '-p',
      '-U0',
      range,
      '--',
    ]).catch(() => invalid('待推历史过大或无法完整检查，请先在本机核对。'))
    checkRepoPatch(history, '待推历史')
  }
  unchanged(await localSource(c, a), version(source))
  return { ...source, before, commits }
}

export const pushChanges: OpTool = {
  name: 'push_changes',
  description:
    '用户明确要求推送时，实时核对已绑定 GitHub origin 的同名现有分支，预览全部待推提交（含积压）。必须单独点击确认才普通快进推送并查验远端，不能指定目标，不部署。',
  schema,
  async prepare(c, a) {
    const change = await preview(c, a)
    const { target, before, commits } = change
    const { repo, branch, revision } = target
    if (!commits.length)
      return {
        data: {
          repoId: repo.id,
          branch,
          revision,
          remoteRevision: before,
          binding: version(target),
          upToDate: true,
          message: '已实时核对远端同名分支，提交一致，无需推送。',
        },
      }
    return {
      title: '推送至 origin/' + branch + ' · ' + commits.length + ' 个提交',
      detail: [
        'GitHub · ' + repo.slug + ' · refs/heads/' + branch,
        '实时远端 ' + before,
        '本地目标 ' + revision,
        '以下为全部待推提交，包含此前积压（由旧到新）。',
        ...commits,
        '仅普通快进推送，不含工作区未提交的修改，不会部署。',
      ].join('\n'),
      payload: { a, baseline: version(change), target, origin: change.origin },
    }
  },
  apply: repoWrite(async (c, { a, baseline, target: approved, origin }) => {
    const change = await preview(c, a, { target: approved, origin })
    unchanged(change, baseline)
    const { target, before, commits } = change
    const { repo, branch, revision } = target
    // A lost response can hide a completed update. Read the remote even
    // then, but never infer success or authorize a deployment from that alone.
    const sent = await pushFastForward(repo, branch, before, revision).then(
      () => true,
      () => false,
    )
    const remoteRevision = await liveHead(target).catch(() => null)
    if (!sent || remoteRevision !== revision)
      invalid(
        `推送结果未能确认，后续已停止。请核对 ${repo.slug} 的 ${branch}，目标 ${revision}，` +
          `远端回读 ${remoteRevision ?? '不可用'}。重新预览前请检查实际分支，勿直接重试。`,
        409,
      )
    return {
      repoId: repo.id,
      branch,
      revision,
      before,
      remoteRevision,
      count: commits.length,
      message: '已推送并核实 ' + repo.slug + ' · origin/' + branch + ' · ' + revision + '，本步未部署。',
    }
  }),
}
