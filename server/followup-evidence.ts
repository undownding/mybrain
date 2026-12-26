import type { Issue, Memory, Space } from './contracts.ts'
import { all, one, settings } from './db.ts'
import { hasCredential } from './chat-safety.ts'
import { explicitURLs, evidenceText } from './evidence-match.ts'
import { issueText } from './issue-details.ts'
import { enabledProject, evidenceSnippet, excerpt } from './followups.ts'
import { pullURL, type Watch } from './followup-pulls.ts'
import { WEEK } from './evidence-github.ts'

export type Review = {
  source: string
  projectId: string
  repoId: string
  pullId: string | null
  progressId: string | null
  progressVersion: number | null
  createdAt: number
  attempts: number
  fingerprint: string
  nextAt: number
}
export type Target = {
  id: string
  kind: 'issue' | 'note' | 'decision'
  title: string
  text: string
  version: number
  openTodos?: string[]
}
export type Evidence = {
  generation: string
  event: { kind: 'pull' | 'progress'; text: string; label: string; url?: string }
  issue?: Target
  targets: Target[]
  decisions: Target[]
  requirements: string[]
  results: string[]
}
export function normalized(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]/gu, '')
}

// Bound recall *before* sending anything to a model. Common verbs are not a
// project-specific link. A match here only admits an item for consideration.
function overlap(left: string, right: string) {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(
        /已经?|测试|完成|修复|功能|问题|项目|需要|确认|验证|支持|通过|实现|使用|更新|调整|禁止|启用|本次|新增/g,
        ' ',
      )
  const haystack = clean(right)
  let score = 0
  for (const word of new Set(clean(left).match(/[a-z0-9_./-]{3,}|[\p{Script=Han}]{2,}/gu) ?? [])) {
    if (word.length <= 2) {
      if (haystack.includes(word)) score++
      continue
    }
    if (haystack.includes(word)) {
      score += word.length
      continue
    }
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 0; i < word.length - 1; i++) if (haystack.includes(word.slice(i, i + 2))) score++
    }
  }
  return score
}

function shortlist(items: Target[], text: string) {
  return items
    .map((target) => ({ target, score: overlap(target.text, text) }))
    .filter((i) => i.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((i) => i.target)
}

function notes(ctx: Space, row: Review, kind: 'note' | 'decision', related: string) {
  const items = all<Memory>(
    ctx,
    `SELECT m.id,m.version,m.text FROM memories m WHERE projectId=? AND kind=?
    AND createdAt<=? AND (?='decision' OR NOT EXISTS(SELECT 1 FROM issues i WHERE i.sourceId=m.sourceId))
    AND NOT EXISTS(SELECT 1 FROM followup_muted f WHERE f.subject='memory:'||m.id)
    ORDER BY m.pinned DESC,m.updatedAt DESC LIMIT 60`,
    row.projectId,
    kind,
    row.createdAt,
    kind,
  )
  return shortlist(
    items
      .filter((m) => !hasCredential(m.text))
      .map((m) => ({
        id: m.id,
        kind,
        version: m.version,
        title: evidenceSnippet(m.text, 80),
        text: evidenceSnippet(m.text, 400),
      })),
    related,
  )
}

type Candidate = Issue & { openTodos: string; lastRepo: string | null }
function issueTarget(issue: Candidate): Target {
  const openTodos = (JSON.parse(issue.openTodos) as string[])
    .map((t) => evidenceSnippet(t, 120))
    .filter(Boolean)
  const text = [evidenceSnippet(evidenceText(issue), 380), ...openTodos].filter(Boolean).join('；')
  return {
    id: issue.id,
    kind: 'issue',
    version: issue.updatedAt,
    title: excerpt(issue.title, 120),
    text: excerpt(text, 600),
    openTodos,
  }
}
function activeIssues(ctx: Space, row: Review, now: number) {
  return all<Candidate>(
    ctx,
    `SELECT i.*,b.body,
    (SELECT repoId FROM runs WHERE issueId=i.id AND status<>'discarded' ORDER BY updatedAt DESC LIMIT 1) lastRepo,
    (SELECT json_group_array(title) FROM (SELECT title FROM issue_todos
      WHERE issueId=i.id AND done=0 ORDER BY position LIMIT 5)) openTodos
    FROM issues i LEFT JOIN issue_bodies b ON b.issueId=i.id
    WHERE i.projectId=? AND i.status<>'done' AND (i.snoozeUntil IS NULL OR i.snoozeUntil<=?)
    AND NOT EXISTS(SELECT 1 FROM followup_muted f WHERE f.subject='issue:'||i.id)
    AND NOT EXISTS(SELECT 1 FROM runs r LEFT JOIN followup_runs f ON r.id=f.runId WHERE r.issueId=i.id
      AND (r.status IN ('queued','running','approval','review') OR
        (f.reason='stopped' AND r.updatedAt=(SELECT max(updatedAt) FROM runs WHERE issueId=i.id))))
    AND (i.id=(SELECT issueId FROM followup_pulls WHERE id=?) OR (? IS NULL AND i.createdAt<=?))
    ORDER BY i.updatedAt DESC LIMIT 60`,
    row.projectId,
    now,
    row.pullId,
    row.pullId,
    row.createdAt,
  ).filter((i) => !hasCredential(evidenceText(i)))
}

const success = /通过|已验证|已验收|验收完成|复测成功|测试成功|\b(?:passed|verified)\b|\[x\]/i
const uncertain =
  /(?:未|不|没有|待)(?:能|经|全部)?(?:通过|验证|验收|复测|覆盖|测试|执行)|尚未|失败|无法|(?:not|never)\s+(?:passed|verified)|failed/i
function checkText(text: string) {
  return normalized(
    text
      .replace(
        /^(?:合并后|验收(?:条件|标准)?|复测|测试|需要|验证|检查|确认|补测|覆盖|请|重新|回归|verify\b|test\b|[:：\s])+/iu,
        '',
      )
      .replace(/(?:场景|用例|通过|成功|测试|验证|复测|[。.])+$/u, ''),
  )
}

function acceptance(ctx: Space, issue: Issue, pr: Watch) {
  const { todos } = issueText(ctx, issue.id)
  const runs = all<{ acceptance: string; summary: string }>(
    ctx,
    `SELECT acceptance,summary FROM runs
    WHERE issueId=? AND repoId=? AND status IN ('failed','review','accepted') ORDER BY updatedAt DESC LIMIT 5`,
    issue.id,
    pr.repoId,
  )
  const body = evidenceSnippet(evidenceText(issue), 10500)
  const tests = todos.length
    ? todos.filter((t) => !t.done).map((t) => t.title)
    : [
        ...body
          .split(/[，,。\n；;]/)
          .filter(
            (s) => /验收|验证|检查|复测|测试|补测|回归|覆盖|verify|test/i.test(s) && !success.test(s),
          ),
        ...runs.map((r) => r.acceptance),
      ]
  const results = [
    ...todos.filter((t) => t.done).map((t) => t.title + ' 已验收'),
    ...runs.map((r) => evidenceSnippet(r.summary, 4000)),
    pr.summary,
    body,
  ]
    .filter((s) => s && !hasCredential(s))
    .flatMap((s) => s.split(/[，,。\n；;]/))
    .map((s) => s.trim())
    .filter(Boolean)
  // An unchecked box can lag behind a test report. Any matching positive
  // record wins over an inference of missing evidence.
  const requirements = [
    ...new Set(tests.filter((t) => !hasCredential(t)).map((t) => evidenceSnippet(t, 200))),
  ]
    .filter((test) => {
      const key = checkText(test)
      if (
        key.length < 2 ||
        /^(?:一下|功能|基本功能|全部|所有|结果|正常|完成|符合预期|没有问题|all|it|ok)$/i.test(key)
      )
        return false
      return !results.some(
        (result) => success.test(result) && !uncertain.test(result) && normalized(result).includes(key),
      )
    })
    .slice(0, 10)
  return {
    requirements,
    results: results
      .filter((r) => success.test(r) || uncertain.test(r))
      .slice(0, 8)
      .map((r) => excerpt(r, 200)),
  }
}

export function gather(ctx: Space, row: Review, now: number): Evidence | undefined {
  const enabled = enabledProject(ctx, row.projectId)
  const repo = one<{ slug: string }>(
    ctx,
    'SELECT slug FROM repos WHERE id=? AND projectId=?',
    row.repoId,
    row.projectId,
  )
  if (!enabled || !repo) return
  const { generation } = enabled
  const candidates = activeIssues(ctx, row, now)
  if (row.pullId) {
    const pr = one<Watch>(
      ctx,
      `SELECT f.* FROM followup_pulls f JOIN repos r ON r.id=f.repoId AND r.slug=f.slug
      WHERE f.id=? AND f.projectId=? AND f.repoId=? AND f.state='merged' AND f.errors=0`,
      row.pullId,
      row.projectId,
      row.repoId,
    )
    const issue = candidates.find((i) => i.id === pr?.issueId)
    if (!pr || !issue || !explicitURLs(issue).includes(pullURL(pr).toLowerCase())) return
    const text = [pr.title, excerpt(pr.summary, 600)].filter(Boolean).join('\n')
    return {
      generation,
      event: { kind: 'pull', text, label: '#' + pr.number, url: pullURL(pr) },
      issue: issueTarget(issue),
      targets: [],
      decisions: notes(ctx, row, 'decision', text),
      ...acceptance(ctx, issue, pr),
    }
  }
  if (!row.progressId || !settings(ctx).codexSessions || now - row.createdAt > WEEK) return
  const progress = one<Memory>(
    ctx,
    `SELECT * FROM memories WHERE id=? AND projectId=? AND version=? AND kind='summary'
    AND NOT EXISTS(SELECT 1 FROM versions WHERE id=?)`,
    row.progressId,
    row.projectId,
    row.progressVersion,
    row.progressId,
  )
  if (!progress || hasCredential(progress.text)) return
  const parts = /^Codex · (会话 [^·\n]+) · (.+)$/u.exec(progress.text)
  if (!parts) return
  const text = evidenceSnippet(parts[2], 360)
  if (!text) return
  const label = parts[1]
  const related = candidates.filter((issue) => {
    const links = explicitURLs(issue)
    if (
      links.length &&
      (!repo.slug ||
        !links.some((url) => url.startsWith('https://github.com/' + repo.slug.toLowerCase() + '/pull/')))
    )
      return false
    return !issue.lastRepo || issue.lastRepo === row.repoId
  })
  const targets = shortlist([...related.map(issueTarget), ...notes(ctx, row, 'note', text)], text)
  const decisions = notes(ctx, row, 'decision', text)
  if (!targets.length && !decisions.length) return
  return {
    generation,
    event: { kind: 'progress', text, label },
    targets,
    decisions,
    requirements: [],
    results: [],
  }
}
