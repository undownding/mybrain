import { z } from 'zod'
import { ghPage, ghStatus } from './evidence-github.ts'

export type BranchPull = {
  number: number
  draft?: boolean
  branch: string
  sha: string
  state: 'open' | 'closed' | 'merged'
  url: string
  updatedAt: number
  /** Owner of the source repository, not the PR author or the base owner. */
  owner: string
}
export type BranchPulls = { available: boolean; truncated: boolean; pulls: BranchPull[] }

const owner = /^[a-z0-9][a-z0-9-]{0,38}$/i
const summary = z.object({
  number: z.number().int().positive(),
  draft: z.boolean().optional(),
  state: z.enum(['open', 'closed']),
  updated_at: z.iso.datetime({ offset: true }),
  merged_at: z.iso.datetime({ offset: true }).nullable(),
})
const source = z.object({
  head: z.object({
    ref: z.string().regex(/^[\p{L}\p{N}_./@+#-]{1,255}$/u),
    sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
    repo: z.object({ owner: z.object({ login: z.string().regex(owner) }) }),
  }),
})

// A complete result covers every open PR and closed/merged PRs updated since
// the cutoff. Never infer absence from an unavailable or truncated result.
export async function branchPulls(slug: string, since: number): Promise<BranchPulls> {
  const unavailable: BranchPulls = { available: false, truncated: false, pulls: [] }
  const [account, name, extra] = slug.split('/')
  if (
    !owner.test(account) ||
    !name ||
    extra !== undefined ||
    !/^[a-z0-9_.-]{1,100}$/i.test(name) ||
    name === '.' ||
    name === '..' ||
    !Number.isFinite(since) ||
    (await ghStatus()) !== 'ready'
  )
    return unavailable
  const pulls = new Map<number, BranchPull>()
  let truncated = false
  let state: 'all' | 'open' = 'all'
  let page = 1
  // Most projects fit in one response. At most one extra request is
  // allowed per repository for interactive workbench queries.
  for (let request = 0; request < 2; request++) {
    const result = await ghPage(
      slug,
      '?state=' + state + '&sort=updated&direction=desc&per_page=100&page=' + page,
    ).catch(() => undefined)
    if (
      !result ||
      !Array.isArray(result.data) ||
      result.data.length > 100 ||
      (result.next && !result.data.length)
    ) {
      if (!request) return unavailable
      truncated = true
      break
    }
    const pageNumbers = new Set<number>()
    let past = false
    for (const row of result.data) {
      const meta = summary.safeParse(row)
      if (
        !meta.success ||
        (meta.data.state === 'open' && meta.data.merged_at) ||
        (state === 'open' && meta.data.state !== 'open')
      ) {
        truncated = true
        continue
      }
      const pr = meta.data
      if (pageNumbers.has(pr.number)) truncated = true
      pageNumbers.add(pr.number)
      const updatedAt = Date.parse(pr.updated_at)
      if (updatedAt < since) {
        past = true
        if (pr.state === 'closed') continue
      }
      const origin = source.safeParse(row)
      // A deleted fork may have no source repo. Guessing the base owner
      // would let a same-named branch mask work that still needs a PR.
      if (!origin.success) {
        truncated = true
        continue
      }
      const { head } = origin.data
      const previous = pulls.get(pr.number)
      if (
        previous &&
        (state === 'all' ||
          previous.state !== 'open' ||
          previous.sha !== head.sha ||
          previous.updatedAt !== updatedAt)
      )
        truncated = true
      pulls.set(pr.number, {
        number: pr.number,
        ...(pr.draft === undefined ? {} : { draft: pr.draft }),
        branch: head.ref,
        sha: head.sha.toLowerCase(),
        owner: head.repo.owner.login,
        state: pr.merged_at ? 'merged' : pr.state,
        url: 'https://github.com/' + slug + '/pull/' + pr.number,
        updatedAt,
      })
    }
    if (!result.next) {
      // An open PR may have closed between the two requests. Don't present
      // stale evidence from the all-state page as a verified open PR.
      if (state === 'open') {
        for (const [number, pull] of pulls) {
          if (pull.state === 'open' && !pageNumbers.has(number)) {
            pulls.delete(number)
            truncated = true
          }
        }
      }
      break
    }
    if (request === 1) truncated = true
    if (past) {
      // Only older open PRs remain relevant. A branch may have acquired
      // local commits today while its remote PR has not been touched.
      state = 'open'
      page = 1
    } else page++
  }
  return {
    available: true,
    truncated,
    pulls: [...pulls.values()].sort((a, b) => b.updatedAt - a.updatedAt),
  }
}
