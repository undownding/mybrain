import type { Space } from './contracts.ts'
import { all, one, tx, write } from './db.ts'
import { integrationPending, excerpt, muted, publishFinding, runScope } from './followups.ts'
import { remainingIntegration } from './ops-commit.ts'
import { version } from './ops-guard.ts'

type Job = {
  projectId: string
  runId: string
  repoId: string
  title: string
  generation: string
  nextAt: number
  updatedAt: number
}

export async function checkIntegrations(ctx: Space, now = Date.now()) {
  const jobs = all<Job>(
    ctx,
    `SELECT j.*,r.title,r.repoId,r.updatedAt,p.generation
    FROM followup_integrations j JOIN runs r ON r.id=j.runId JOIN followup_projects p ON p.projectId=j.projectId
    WHERE j.nextAt<=? AND r.updatedAt<=? AND r.status='accepted'
    AND NOT EXISTS (SELECT 1 FROM followup_muted m WHERE m.subject='run:'||j.runId)
    ORDER BY j.nextAt LIMIT 8`,
    now,
    now - 1800_000,
  )
  for (const job of jobs) {
    const { projectId, repoId, runId, title, generation } = job
    const source = 'integration:' + runId
    const subject = 'run:' + runId
    const current = () =>
      one(
        ctx,
        `SELECT 1 FROM followup_integrations j JOIN followup_projects p USING(projectId)
        JOIN runs r ON r.id=j.runId WHERE j.runId=? AND j.projectId=? AND p.generation=? AND r.status='accepted'
        AND r.updatedAt=? AND j.nextAt=?`,
        runId,
        projectId,
        generation,
        job.updatedAt,
        job.nextAt,
      )
    if (!current() || muted(ctx, projectId, subject)) continue
    const pending = integrationPending(ctx, runId, now)
    // A busy checkout or an unverifiable chain only means "unknown".
    const result = pending
      ? undefined
      : await remainingIntegration({ ctx, scope: projectId }, repoId, runId).catch(() => undefined)
    tx(ctx, () => {
      if (!current() || muted(ctx, projectId, subject)) return
      const busy = integrationPending(ctx, runId, now)
      write(
        ctx,
        'UPDATE followup_integrations SET nextAt=? WHERE runId=?',
        now + (busy ? 60_000 : 900_000),
        runId,
      )
      if (busy || pending) return
      if (!result || !result.paths.length) {
        write(ctx, 'DELETE FROM followup_cards WHERE source=? AND dismissed=0', source)
        if (result) write(ctx, 'DELETE FROM followup_integrations WHERE runId=?', runId)
        return
      }
      const { paths, integrated, branch, revision } = result
      const text =
        (integrated ? '已整合 ' + integrated + ' 个文件。' : '任务已验收。') +
        '还有 ' +
        paths.length +
        ' 个文件未整合到 ' +
        branch +
        '。' +
        (paths.length > 100 ? '可先预览前 100 个文件。' : '可以先预览本地提交。')
      publishFinding(
        ctx,
        {
          source,
          subject,
          kind: 'integration',
          projectId,
          runId,
          scope: runScope(ctx, runId, projectId, now),
          issueId: one<{ issueId: string }>(ctx, 'SELECT issueId FROM runs WHERE id=?', runId)!.issueId,
          content: {
            repoId,
            binding: result.binding,
            title: excerpt(title || '已验收的 Codex 任务'),
            text,
            paths: paths.slice(0, 100),
            evidence: [
              { label: '目标分支', text: branch + ' · ' + revision.slice(0, 10) },
              { label: '剩余变更', text: paths.join('\n') },
            ],
          },
        },
        version(result),
        now,
      )
    })
  }
}
