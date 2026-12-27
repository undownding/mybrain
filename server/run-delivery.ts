import type { Issue, Repo, Run, Space } from './contracts.ts'
import { one, tx, write } from './db.ts'
import { invalid } from './ext-policy.ts'
import { deliveryMode, type Delivery } from './task-delivery-policy.ts'

type DeliveryRecord = {
  delivery: Delivery
  slug: string
  path: string
  prUrl: string | null
  base: string | null
  parent: string | null
  revision: string | null
  delivered: number
}

export function deliveryRecord(ctx: Space, id: string) {
  return one<DeliveryRecord>(ctx, 'SELECT * FROM run_delivery WHERE runId=?', id)
}

export function withDelivery(ctx: Space, run: Run) {
  const record = deliveryRecord(ctx, run.id)
  return { ...run, delivery: record?.delivery ?? null, prUrl: record?.prUrl ?? null }
}

export function setDelivery(ctx: Space, id: string, repo: Repo, text: string, requested?: Delivery) {
  const previous = deliveryRecord(ctx, id)
  // Old queued tasks and old confirmation cards do not carry authorization.
  if (!previous && !requested) return
  const mode = deliveryMode(repo.slug, text, requested ?? previous?.delivery)
  if (mode === 'pr' && previous && (repo.slug !== previous.slug || repo.path !== previous.path))
    invalid('派工后仓库绑定已变化，请重新核对仓库并派工。', 409)
  write(
    ctx,
    `INSERT INTO run_delivery(runId,delivery,slug,path) VALUES(?,?,?,?)
    ON CONFLICT(runId) DO UPDATE SET delivery=excluded.delivery,delivered=0`,
    id,
    mode,
    repo.slug,
    repo.path,
  )
}

// Only call with a verified GitHub receipt, never a URL from task text,
// model output, a read-only PR lookup, or a comparison reference.
export function recordTaskPull(
  ctx: Space,
  run: Run,
  repo: Repo,
  url: string,
  commit?: { base: string; parent: string; revision: string },
) {
  const prefix = 'https://github.com/' + repo.slug + '/pull/'
  if (!url.startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length)))
    invalid('PR 回执与任务仓库不匹配。', 409)
  return tx(ctx, () => {
    const issue = one<Issue>(
      ctx,
      `SELECT i.* FROM issues i JOIN runs r ON r.issueId=i.id
      JOIN repos p ON p.id=r.repoId AND p.projectId=i.projectId
      WHERE r.id=? AND i.id=? AND r.projectId=i.projectId AND i.projectId=? AND p.id=? AND p.slug=? AND p.path=?`,
      run.id,
      run.issueId,
      run.projectId,
      run.repoId,
      repo.slug,
      repo.path,
    )
    const prior = deliveryRecord(ctx, run.id)
    if (
      !issue ||
      run.repoId !== repo.id ||
      repo.projectId !== run.projectId ||
      (prior &&
        (prior.slug !== repo.slug || prior.path !== repo.path || (prior.prUrl && prior.prUrl !== url)))
    )
      invalid('任务或仓库关联已变化，请核对已交付的 PR。', 409)
    write(
      ctx,
      `INSERT INTO run_delivery(runId,delivery,slug,path,prUrl,base,parent,revision,delivered)
      VALUES(?,'local',?,?,?,?,?,?,1) ON CONFLICT(runId) DO UPDATE SET prUrl=excluded.prUrl,delivered=1,
      base=coalesce(excluded.base,base),parent=coalesce(excluded.parent,parent),revision=coalesce(excluded.revision,revision)`,
      run.id,
      repo.slug,
      repo.path,
      url,
      commit?.base ?? null,
      commit?.parent ?? null,
      commit?.revision ?? null,
    )
    // A verified receipt may arrive after manual acceptance (e.g. a
    // previously published PR linked while migrating an existing task).
    if (run.status === 'accepted') {
      write(ctx, 'DELETE FROM followup_integrations WHERE runId=?', run.id)
      write(ctx, "DELETE FROM followup_cards WHERE runId=? AND kind='integration'", run.id)
    }
    if (issue.prUrl) return issue.prUrl.toLowerCase() === url.toLowerCase()
    write(
      ctx,
      'UPDATE issues SET prUrl=?,updatedAt=max(updatedAt+1,?) WHERE id=?',
      url,
      Date.now(),
      issue.id,
    )
    write(
      ctx,
      "UPDATE suggestions SET state='dismissed' WHERE issueId=? AND kind<>'due' AND state<>'dismissed'",
      issue.id,
    )
    return true
  })
}
