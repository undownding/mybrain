import { dreamPreferences } from './intervention-preferences.ts'
import type { Space, Project, Issue, Message, Settings } from './contracts.ts'
import { all, one, secret, settings, tx, write } from './db.ts'
import { collectPulls, DAY, ghStatus, WEEK, type Fetcher, type Snapshot } from './evidence-github.ts'
import { evidenceText, explicitURLs, findMatch, type Link } from './evidence-match.ts'
import { dream, prepareDream, stableId, type DreamModel } from './evidence-memory.ts'
import { discoverNightly } from './discovery.ts'
import { importCodexProgress } from './codex-sessions.ts'
import { deliver } from './evidence-push.ts'
import { observeSyncedPulls } from './followup-pulls.ts'

export { pushKey, subscribe } from './evidence-push.ts'
export { recall, forgetDerived } from './evidence-memory.ts'

type Hooks = { fetcher?: Fetcher; model?: DreamModel; send?: Parameters<typeof deliver>[4] }
type Cursor = { slug: string; lastComplete: number; attempted: number; error: string }

function ensure(ctx: Space) {
  prepareDream(ctx)
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS pr_cursors (
      slug TEXT PRIMARY KEY, lastComplete INTEGER NOT NULL DEFAULT 0, attempted INTEGER NOT NULL, error TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pr_features (
      slug TEXT, number INTEGER, branch TEXT NOT NULL, files TEXT NOT NULL, PRIMARY KEY(slug,number),
      FOREIGN KEY(slug,number) REFERENCES pulls ON DELETE CASCADE
    );
  `)
}

function snapshots(ctx: Space, slug: string) {
  const rows = all<Omit<Snapshot, 'files'> & { files: string }>(
    ctx,
    `
    SELECT p.*,coalesce(branch,'') branch,coalesce(files,'[]') files
    FROM pulls p LEFT JOIN pr_features USING(slug,number) WHERE p.slug=? ORDER BY updatedAt DESC`,
    slug,
  )
  return rows.map((p) => ({ ...p, files: JSON.parse(p.files) as string[] }))
}

function repositoryNames(ctx: Space, pid: string) {
  return all<{ slug: string }>(
    ctx,
    'SELECT DISTINCT slug FROM repos WHERE projectId=? ORDER BY slug',
    pid,
  ).map((r) => r.slug)
}

function linkedTo(ctx: Space, slug: string, projectId?: string) {
  const issues = all<Issue>(
    ctx,
    `SELECT DISTINCT i.*,b.body FROM issues i JOIN repos r ON r.projectId=i.projectId
    LEFT JOIN issue_bodies b ON b.issueId=i.id
    WHERE i.status<>'done' AND r.slug=? AND (? IS NULL OR i.projectId=?)`,
    slug,
    projectId ?? null,
    projectId ?? null,
  )
  const prefix = 'https://github.com/' + slug.toLowerCase() + '/pull/'
  const explicit = new Set(
    issues
      .flatMap(explicitURLs)
      .filter((u) => u.startsWith(prefix))
      .map((u) => Number(u.slice(prefix.length)))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  )
  return { explicit, paths: issues.some((i) => /[\w.-]+\/[\w./-]+\.\w+(?:\s|$)/.test(evidenceText(i))) }
}

async function refresh(ctx: Space, now: number, hooks: Hooks, projectId?: string) {
  const repos = all<{ slug: string }>(
    ctx,
    "SELECT DISTINCT slug FROM repos WHERE slug<>'' AND (? IS NULL OR projectId=?)",
    projectId ?? null,
    projectId ?? null,
  )
  if (!repos.length) return
  // Choose one identity per scan. Never mix pages from gh and a fallback
  // token after a denied request or an interrupted scan.
  const useCli = !hooks.fetcher && (await ghStatus()) === 'ready'
  const token = useCli ? undefined : secret(ctx, 'github')
  for (const { slug } of repos) {
    const previous = snapshots(ctx, slug)
    const cursor = one<Cursor>(ctx, 'SELECT * FROM pr_cursors WHERE slug=?', slug)
    write(
      ctx,
      `INSERT INTO pr_cursors(slug,attempted,error) VALUES(?,?,'正在同步')
      ON CONFLICT(slug) DO UPDATE SET attempted=excluded.attempted,error=excluded.error`,
      slug,
      now,
    )
    let result: Snapshot[] = [],
      error = ''
    if (!useCli && !token) error = '未连接 GitHub，请检查 gh 登录或配置只读令牌'
    else
      try {
        result = await collectPulls(slug, {
          now,
          token,
          useCli,
          previous,
          lastComplete: previous.length ? cursor?.lastComplete : undefined,
          ...linkedTo(ctx, slug, projectId),
          fetcher: hooks.fetcher,
        })
      } catch (e) {
        error = e instanceof Error ? e.message : 'GitHub 同步失败'
      }
    tx(ctx, () => {
      // An older request finishing late may not overwrite newer evidence.
      if (!one(ctx, 'SELECT 1 FROM pr_cursors WHERE slug=? AND attempted=?', slug, now)) return
      if (!one(ctx, 'SELECT 1 FROM repos WHERE slug=?', slug)) {
        write(ctx, 'DELETE FROM pr_cursors WHERE slug=?', slug)
        write(ctx, 'DELETE FROM pulls WHERE slug=?', slug)
        return
      }
      if (!useCli && token !== secret(ctx, 'github')) error = 'GitHub 授权已变更'
      if (error) {
        write(ctx, 'UPDATE pr_cursors SET error=? WHERE slug=?', error, slug)
        return
      }
      write(ctx, 'DELETE FROM pulls WHERE slug=?', slug)
      for (const p of result) {
        write(
          ctx,
          `INSERT INTO pulls(slug,number,title,url,body,state,updatedAt) VALUES(?,?,?,?,?,?,?)`,
          slug,
          p.number,
          p.title,
          p.url,
          p.body,
          p.state,
          p.updatedAt,
        )
        write(
          ctx,
          'INSERT INTO pr_features VALUES(?,?,?,?)',
          slug,
          p.number,
          p.branch,
          JSON.stringify(p.files),
        )
      }
      write(ctx, "UPDATE pr_cursors SET lastComplete=?,error='' WHERE slug=?", now, slug)
      observeSyncedPulls(ctx, slug, result, now, projectId)
    })
  }
}

function clock(timezone: string) {
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (time: number) => {
    const stamp = format.format(time)
    const date = stamp.slice(0, 10)
    const day = Date.parse(date) / DAY
    return {
      stamp,
      date,
      day,
      weekend: [0, 6].includes(new Date(date).getUTCDay()),
      minute: Number(stamp.slice(-5, -3)) * 60 + Number(stamp.slice(-2)),
    }
  }
}

function projectEvidence(ctx: Space, projectId: string, now: number) {
  const names = repositoryNames(ctx, projectId)
  const errors: string[] = []
  if (!names.length || names.some((n) => !n)) errors.push('未绑定完整的 GitHub 仓库')
  const pulls = names.flatMap((slug) => {
    const cursor = one<Cursor>(ctx, 'SELECT * FROM pr_cursors WHERE slug=?', slug)
    if (cursor?.error || !cursor?.lastComplete || cursor.lastComplete < now - 2 * 3_600_000)
      errors.push(slug + ' ' + (cursor?.error || '尚未完成同步'))
    return snapshots(ctx, slug)
  })
  return { names, pulls, errors }
}

function suggestion(
  ctx: Space,
  issue: Issue,
  data: ReturnType<typeof projectEvidence>,
  now: number,
  local: ReturnType<typeof clock>,
  nextDay: boolean,
) {
  const age = local(now).day - local(issue.createdAt).day + Number(nextDay)
  const checked = local(now).stamp
  const { names, pulls, errors } = data
  const source = issue.sourceId
    ? one<Message>(
        ctx,
        'SELECT * FROM messages WHERE id=? AND projectId=?',
        issue.sourceId,
        issue.projectId,
      )
    : null
  const origin = source
    ? '原话「' + source.text.slice(0, 300) + '」 · ' + local(source.createdAt).stamp
    : '事项「' + issue.title + '」 · ' + local(issue.createdAt).stamp
  const basic = (kind: string, detail: string) => ({ kind, detail, evidence: origin, relation: '' })
  if (issue.status === 'done' || (issue.snoozeUntil && issue.snoozeUntil > now)) return
  // An ignored, paused or already delivered handoff must not come back as
  // a second notification. A deadline remains an independent user request.
  const handled = one(
    ctx,
    `SELECT 1 FROM followup_cards WHERE issueId=? AND kind<>'integration'
    UNION ALL SELECT 1 FROM followup_muted WHERE subject='issue:'||?
    UNION ALL SELECT 1 FROM runs r JOIN followup_runs f ON f.runId=r.id
      WHERE r.issueId=? AND r.status IN ('interrupted','failed','approval','review')
        AND (f.reason='stopped' OR EXISTS(SELECT 1 FROM followup_muted WHERE subject='run:'||r.id))
        AND r.updatedAt=(SELECT max(updatedAt) FROM runs WHERE issueId=r.issueId)`,
    issue.id,
    issue.id,
    issue.id,
  )
  if (handled && !(issue.dueAt && issue.dueAt <= now + DAY)) return
  if (!handled && issue.status === 'review') return basic('review', '执行结果等待验收。')
  if (issue.dueAt && issue.dueAt <= now + DAY)
    return basic('due', '截止时间为 ' + local(issue.dueAt).stamp + '，请确认进度。')
  if (issue.status === 'blocked') return basic('blocked', '该事项已标为阻塞，是否需要协助？')
  if (issue.status === 'doing') {
    if (now - issue.updatedAt >= WEEK) return basic('stale', '这项工作已有七天没有更新，是否需要跟进？')
    return
  }
  if (age < 2) return
  const missing = explicitURLs(issue).some((url) => !pulls.some((p) => p.url.toLowerCase() === url))
  if (errors.length || missing) {
    const reason = [...errors, ...(missing ? ['已关联的 PR 不在核查范围内'] : [])].join('，')
    // Projects without GitHub can still get a purely local inactivity reminder.
    if (!names.filter(Boolean).length && now - issue.updatedAt >= WEEK)
      return basic('stale', '这项工作已有七天没有更新，是否需要跟进？')
    return basic('incomplete', '核查不完整，无法判断进度。' + reason + ' · ' + checked)
  }
  const links = all<Link>(
    ctx,
    `SELECT l.url,l.updatedAt,m.text decision FROM dream_links l
    LEFT JOIN memories m ON l.decisionId=m.id WHERE l.issueId=? AND l.projectId=?`,
    issue.id,
    issue.projectId,
  )
  const match = findMatch(issue, pulls, links, names.length)
  let evidence =
    origin +
    '\n截至 ' +
    checked +
    ' · ' +
    names.join('、') +
    ' · 近 7 天更新、所有未关闭和已关联的 PR，共 ' +
    pulls.length +
    ' 条'
  if (!match)
    return { kind: 'unmatched', detail: '暂未找到对应的修复 PR，今天要跟进吗？', evidence, relation: '' }
  const { pull, reason, decision, strong } = match
  // A completed check with no gap deliberately produced no card. Suppress
  // this one PR's generic "merged" notice, not every other kind of reminder.
  if (
    pull.state === 'merged' &&
    one(
      ctx,
      `SELECT 1 FROM followup_checks c JOIN followup_pulls f ON f.id=c.pullId
    WHERE f.issueId=? AND f.slug=? COLLATE NOCASE AND f.number=?`,
      issue.id,
      pull.slug,
      pull.number,
    )
  )
    return
  evidence += '\n' + reason + ' · ' + pull.slug + '#' + pull.number + ' ' + pull.title + ' · ' + pull.url
  const relation = [pull.url, pull.state, pull.updatedAt, decision].join('|')
  if (decision)
    return {
      kind: 'conflict',
      detail: '此 PR 可能与既有决策冲突，请核对。',
      evidence: evidence + '\n决策「' + decision + '」',
      relation,
    }
  if (!strong)
    return { kind: 'possible', detail: '找到疑似相关的 PR，请确认是否对应这个问题。', evidence, relation }
  if (pull.state === 'merged')
    return { kind: 'merged', detail: '关联 PR 已合并，请验收结果。', evidence, relation }
  if (pull.state === 'closed')
    return { kind: 'closed', detail: '关联 PR 已关闭，未合并。是否继续跟进？', evidence, relation }
  return { kind: 'open', detail: '关联 PR 仍在进行中。', evidence, relation }
}

function reconcile(ctx: Space, now: number, nextDay = false, projectId?: string) {
  const local = clock(settings(ctx).timezone)
  tx(ctx, () => {
    for (const { id } of all<Project>(
      ctx,
      'SELECT * FROM projects WHERE ? IS NULL OR id=?',
      projectId ?? null,
      projectId ?? null,
    )) {
      const data = projectEvidence(ctx, id, now)
      for (const issue of all<Issue>(
        ctx,
        'SELECT i.*,b.body FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id WHERE i.projectId=?',
        id,
      )) {
        const item = suggestion(ctx, issue, data, now, local, nextDay)
        const key = item
          ? stableId(
              JSON.stringify([issue.id, issue.updatedAt, issue.snoozeUntil, item.kind, item.relation]),
            )
          : ''
        write(
          ctx,
          "DELETE FROM suggestions WHERE issueId=? AND id<>? AND state<>'dismissed'",
          issue.id,
          key,
        )
        if (!item) continue
        write(
          ctx,
          `INSERT INTO suggestions(id,projectId,issueId,title,detail,evidence,createdAt,state,kind)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          detail=excluded.detail,evidence=excluded.evidence,
          state=CASE WHEN state='pending' THEN excluded.state ELSE state END`,
          key,
          id,
          issue.id,
          issue.title,
          item.detail,
          item.evidence,
          now,
          nextDay ? 'pending' : 'active',
          item.kind,
        )
      }
    }
  })
}

export async function sync(ctx: Space, now = Date.now(), hooks: Hooks = {}, projectId?: string) {
  ensure(ctx)
  await refresh(ctx, now, hooks, projectId)
  reconcile(ctx, now, false, projectId)
}

async function once(ctx: Space, day: string, kind: string, now: number, run: () => Promise<void>) {
  const id = 'evidence:' + day + ':' + kind
  if (
    !write(
      ctx,
      `INSERT INTO jobs(id,kind,state,at) VALUES(?,?,'running',?)
    ON CONFLICT(id) DO UPDATE SET state='running',at=excluded.at,error=NULL
    WHERE state='interrupted' OR (state<>'done' AND at < ?)`,
      id,
      'evidence.' + kind,
      now,
      now - 900_000,
    ).changes
  )
    return
  try {
    await run()
    write(ctx, "UPDATE jobs SET state='done' WHERE id=? AND at=?", id, now)
  } catch (error) {
    write(ctx, "UPDATE jobs SET state='failed',error='核查中断，稍后重试' WHERE id=? AND at=?", id, now)
    throw error
  }
}

async function nightly(ctx: Space, now: number, config: Settings, hooks: Hooks) {
  if (config.codexDiscovery)
    await discoverNightly(ctx, now).catch(() => console.warn('Codex 项目发现失败，已跳过本次导入'))
  if (config.codexSessions) await importCodexProgress(ctx, now)
  await consolidate(ctx, now, config, hooks)
  reconcile(ctx, now, true)
}

// An explicit local pass must not opt the user into future collection, use
// the model or mark the scheduled night/morning jobs complete.
export async function manualDream(ctx: Space, now = Date.now()) {
  ensure(ctx)
  const result = await importCodexProgress(ctx, now, 'once')
  await consolidate(ctx, now, { ...settings(ctx), dream: false }, {})
  reconcile(ctx, now)
  return result
}

async function consolidate(ctx: Space, now: number, config: Settings, hooks: Hooks) {
  let model = hooks.model
  if (config.dream && !model) {
    const agent = await import('./agent.ts')
    if (agent.connected(ctx)) model = agent.chat
  }
  for (const project of all<Project>(ctx, 'SELECT * FROM projects')) {
    const data = projectEvidence(ctx, project.id, now)
    await dreamPreferences(ctx, project.id, now, config.dream ? model : undefined)
    await dream(ctx, project, data.errors.length ? [] : data.pulls, config, now, model)
  }
}

/** Daily keys use the configured wall clock. A late restart still populates
 * Today, but never delivers an out-of-window notification. */
export async function tick(ctx: Space, now = Date.now(), hooks: Hooks = {}) {
  ensure(ctx)
  const config = settings(ctx)
  const local = clock(config.timezone)
  const { date, minute, weekend, day } = local(now)
  const [h, m] = config.digestTime.split(':').map(Number)
  const digest = h * 60 + m
  if (minute >= digest - 10 && minute < digest)
    await once(ctx, date, 'preflight', now, () => refresh(ctx, now, hooks))
  if (minute >= digest) {
    await once(ctx, date, 'digest', now, async () => {
      await refresh(ctx, now, hooks)
      const yesterday = new Date((day - 1) * DAY).toISOString().slice(0, 10)
      await once(ctx, yesterday, 'dream', now, () => nightly(ctx, now, config, hooks))
      reconcile(ctx, now)
    })
    const end = Math.min(1440, digest + 180)
    if (
      minute < end &&
      (config.weekends || !weekend) &&
      one(ctx, "SELECT 1 FROM jobs WHERE id=? AND state='done'", 'evidence:' + date + ':digest')
    )
      await deliver(ctx, date, now, (end - minute) * 60, hooks.send)
  }
  if (minute >= 22 * 60 + 30) await once(ctx, date, 'sync', now, () => refresh(ctx, now, hooks))
  if (minute >= 23 * 60) await once(ctx, date, 'dream', now, () => nightly(ctx, now, config, hooks))
}
