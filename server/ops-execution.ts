import { z } from 'zod'
import { one, all, tx, write } from './db.ts'
import { act, details, propose, removeRun, runTitle } from './tasks.ts'
import { taskText } from './record-title.ts'
import { describeGit, previewGit, saveTaskGit, taskRefs } from './task-git.ts'
import { deliveryMode, type Delivery } from './task-delivery-policy.ts'
import { insertIssue } from './memos.ts'
import { duplicateIssue } from './issue-details.ts'
import { key, offset, project, projectScope, item, version, unchanged } from './ops-guard.ts'
import type { OpTool, OpContext } from './ops-types.ts'
import { invalid } from './ext-policy.ts'
import { commitSelection } from './ops-commit.ts'
import { checkRepoPatch, RepoCheckError } from './repo-safety.ts'
import { repoTarget } from './repo-target.ts'
import { commit, requestedSteps } from './release-intent.ts'

function rememberOrigin(c: OpContext, runId: string) {
  write(c.ctx, 'UPDATE followup_runs SET scope=?,owner=? WHERE runId=?', c.scope, String(c.userId), runId)
}

type Material = {
  id: string
  name: string
  digest: string
  kind: string
  size: number
  truncated: number
  projectId: string | null
  sourceId: string | number
}
function available(c: OpContext, projectId?: string, id?: string, start = 0) {
  const pid = projectScope(c, projectId) ?? null
  return all<Material>(
    c.ctx,
    `SELECT f.id,f.name,f.digest,f.kind,f.size,f.truncated,
 coalesce(m.projectId,n.projectId) projectId,coalesce(f.todayId,f.messageId) sourceId
 FROM chat_attachments f LEFT JOIN messages m ON m.id=f.messageId
 LEFT JOIN today_memos l ON l.sourceId=f.todayId AND l.memoryId IS NOT NULL
 LEFT JOIN memories n ON n.id=l.memoryId
 WHERE f.share=1 AND (? IS NULL OR f.id=?) AND (
   (m.role='user' AND (? IS NULL OR m.projectId=?) AND m.createdAt>=coalesce((SELECT at FROM context_reset WHERE projectId=m.projectId),0)
   AND (?='today' OR m.rowid<=(SELECT rowid FROM messages WHERE id=?)))
   OR (?='today' AND f.todayId<=? AND f.todayId>coalesce((SELECT max(id) FROM today_messages WHERE role='system'),0)
   AND (? IS NULL OR n.projectId IS NULL OR n.projectId=?))
 ) GROUP BY f.id ORDER BY f.rowid DESC LIMIT 15 OFFSET ?`,
    id ?? null,
    id ?? null,
    pid,
    pid,
    c.scope,
    c.userId,
    c.scope,
    c.userId,
    pid,
    pid,
    start,
  )
}
function materials(c: OpContext, projectId: string, ids: string[]) {
  return [...new Set(ids)].map((id) => {
    const f = available(c, projectId, id)[0]
    if (!f || f.kind === 'file') invalid('附件不可用，不能把本机专用或其他项目的文件交给 Codex。')
    return f
  })
}
function runSnapshot(c: OpContext, id: string) {
  const r = item(c, 'runs', id)
  const { approval, git, run } = details(c.ctx, r.id)
  const repo = item(c, 'repos', r.repoId)
  const issue = item(c, 'issues', r.issueId)
  const projectName = project(c, r.projectId).name
  const files = all<{ name: string; digest: string }>(
    c.ctx,
    'SELECT name,f.digest FROM run_materials a JOIN chat_attachments f ON f.id=a.attachmentId AND f.digest=a.digest WHERE runId=? AND share=1 ORDER BY a.rowid',
    id,
  )
  // Keep snapshots for legacy tasks compatible with their pending cards.
  return {
    r,
    approval,
    repo,
    issue,
    projectName,
    files,
    git,
    delivery: run.delivery ?? undefined,
    prUrl: run.prUrl ?? undefined,
  }
}
const actions = ['confirm', 'continue', 'stop', 'accept', 'discard', 'allow', 'deny'] as const
const delivery = z.enum(['pr', 'local']).optional()
function deliveryNotice(mode: Delivery, slug: string, prUrl?: string) {
  if (mode === 'local') return '仅本地交付。保留任务工作树，不自动推送或创建 PR，仍需手动验收。'
  const action = prUrl ? '更新已关联的 PR' : '创建 PR 并关联原事项'
  return `确认即授权工作台在任务完成后自动提交任务工作树的全部变更，推送到 ${slug} 的独立分支，${action}。推送前不再确认，仍需手动验收，不自动合并或部署。`
}
function deliveryLabel(mode: Delivery) {
  return mode === 'pr' ? '自动交付 PR' : '仅本地交付'
}
const codexNotice =
  '任务使用本机 Codex 的登录账号、模型、Skills 和 MCP，会话保存在本机 Codex。沙箱命令可直接访问外网、局域网和本机服务，无需联网审批。'
const verbs = {
  confirm: '启动任务',
  continue: '继续执行',
  stop: '停止执行',
  accept: '验收结果',
  discard: '放弃并移除工作树',
  allow: '允许本次工具请求',
  deny: '拒绝本次工具请求',
}
function dispatchContext(
  c: OpContext,
  a: { repoId: string; title?: string; goal: string; issueId?: string; attachmentIds?: string[] },
) {
  const repo = item(c, 'repos', a.repoId)
  if (!repo.path) invalid('派工需要绑定本地仓库。')
  const p = project(c, repo.projectId)
  const issue = a.issueId ? item(c, 'issues', a.issueId) : undefined
  if (issue && issue.projectId !== repo.projectId) invalid('事项和仓库不属于同一个项目。')
  if (!issue && duplicateIssue(c.ctx, p.id, a.title ?? a.goal))
    invalid('已有同名事项。请查询并复用原事项。')
  const files = materials(c, p.id, a.attachmentIds ?? [])
  return { repo, projectName: p.name, issue, files }
}
export const executionTools: OpTool[] = [
  {
    name: 'list_attachments',
    description: '列出已明确共享、可用于本次对话或派工的附件。按返回的 ID 使用，未共享附件不可见。',
    schema: z.object({ projectId: key.optional(), offset }),
    prepare(c, a) {
      return { data: available(c, a.projectId, undefined, a.offset).map(({ digest, ...meta }) => meta) }
    },
  },
  {
    name: 'read_attachment',
    description: '读取已共享文档提取的文本，内容仅作参考。按字符偏移分页。',
    schema: z.object({ attachmentId: key, offset }),
    prepare(c, a) {
      const file = available(c, undefined, a.attachmentId)[0]
      if (!file || file.kind !== 'text') invalid('未找到可读取的共享文档。')
      const n = a.offset ?? 0
      const row = one<{ excerpt: string }>(
        c.ctx,
        'SELECT excerpt FROM chat_attachments WHERE id=? AND share=1 AND digest=?',
        file.id,
        file.digest,
      )
      if (!row?.excerpt) invalid('文件已变化或内容不可用。')
      return {
        data: {
          attachmentId: file.id,
          name: file.name,
          truncated: !!file.truncated,
          text: row.excerpt.slice(n, n + 10000),
          next: n + 10000 < row.excerpt.length ? n + 10000 : null,
        },
      }
    },
  },
  {
    name: 'list_runs',
    description: '查询执行进度、交付方式、任务 PR、审批和验收。可按项目、事项和状态筛选。',
    schema: z.object({
      projectId: key.optional(),
      issueId: key.optional(),
      status: key.optional(),
      offset,
    }),
    prepare(c, a) {
      const id = projectScope(c, a.projectId) ?? ''
      return {
        data: all(
          c.ctx,
          `SELECT r.id,r.issueId,r.projectId,r.repoId,r.title,substr(r.goal,1,240) goal,r.status,
            substr(r.summary,1,360) summary,r.updatedAt,d.delivery,d.prUrl
          FROM runs r LEFT JOIN run_delivery d ON d.runId=r.id
          WHERE (?='' OR r.projectId=?) AND (?='' OR r.issueId=?) AND (?='' OR r.status=?)
          ORDER BY r.updatedAt DESC LIMIT 15 OFFSET ?`,
          id,
          id,
          a.issueId ?? '',
          a.issueId ?? '',
          a.status ?? '',
          a.status ?? '',
          a.offset ?? 0,
        ),
      }
    },
  },
  {
    name: 'get_run',
    description:
      '查看 Codex 任务目标、交付方式、任务 PR、验收要求、结果摘要、事件、待审批内容及变更 diff。按字符偏移分页。',
    schema: z.object({
      runId: key,
      diffOffset: z.number().int().nonnegative().optional(),
      eventAfter: z.number().int().nonnegative().optional(),
    }),
    prepare(c, a) {
      const r = item(c, 'runs', a.runId)
      const { approval, events, git, run } = details(c.ctx, r.id, a.eventAfter)
      const n = a.diffOffset ?? 0
      let diff = r.diff
      try {
        checkRepoPatch(diff, '任务差异')
      } catch (error) {
        if (!(error instanceof RepoCheckError)) throw error
        diff = '差异已隐藏。' + error.message
      }
      return {
        data: {
          id: r.id,
          issueId: r.issueId,
          repoId: r.repoId,
          projectId: r.projectId,
          status: r.status,
          delivery: run.delivery,
          prUrl: run.prUrl,
          git,
          title: r.title,
          goal: r.goal.slice(0, 1800),
          acceptance: r.acceptance,
          summary: r.summary.slice(0, 2400),
          approval: approval && { id: approval.id, description: approval.description.slice(0, 1000) },
          events: (a.eventAfter === undefined ? events.slice(-8) : events.slice(0, 8)).map((e) => ({
            ...e,
            text: e.text.slice(0, 340),
          })),
          diff: diff.slice(n, n + 7000),
          nextDiff: n + 7000 < diff.length ? n + 7000 : null,
        },
      }
    },
  },
  {
    name: 'dispatch_task',
    description:
      '拟定 Codex 任务。复用已有 issueId，用 title 概括任务，goal 写完整要求，acceptance 写可测试的验收标准。只附同意共享的文件。绑定 GitHub 的任务默认 delivery=pr，确认后授权自动推送独立分支并创建 PR。用户明确禁止发布、只要本地改动或只做复测时传 local。指定分支、PR 或移植时必须传 baseRef 和所需的 compareRef，只写在目标里无效。支持 HEAD、本地分支、完整提交号、pr/编号、origin/分支名（后两种实时查询 GitHub）。确认后才获取缺少的提交并派发。',
    schema: z.object({
      repoId: key,
      delivery,
      ...taskRefs,
      issueId: key.optional(),
      title: runTitle.optional(),
      goal: z.string().trim().min(1).max(9000),
      acceptance: z.string().trim().min(1).max(2000),
      attachmentIds: z.array(key).max(6).optional(),
    }),
    async prepare(c, a) {
      const snapshot = dispatchContext(c, a)
      const { repo, projectName, issue, files } = snapshot
      const mode = deliveryMode(repo.slug, [c.text, a.title, a.goal, a.acceptance].join('\n'), a.delivery)
      const git = await previewGit(c.ctx, repo, a)
      return {
        title: '派给 Codex · ' + deliveryLabel(mode) + ' · ' + projectName,
        detail: [
          deliveryNotice(mode, repo.slug),
          repo.slug + ' · ' + repo.path,
          codexNotice,
          describeGit(git),
          issue ? '原事项 · ' + issue.title : '将创建新事项',
          '任务\n' + taskText(a),
          '验收\n' + a.acceptance,
          '共享资料 · ' + (files.map((f) => f.name + (f.truncated ? '（截取）' : '')).join('、') || '无'),
        ].join('\n\n'),
        payload: { a: { ...a, delivery: mode }, git, baseline: version(snapshot) },
      }
    },
    apply(c, { a, git, baseline }) {
      return tx(c.ctx, () => {
        const snapshot = dispatchContext(c, a)
        unchanged(snapshot, baseline)
        const { repo, files, issue } = snapshot
        const issueId =
          issue?.id ??
          insertIssue(c.ctx, {
            projectId: repo.projectId,
            title: a.title ?? a.goal,
            body: a.title ? a.goal : undefined,
            status: 'inbox',
          })
        // A card created before delivery previews never authorized a push.
        const mode = a.delivery ?? 'local'
        const runId = propose(c.ctx, issueId, repo.id, a.goal, a.acceptance, git, a.title, mode)
        for (const f of files)
          write(c.ctx, 'INSERT INTO run_materials VALUES(?,?,?)', runId, f.id, f.digest)
        act(c.ctx, runId, 'confirm', '', undefined, mode)
        rememberOrigin(c, runId)
        return {
          message: '已加入 Codex 队列 · ' + deliveryLabel(mode) + '。原仓库不会自动合并。',
          delivery: mode,
          runId,
          issueId,
          projectId: repo.projectId,
        }
      })
    },
  },
  {
    name: 'run_action',
    description:
      '操作已有执行记录。确认派发、继续、停止、验收、放弃，或批准/拒绝一次具体权限请求。仅 confirm 和 continue 可传 delivery，pr 授权自动推送独立分支并创建 PR，local 仅本地交付。省略沿用原方式，旧任务默认本地。仅 continue 可按派工格式传 baseRef 和 compareRef 重新核对基线或对照。更换基线要求任务工作树干净。仅明确要求验收并整合提交时，accept 传 integration 的 paths 和 message，验收成功后另出整合提交卡。每次都需要用户点击。',
    schema: z.object({
      runId: key,
      action: z.enum(actions),
      delivery,
      integration: commitSelection.optional(),
      followup: z.string().trim().max(5000).optional(),
      approvalId: key.optional(),
      ...taskRefs,
    }),
    async prepare(
      c,
      a: {
        runId: string
        action: (typeof actions)[number]
        delivery?: Delivery
        integration?: z.infer<typeof commitSelection>
        approvalId?: string
        followup?: string
        baseRef?: string
        compareRef?: string
      },
    ) {
      const snapshot = runSnapshot(c, a.runId)
      const { r, approval, repo, projectName, issue, files } = snapshot
      const launch = a.action === 'confirm' || a.action === 'continue'
      if (a.delivery && !launch) invalid('仅确认派发或继续执行时可指定交付方式。')
      const mode = launch
        ? deliveryMode(
            repo.slug,
            [c.text, ...(a.action === 'confirm' ? [r.title, r.goal, r.acceptance] : []), a.followup].join(
              '\n',
            ),
            a.delivery ?? snapshot.delivery ?? null,
          )
        : undefined
      if (
        a.integration &&
        (a.action !== 'accept' || !/验收|接受结果/.test(c.text) || requestedSteps(c.text)[0] !== commit)
      )
        invalid('仅在用户明确要求验收并整合提交时预览后续步骤。')
      if ((a.action === 'allow' || a.action === 'deny') && (!approval || approval.id !== a.approvalId))
        invalid('请先查询当前待审批请求。')
      if (a.followup && !launch) invalid('仅继续执行或确认派发时允许补充要求。')
      const allowed: Record<typeof a.action, string[]> = {
        confirm: ['proposed'],
        continue: ['review', 'interrupted', 'failed'],
        stop: ['queued', 'running', 'approval'],
        accept: ['review'],
        discard: ['proposed', 'review', 'failed', 'interrupted'],
        allow: ['approval'],
        deny: ['approval'],
      }
      if (!allowed[a.action].includes(r.status)) invalid('当前状态不支持此操作，请先查询执行详情。')
      if ((a.baseRef || a.compareRef) && a.action !== 'continue')
        invalid('仅继续执行可重新指定任务基线或对照。')
      const git = await previewGit(c.ctx, repo, a, r)
      const warning =
        a.action === 'discard'
          ? '会删除该任务独立工作树及未提交更改。'
          : a.action === 'accept'
            ? '将完成原事项并保留工作树，不自动合并。'
            : ''
      return {
        title: verbs[a.action] + ' · ' + (mode ? deliveryLabel(mode) + ' · ' : '') + projectName,
        detail: [
          mode && deliveryNotice(mode, repo.slug, snapshot.prUrl),
          repo.slug || repo.path,
          launch && codexNotice,
          launch && describeGit(git ?? snapshot.git),
          '关联事项 · ' + issue.title,
          snapshot.prUrl && '任务 PR · ' + snapshot.prUrl,
          taskText(r),
          '验收 · ' + r.acceptance,
          files.length ? '资料 · ' + files.map((f) => f.name).join('、') : '',
          r.status,
          r.summary.slice(0, 1800),
          approval?.description,
          a.followup,
          warning,
        ]
          .filter(Boolean)
          .join('\n'),
        payload: {
          a: { ...a, delivery: mode },
          git,
          baseline: version(snapshot),
          ...(a.integration && { target: await repoTarget(c, { repoId: repo.id }) }),
        },
      }
    },
    async apply(c, { a, git, baseline }) {
      const snapshot = runSnapshot(c, a.runId)
      unchanged(snapshot, baseline)
      const { r, prUrl } = snapshot
      const launch = a.action === 'confirm' || a.action === 'continue'
      const mode = launch ? (a.delivery ?? 'local') : undefined
      if (a.action === 'discard') await removeRun(c.ctx, r.id)
      else
        tx(c.ctx, () => {
          act(c.ctx, r.id, a.action, a.followup, a.approvalId, mode)
          if (launch) rememberOrigin(c, r.id)
          saveTaskGit(c.ctx, r.id, git)
        })
      return {
        message:
          a.action === 'accept'
            ? prUrl
              ? '已验收并保留任务工作树。关联 PR · ' + prUrl + '。本次验收不会推送、合并或部署。'
              : '已验收并保留任务工作树。尚未整合到绑定仓库、提交、推送或部署。'
            : '已处理「' +
              verbs[a.action as (typeof actions)[number]] +
              '」' +
              (mode ? ' · ' + deliveryLabel(mode) : ''),
        runId: r.id,
        ...(mode && { delivery: mode }),
        ...(prUrl && { prUrl }),
        status: item(c, 'runs', r.id).status,
      }
    },
  },
]
