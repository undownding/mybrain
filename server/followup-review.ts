import type { Space } from './contracts.ts'
import { all, one, settings, tx, write } from './db.ts'
import { chat, connected } from './agent.ts'
import type { DreamModel } from './evidence-memory.ts'
import { assess } from './followup-assess.ts'
import { gather, type Evidence, type Review, type Target } from './followup-evidence.ts'
import { publishFinding, type Finding } from './followups.ts'
import { version } from './ops-guard.ts'
import { WEEK } from './evidence-github.ts'

// Editing the deadline or moving an item on the board changes its concurrency
// token. It does not change what the reviewer sees, or justify another call.
function reviewKey(input: Evidence, model: string | null) {
  const semantic = (t: Target) => (t.kind === 'issue' ? { ...t, version: undefined } : t)
  return version([
    model,
    { ...input, issue: input.issue && semantic(input.issue), targets: input.targets.map(semantic) },
  ])
}

// The checks table holds opaque source IDs and versions. Never persist
// prompts or raw model responses. A crashed check is retried on restart.
export async function reviewFollowups(ctx: Space, now = Date.now(), model?: DreamModel) {
  const due = all<Review>(
    ctx,
    `SELECT * FROM followup_checks c WHERE nextAt<=? AND NOT EXISTS(
      SELECT 1 FROM followup_cards f JOIN followup_muted m USING(projectId,subject) WHERE f.source=c.source
    ) ORDER BY nextAt,createdAt LIMIT 12`,
    now,
  )
  for (const job of due) {
    const current = () => {
      const saved = one<Review>(ctx, 'SELECT * FROM followup_checks WHERE source=?', job.source)
      return saved && version(saved) === version(job)
    }
    if (!current()) continue
    const input = gather(ctx, job, now)
    const evaluate = model ?? (connected(ctx) ? chat : undefined)
    const modelName = settings(ctx).model
    const fingerprint = input ? reviewKey(input, evaluate ? modelName : null) : ''
    if (!input || job.fingerprint === fingerprint) {
      tx(ctx, () => {
        if (!current()) return
        if (job.progressId && now - job.createdAt > WEEK) {
          write(ctx, 'DELETE FROM followup_checks WHERE source=?', job.source)
          return
        }
        if (!input) write(ctx, 'DELETE FROM followup_cards WHERE source=? AND dismissed=0', job.source)
        else {
          const id = one<{ issueId: string | null }>(
            ctx,
            'SELECT issueId FROM followup_cards WHERE source=?',
            job.source,
          )?.issueId
          const issue = input.issue ?? input.targets.find((t) => t.kind === 'issue' && t.id === id)
          if (issue && issue.id === id)
            write(
              ctx,
              `UPDATE followup_cards SET
            payload=json_set(payload,'$.issueUpdatedAt',?),revision=revision+1
            WHERE source=? AND issueId=? AND json_extract(payload,'$.issueUpdatedAt')<>?`,
              issue.version,
              job.source,
              id,
              issue.version,
            )
        }
        write(
          ctx,
          'UPDATE followup_checks SET nextAt=?,fingerprint=? WHERE source=?',
          now + 900_000,
          fingerprint,
          job.source,
        )
      })
      continue
    }
    let finding: Finding | undefined
    let retry = false
    try {
      finding = await assess(ctx, job, input, evaluate, modelName)
    } catch {
      retry = job.attempts < 3
      // A failed language-model request never proves a semantic link.
      finding = await assess(ctx, job, input)
    }
    tx(ctx, () => {
      if (!current()) return
      // The original memory, evidence, repo, settings and opt-in may all
      // change while awaiting the model, including off-then-on transitions.
      if (
        version(gather(ctx, job, now) ?? null) !== version(input) ||
        settings(ctx).model !== modelName ||
        (evaluate && !model && !connected(ctx))
      )
        return
      if (finding) {
        const { kind, subject, content } = finding
        const key = version([
          job.source,
          job.progressVersion,
          kind,
          subject,
          content.memories,
          finding.requirements,
        ])
        publishFinding(ctx, finding, key, now)
      } else write(ctx, 'DELETE FROM followup_cards WHERE source=? AND dismissed=0', job.source)
      write(
        ctx,
        'UPDATE followup_checks SET nextAt=?,attempts=?,fingerprint=? WHERE source=?',
        now + (retry ? 60_000 * 4 ** job.attempts : 900_000),
        retry ? job.attempts + 1 : 0,
        retry ? '' : fingerprint,
        job.source,
      )
    })
  }
}
