import { issueRepair } from './repair-policy.ts'
import { randomUUID } from 'node:crypto'
import type { Issue, Pull, Repo, Space } from './contracts.ts'
import { all, one, settings, tx, write } from './db.ts'
import { explicitURLs } from './evidence-match.ts'
import { readPull, repoPattern, type Fetcher } from './evidence-github.ts'
import { evidenceSnippet } from './followups.ts'

const interval = 15 * 60_000

export type Watch = {
  id: string
  projectId: string
  issueId: string
  repoId: string
  slug: string
  number: number
  state: string
  title: string
  summary: string
  updatedAt: number
  checkedAt: number
  nextAt: number
  errors: number
}

export function pullURL(w: Pick<Watch, 'slug' | 'number'>) {
  return 'https://github.com/' + w.slug + '/pull/' + w.number
}
function eligible(ctx: Space, w: Watch, now: number) {
  const issue = one<Issue>(
    ctx,
    `SELECT i.*,b.body FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id
    JOIN repos r ON r.projectId=i.projectId JOIN followup_pulls f ON f.issueId=i.id AND f.repoId=r.id
    WHERE f.id=? AND r.slug=f.slug AND f.projectId=i.projectId AND i.status<>'done'
    AND coalesce(i.snoozeUntil,0)<=? AND f.nextAt<=?
    AND NOT EXISTS(SELECT 1 FROM repos other WHERE other.projectId=r.projectId AND other.id<>r.id AND other.slug=r.slug COLLATE NOCASE)
    AND NOT EXISTS(SELECT 1 FROM followup_muted m WHERE m.subject='issue:'||i.id)`,
    w.id,
    now,
    now,
  )
  return !!issue && explicitURLs(issue).includes(pullURL(w).toLowerCase())
}

// An explicit link must still belong to this project and repository. Keep a
// separate observation for each issue, even when they share one HTTP read.
function subscriptions(ctx: Space, projectId?: string, slug?: string) {
  const key = (projectId: string, name: string) => JSON.stringify([projectId, name.toLowerCase()])
  const params = [projectId ?? null, projectId ?? null, slug ?? null, slug ?? null]
  const repos = all<Repo>(
    ctx,
    `SELECT r.* FROM repos r JOIN followup_projects p ON r.projectId=p.projectId
    WHERE r.slug<>'' AND (? IS NULL OR r.projectId=?) AND (? IS NULL OR r.slug=? COLLATE NOCASE)`,
    ...params,
  )
  if (!repos.length) return []
  const bindings = Map.groupBy(repos, (r) => key(r.projectId, r.slug))
  const existing = all<Watch>(
    ctx,
    `SELECT * FROM followup_pulls
    WHERE (? IS NULL OR projectId=?) AND (? IS NULL OR slug=? COLLATE NOCASE)`,
    ...params,
  )
  const unused = new Map(existing.map((w) => [JSON.stringify([w.issueId, w.repoId, w.number]), w]))
  const issues = all<Issue>(
    ctx,
    `SELECT i.*,b.body FROM issues i JOIN followup_projects p ON i.projectId=p.projectId
    LEFT JOIN issue_bodies b ON b.issueId=i.id WHERE i.status<>'done' AND (? IS NULL OR i.projectId=?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM repos r WHERE r.projectId=i.projectId AND r.slug=? COLLATE NOCASE))
    AND NOT EXISTS(SELECT 1 FROM followup_muted m WHERE m.subject='issue:'||i.id)`,
    ...params,
  )
  const result: Watch[] = []
  for (const issue of issues) {
    for (const url of new Set(explicitURLs(issue))) {
      const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url)
      if (!match || !repoPattern.test(match[1]) || !Number.isSafeInteger(+match[2])) continue
      const bound = bindings.get(key(issue.projectId, match[1]))
      if (bound?.length !== 1) continue
      const [repo] = bound
      const number = Number(match[2])
      const id = JSON.stringify([issue.id, repo.id, number])
      const watch = unused.get(id)
      unused.delete(id)
      if (watch && watch.slug === repo.slug) result.push(watch)
      else {
        if (watch) write(ctx, 'DELETE FROM followup_pulls WHERE id=?', watch.id)
        result.push(
          one<Watch>(
            ctx,
            `INSERT INTO followup_pulls(id,projectId,issueId,repoId,slug,number)
          VALUES(?,?,?,?,?,?) RETURNING *`,
            randomUUID(),
            issue.projectId,
            issue.id,
            repo.id,
            repo.slug,
            number,
          )!,
        )
      }
    }
  }
  for (const w of unused.values()) write(ctx, 'DELETE FROM followup_pulls WHERE id=?', w.id)
  return result.sort((a, b) => a.nextAt - b.nextAt)
}

function observe(ctx: Space, watch: Watch, pr: Pull, now: number) {
  const old = one<Watch>(ctx, 'SELECT * FROM followup_pulls WHERE id=?', watch.id)
  if (
    !old ||
    old.checkedAt > now ||
    pr.updatedAt < old.updatedAt ||
    pr.slug.toLowerCase() !== old.slug.toLowerCase() ||
    pr.number !== old.number ||
    (old.state === 'merged' && pr.state !== 'merged')
  )
    return
  write(
    ctx,
    `UPDATE followup_pulls SET state=?,updatedAt=?,checkedAt=?,nextAt=?,errors=0,title=?,summary=? WHERE id=?`,
    pr.state,
    pr.updatedAt,
    now,
    now + interval,
    evidenceSnippet(pr.title, 200),
    evidenceSnippet(pr.body, 4000),
    old.id,
  )
  if (pr.state === 'merged' && pr.mergeSha) {
    write(ctx, 'INSERT OR REPLACE INTO repair_merges VALUES(?,?,?)', old.id, pr.mergeSha, now)
    // Only the user's own recorded failure can authorize a reproduction.
    if (old.state === 'open') issueRepair(ctx, old.issueId, now)
  }
  if (old.state === 'open' && pr.state === 'merged') {
    write(
      ctx,
      `INSERT OR IGNORE INTO followup_checks(source,projectId,repoId,pullId,createdAt) VALUES(?,?,?,?,?)`,
      'pull:' + old.id,
      old.projectId,
      old.repoId,
      old.id,
      now,
    )
  }
}

// Called only after the existing multi-page sync has validated its complete
// snapshot. The active poll never replaces a repository-wide sync cursor.
export function observeSyncedPulls(
  ctx: Space,
  slug: string,
  pulls: Pull[],
  now: number,
  projectId?: string,
) {
  if (!one(ctx, 'SELECT 1 FROM followup_projects LIMIT 1')) return
  const index = new Map(pulls.map((p) => [p.number, p]))
  for (const w of subscriptions(ctx, projectId, slug)) {
    const pr = index.get(w.number)
    if (pr) observe(ctx, w, pr, now)
  }
}

export async function pollFollowupPulls(ctx: Space, now = Date.now(), fetcher?: Fetcher) {
  if (!one(ctx, 'SELECT 1 FROM followup_projects LIMIT 1')) return
  const hour = Number(
    new Date(now).toLocaleTimeString('en-GB', {
      timeZone: settings(ctx).timezone,
      hourCycle: 'h23',
      hour: '2-digit',
    }),
  )
  if (hour < 8 || hour >= 23) return
  const due = tx(ctx, () =>
    subscriptions(ctx).filter((w) => w.nextAt <= now && (w.state === '' || w.state === 'open')),
  )
  const batch = Map.groupBy(due, (w) => pullURL(w).toLowerCase())
  let budget = 20
  for (const watches of batch.values()) {
    if (!budget) break
    const first = watches.find((w) => eligible(ctx, w, now))
    if (!first) continue
    budget--
    const pr = await readPull(ctx, first.slug, first.number, fetcher).catch(() => undefined)
    tx(ctx, () => {
      for (const w of watches) {
        if (!eligible(ctx, w, now)) continue
        if (pr && pr.updatedAt >= w.updatedAt) observe(ctx, w, pr, now)
        else
          write(
            ctx,
            `UPDATE followup_pulls SET errors=errors+1,nextAt=? WHERE id=? AND checkedAt<=?`,
            now + interval * 2 ** Math.min(w.errors, 5),
            w.id,
            now,
          )
      }
    })
  }
}
