// No live workspace, credentials, model or network API. The UI reads the same
// SQLite file as the simulated worker through a separate database connection.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'vite'

const home = mkdtempSync(join(tmpdir(), 'mybrain-followups-'))
process.env.MYBRAIN_HOME = home
process.env.CODEX_HOME = join(home, 'codex')
delete process.env.MYBRAIN_ORIGIN
delete process.env.MYBRAIN_PASSKEY_RP_ID
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const { defaults, one, openSpace, saveSettings, setSecret, write } = await import('../server/db.ts')
const { insertIssue } = await import('../server/memos.ts')
const { publishFinding } = await import('../server/followups.ts')
const { runNextRepair } = await import('../server/repair-worker.ts')
const { repairSnapshot } = await import('../server/repair-policy.ts')
const { runNext, details } = await import('../server/tasks.ts')
const { chatTools, bindOperations, decide } = await import('../server/chat-tools.ts')
const { git, diffTree } = await import('../server/agent-git.ts')
const { publishTaskFollowups } = await import('../server/followup-tasks.ts')
const { checkIntegrations } = await import('../server/followup-integration.ts')
const { pollFollowupPulls } = await import('../server/followup-pulls.ts')
const { reviewFollowups } = await import('../server/followup-review.ts')
const { importCodexProgress } = await import('../server/codex-sessions.ts')
// Build current sources into this fixture, never into a running Web's dist.
async function fixtureApp() {
  const cwd = process.cwd()
  try {
    await build({
      root: join(import.meta.dirname, '..'),
      build: { outDir: join(home, 'dist'), emptyOutDir: false },
      logLevel: 'error',
    })
    process.chdir(home)
    return await buildApp(home)
  } catch (error) {
    rmSync(home, { recursive: true, force: true })
    throw error
  } finally {
    process.chdir(cwd)
  }
}
const app = await fixtureApp()
const auth = authDB(home)
const ctx = openSpace('work', home)
const projectId = randomUUID()
const repo = { id: randomUUID(), projectId, slug: 'demo/bookmarks', path: join(home, 'checkout') }
const errors: string[] = []
let browser: Browser | undefined

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function preview(page: Page, name: string) {
  const fold = button(page, '展开核对详情')
  const confirm = button(page, name)
  await fold.or(confirm).first().waitFor()
  if (await fold.isVisible()) await fold.click()
  await confirm.waitFor()
}
async function sync(page: Page) {
  const changed = page.waitForResponse((r) => r.url().endsWith('/api/work/today') && r.status() === 200)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await changed
}
async function visibleInLog(page: Page, selector: string) {
  // Playwright clicks auto-scroll. Assert that a user can already see the controls.
  await page.waitForFunction(
    (selector) => {
      const el = document.querySelector(selector)
      const log = el?.closest('.log')?.getBoundingClientRect()
      const box = el?.getBoundingClientRect()
      return !!(log && box && box.height && box.top >= log.top - 1 && box.bottom <= log.bottom + 1)
    },
    selector,
    { timeout: 3000 },
  )
}
async function capture(page: Page, name: string) {
  if (name !== 'failure') await page.locator('.toast').waitFor({ state: 'hidden' })
  const wide = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        '.followupCard,.followupActions,.followupReply,.followupLinks,.followupSettings,.repairModal,.repairForm,.repairReceipts,.repairControls',
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className),
  )
  assert.deepEqual(wide, [], name + ' 出现横向溢出')
  await page.screenshot({ path: 'test-results/followup-' + name + '.png', animations: 'disabled' })
}
async function retryQuotedDraft(page: Page) {
  const editor = page.getByLabel('今日消息', { exact: true })
  const text = await editor.inputValue()
  const hold = Promise.withResolvers<void>()
  const requests: { requestId: string; followupId: string; version: string; followupAction: string }[] = []
  const path = '**/api/work/chat'
  await page.route(path, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    requests.push(route.request().postDataJSON())
    if (requests.length === 2) await hold.promise
    await route.fulfill({ status: 503, json: { message: '测试发送失败 ' + requests.length } })
  })
  try {
    await editor.press('Enter')
    await page.getByRole('alert').filter({ hasText: '测试发送失败 1' }).waitFor()
    await page.locator('.followupReply').getByText('断线恢复用例').waitFor()
    assert.equal(await editor.inputValue(), text)
    await editor.press('Enter')
    await button(page, '停止生成').waitFor()
    await editor.fill('刚写的另一个问题')
    hold.resolve()
    await page.getByRole('alert').filter({ hasText: '测试发送失败 2' }).waitFor()
    await button(page, '停止生成').waitFor({ state: 'detached' })
    assert.equal(await editor.inputValue(), '刚写的另一个问题')
    assert.equal(await page.locator('.followupReply').count(), 0)
    assert.ok(requests[0].followupId && requests[0].version)
    assert.equal(requests[0].followupAction, 'continue')
    assert.deepEqual(requests[0], requests[1])
  } finally {
    hold.resolve()
    await page.unroute(path)
  }
  await editor.fill('')
  await button(page, '补充并继续').click()
  await editor.fill(text)
}
async function seed() {
  mkdirSync(repo.path)
  await git(repo.path, ['init', '-q', '-b', 'main', '--template='])
  await git(repo.path, ['config', 'user.name', 'Fixture'])
  await git(repo.path, ['config', 'user.email', 'local@example.org'])
  await git(repo.path, ['commit', '--allow-empty', '-m', 'base'])
  write(ctx, "INSERT INTO projects VALUES(?,'书签同步','','项目','#506bea',1,1)", projectId)
  write(ctx, 'INSERT INTO repos VALUES(?,?,?,?)', repo.id, projectId, repo.slug, repo.path)
  saveSettings(ctx, { ...defaults, codexSessions: true })
  const now = Date.now()
  const text = '让 Codex 补上书签断线重连的测试。'
  const user = Number(
    write(ctx, "INSERT INTO today_messages(role,text,createdAt) VALUES('user',?,?)", text, now)
      .lastInsertRowid,
  )
  const tools = chatTools(ctx, 'today', user, text, () => true)
  await tools.invoke('dispatch_task', {
    repoId: repo.id,
    title: '断线恢复用例',
    goal: '验证移动端重连',
    acceptance: '恢复网络后只同步一次。',
  })
  const answer = Number(
    write(
      ctx,
      "INSERT INTO today_messages(role,text,createdAt,replyTo) VALUES('assistant','已准备好任务，请确认。',?,?)",
      now,
      user,
    ).lastInsertRowid,
  )
  const [op] = bindOperations(ctx, 'today', user, answer)
  assert.equal(
    (await decide(ctx, { scope: 'today', id: op.id, decision: 'confirm' })).operation?.state,
    'applied',
  )
  return one<{ id: string }>(ctx, 'SELECT id FROM runs')!.id
}

async function discoveries() {
  const issueId = insertIssue(ctx, {
    projectId,
    title: '合并后复测离线书签',
    status: 'doing',
    prUrl: 'https://github.com/demo/bookmarks/pull/42',
    todos: [
      { id: randomUUID(), title: '断线重连', done: true },
      { id: randomUUID(), title: '离线重启', done: false },
    ],
  })
  insertIssue(ctx, { projectId, title: '收藏列表滚动恢复', status: 'todo' })
  write(
    ctx,
    "INSERT INTO memories VALUES(?,?,'禁止自动上传诊断日志',NULL,'decision',1,1,0,1)",
    randomUUID(),
    projectId,
  )
  const dir = join(home, 'codex', 'sessions', '2026', '12', '26')
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  for (const [id, message] of [
    ['scroll-37', '已修复收藏列表滚动恢复，移动端回归用例通过。'],
    ['logs-41', '已启用自动上传诊断日志。'],
  ]) {
    const timestamp = new Date(now).toISOString()
    const meta = { timestamp, type: 'session_meta', payload: { id, cwd: repo.path, source: 'cli' } }
    const turn = {
      timestamp,
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: message },
    }
    writeFileSync(
      join(dir, 'rollout-' + id + '.jsonl'),
      JSON.stringify(meta) + '\n' + JSON.stringify(turn) + '\n',
    )
  }
  assert.equal((await importCodexProgress(ctx, now)).imported >= 2, true)
  setSecret(ctx, 'github', 'synthetic')
  const start = Math.ceil(now / 86400_000) * 86400_000 + 7200_000
  for (const merged of [false, true]) {
    const at = start + (merged ? 900_000 : 0)
    await pollFollowupPulls(ctx, at, async () =>
      Response.json({
        number: 42,
        title: '书签断线恢复',
        state: merged ? 'closed' : 'open',
        merged_at: merged ? new Date(at).toISOString() : null,
        updated_at: new Date(at).toISOString(),
      }),
    )
  }
  await reviewFollowups(ctx, start + 900_000, async (_ctx, _model, _instructions, messages) => {
    const { event, targets, decisions } = JSON.parse(messages[0].text)
    if (event.kind === 'pull')
      return JSON.stringify({
        gaps: [{ requirement: '离线重启', step: '断网保存书签，强制退出并重开，检查书签仍在。' }],
      })
    if (event.text.includes('诊断日志'))
      return JSON.stringify({
        conflict: { id: decisions[0].id, quote: decisions[0].text, progressQuote: event.text },
      })
    return JSON.stringify({
      related: { id: targets[0].id, quote: targets[0].text, progressQuote: event.text },
    })
  })
  return issueId
}

async function repairs(page: Page, origin: string) {
  await page.setViewportSize({ width: 1280, height: 880 })
  await page.emulateMedia({ colorScheme: 'light' })
  const put = (path: string, text: string, dir = repo.path) => writeFileSync(join(dir, path), text)
  put('package.json', JSON.stringify({ name: 'bookmarks', scripts: { test: 'node --test' } }))
  put('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n")
  put('bookmark.js', 'module.exports = false\n')
  await git(repo.path, ['add', '--all'])
  await git(repo.path, ['commit', '-m', 'offline bookmarks'])
  const base = (await git(repo.path, ['rev-parse', 'HEAD'])).trim()
  await button(page, '白龙跟进').click()
  await page.getByRole('switch', { name: '开启本项目主动发现' }).click()
  await button(page, '配置仓库').click()
  await page.getByLabel('工作方式').selectOption('auto')
  await capture(page, 'repair-settings')
  await button(page, '授权自主修复').click()
  await button(page, '修改配置').waitFor()
  const send = async (text: string) => {
    const editor = page.getByLabel('项目消息', { exact: true })
    await editor.fill(text)
    await button(page, '发送').click()
    await page.getByText(text, { exact: true }).first().waitFor()
    await button(page, '停止生成').waitFor({ state: 'detached' })
  }
  await button(page, '对话').click()
  await send('离线重启后所有书签丢了')
  assert.equal(repairSnapshot(ctx).repairs[0]?.status, 'queued')
  // The worker's real toolchains have separate integration tests. Simulate
  // only the model and process output here to keep the UI suite portable.
  const requested = Promise.withResolvers<void>()
  const execution = runNextRepair(ctx, {
    turn: async (req, root) => {
      if (req.run.goal.includes('阶段一')) {
        req.progress({ threadId: randomUUID() })
        const decision = req.approve('只允许这轮测试模拟请求？')
        requested.resolve()
        if (!(await decision)) throw Error('审批未通过')
        put(
          'offline.test.js',
          "require('node:test')('offline',()=>require('node:assert')(require('./bookmark.js')))\n",
          root,
        )
      } else put('bookmark.js', 'module.exports = true\n', root)
      return { summary: '已修复离线重启后丢失书签的问题。' }
    },
    prepare: async (_c, _r, _base, _policy, _signal, save) => ({
      check: async (tree, phase, command) => {
        const fail = phase === 'reproduction'
        const result = {
          code: fail ? 1 : 0,
          output: fail
            ? '✖ offline\nAssertionError [ERR_ASSERTION]\nℹ fail 1'
            : phase === 'baseline'
              ? 'ℹ pass 0'
              : 'ℹ pass 1',
        }
        save({ tree, phase, command, elapsed: 223, ...result })
        return result
      },
      dispose: async () => {},
    }),
  })
  try {
    await Promise.race([requested.promise, execution])
    assert.equal(repairSnapshot(ctx).repairs[0].status, 'approval')
    await sync(page)
    await button(page, '查看审批').click()
    await page.getByRole('dialog').getByText('只允许这轮测试模拟请求？', { exact: true }).last().waitFor()
    await capture(page, 'repair-approval')
    await button(page, '允许本次').click()
    await page.locator('.followup-approval').waitFor({ state: 'detached' })
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  } finally {
    if (repairSnapshot(ctx).repairs[0].status === 'approval')
      write(
        ctx,
        "UPDATE repairs SET approval=json_set(approval,'$.decision',json('false')) WHERE status='approval' AND json_type(approval,'$.decision') IS NULL",
      )
    await execution
  }
  const [attempt] = repairSnapshot(ctx).repairs
  assert.equal(attempt.status, 'review', attempt.summary)
  await sync(page)
  const repair = page.locator('.followup-repair')
  await repair.getByLabel('更多跟进操作').click()
  await repair.getByText('有用', { exact: true }).click()
  await repair.locator('[aria-pressed=true]').waitFor()
  await repair.getByLabel('更多跟进操作').click()
  await repair.getByText('查看测试').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('.repairReceipts').waitFor()
  assert.equal(await dialog.locator('.repairReceipts details').count(), 5)
  await capture(page, 'receipts')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.setViewportSize({ width: 360, height: 780 })
  await repair.getByText('查看变更').click()
  await dialog.locator('.diffFile').first().waitFor()
  await capture(page, 'repair-mobile')
  await button(page, '验收修复').click()
  await button(page, '预览整合').click()
  assert.equal((await git(repo.path, ['rev-parse', 'HEAD'])).trim(), base)
  await button(page, '确认快进整合').waitFor()
  await capture(page, 'repair-preview')
  await button(page, '确认快进整合').click()
  await button(page, '清理临时分支').waitFor()
  assert.equal((await git(repo.path, ['rev-parse', 'HEAD'])).trim(), attempt.tip)
  page.once('dialog', (d) => d.accept())
  await button(page, '清理临时分支').click()
  await button(page, '清理临时分支').waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await send('以后普通 PR 合并只放今日')
  await page
    .getByText(/已记住/)
    .first()
    .waitFor()
  const title = '合并后检查收藏夹'
  publishFinding(
    ctx,
    {
      projectId,
      kind: 'merged',
      source: 'preference',
      subject: 'preference',
      content: { title, text: '核对保存和再次打开。', evidence: [] },
    },
    'evidence',
    Date.now(),
  )
  await sync(page)
  assert.equal(await page.locator('.followup-merged').filter({ hasText: title }).count(), 0)
  await page.setViewportSize({ width: 1280, height: 880 })
  await page.goto(origin + '/#today')
  await button(page, '今日概览').click()
  await dialog.locator('.followupLinks').getByText(title).click()
  await page.locator('.followup-merged').filter({ hasText: title }).waitFor()
  await sync(page)
  await page.locator('.followup-merged').filter({ hasText: title }).waitFor()
  await page.setViewportSize({ width: 360, height: 780 })
  await page.locator('.projectTabs').getByText('白龙跟进').click()
  const rule = page.locator('.preferenceRule')
  await rule.getByText(/只放今日概览/).waitFor()
  await rule.locator('summary').click()
  await rule.scrollIntoViewIfNeeded()
  await capture(page, 'preference')
  await rule.getByText('修改', { exact: true }).click()
  await rule.getByLabel('调整偏好').selectOption('later')
  await rule.getByText('保存', { exact: true }).click()
  await rule.getByText(/延后一小时/).waitFor()
  await rule.getByText('撤销', { exact: true }).click()
  await rule.waitFor({ state: 'detached' })
  await page.goto(origin + '/#runs')
  await page.locator('.repairRuns').getByText('已清理').click()
  await dialog.getByText(attempt.tip, { exact: true }).waitFor()
  await capture(page, 'repair-done')
}
try {
  const runId = await seed()
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {})
  const context = await browser.newContext({
    viewport: { width: 1280, height: 880 },
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(6500)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push(m.text())
  })
  await page.goto(origin + '/#today')
  await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
  await button(page, '配对此设备').click()
  await page.locator('.today').waitFor()
  await page.goto(origin + '/#projects/' + projectId)
  await button(page, '白龙跟进').click()
  await page.getByRole('switch', { name: '开启本项目主动发现' }).click()
  await page.locator('.followupSettings [aria-checked=true]').waitFor()
  await capture(page, 'settings')
  await page.goto(origin + '/#today')
  const editor = page.getByLabel('今日消息', { exact: true })
  await editor.fill('正在输入的另一件事')
  const dialog = page.getByRole('dialog')
  const tree = join(ctx.dir, 'trees', runId)
  await git(repo.path, ['worktree', 'add', '--detach', tree, 'HEAD'])
  writeFileSync(join(tree, 'bookmark.test.ts'), '// fixture\n')
  const waiting = runNext(ctx, async (request) => {
    request.progress({ worktree: tree, threadId: randomUUID() })
    if (!(await request.approve('下载测试依赖需要访问网络，是否允许本轮联网？'))) throw Error('未批准')
    return {
      summary: '断线重连测试已通过，尚未覆盖离线重启。',
      diff: await diffTree(ctx, repo, request.run),
    }
  })
  try {
    publishTaskFollowups(ctx)
    await sync(page)
    await page.locator('.followupWaiting').waitFor()
    assert.equal(await editor.inputValue(), '正在输入的另一件事')
    assert.ok(await editor.evaluate((el) => el === document.activeElement))
    await capture(page, 'typing')
    await editor.fill('')
    await page.locator('.followup-approval').waitFor()
    await capture(page, 'approval')
    await button(page, '今日概览').click()
    const link = dialog.locator('.followupLinks .entry')
    assert.equal(await link.count(), 1)
    await link.click()
    await button(page, '查看审批').click()
    await button(page, '允许一次').click()
    await page.locator('.followup-approval').waitFor({ state: 'detached' })
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  } finally {
    const approval = details(ctx, runId).approval
    if (approval) write(ctx, 'UPDATE approvals SET decision=0 WHERE id=?', approval.id)
    await waiting
  }
  await editor.fill('继续写下一条消息')
  publishTaskFollowups(ctx)
  await sync(page)
  assert.equal(await page.locator('.followup-review').count(), 0)
  assert.equal(await editor.inputValue(), '继续写下一条消息')
  await editor.fill('')
  await page.locator('.followup-review').waitFor()
  const second = await page.context().newPage()
  second.setDefaultTimeout(6500)
  await second.goto(origin + '/#today')
  await button(second, '回复').click()
  const otherDraft = second.getByLabel('今日消息', { exact: true })
  await otherDraft.fill('另一台设备还在编辑')
  await page.bringToFront()
  await button(page, '回复').click()
  await page.locator('.followupReply').getByText('断线恢复用例').waitFor()
  await button(page, '取消跟进引用').click()
  await button(page, '补充并继续').click()
  await editor.fill('把离线重启也补上。')
  await capture(page, 'reply')
  await retryQuotedDraft(page)
  await button(page, '发送今日消息').click()
  await preview(page, '确认执行')
  assert.equal(details(ctx, runId).run.status, 'review')
  await button(page, '确认执行').click()
  await page.locator('.followup-review').waitFor({ state: 'detached' })
  assert.equal(details(ctx, runId).run.status, 'queued')
  assert.ok(details(ctx, runId).run.goal.includes('离线重启'))
  await second.bringToFront()
  await sync(second)
  await second.locator('.followupReply.stale').waitFor()
  assert.ok(await button(second, '发送今日消息').isDisabled())
  assert.equal(await otherDraft.inputValue(), '另一台设备还在编辑')
  await capture(second, 'stale')
  await second.close()
  await page.bringToFront()
  await runNext(ctx, async ({ run }) => {
    assert.equal(run.worktree, tree)
    return { summary: '离线重启与断线重连用例均已通过。', diff: await diffTree(ctx, repo, run) }
  })
  publishTaskFollowups(ctx)
  await sync(page)
  await button(page, '查看变更').click()
  await dialog.locator('.diffFile').first().waitFor()
  await button(page, '接受结果').click()
  await page.locator('.followup-review').waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await checkIntegrations(ctx, Date.now() + 1800_001)
  await sync(page)
  const pendingIntegration = page.locator('.followup-integration')
  await pendingIntegration.locator('summary').click()
  await pendingIntegration.getByText('bookmark.test.ts').waitFor()
  await pendingIntegration.scrollIntoViewIfNeeded()
  await capture(page, 'integration')
  await button(page, '预览整合').click()
  await button(page, '发送今日消息').click()
  await preview(page, '确认本地提交')
  await button(page, '确认本地提交').scrollIntoViewIfNeeded()
  await capture(page, 'integration-preview')
  assert.equal((await git(repo.path, ['rev-list', '--count', 'HEAD'])).trim(), '1')
  await button(page, '取消').last().click()
  const issueId = await discoveries()
  await sync(page)
  await button(page, '今日概览').click()
  await dialog.locator('.followupLinks').getByText('合并后复测离线书签').waitFor()
  assert.equal(await dialog.getByText('合并后复测离线书签', { exact: true }).count(), 1)
  await capture(page, 'overview')
  await dialog.locator('.followupLinks').getByText('合并后复测离线书签').click()
  const merged = page.locator('.followup-merged')
  await merged.waitFor()
  await page.locator('.followup-progress').waitFor()
  await page.locator('.followup-conflict').waitFor()
  for (const [kind, original, change] of [
    ['progress', '收藏列表滚动恢复', '移动端回归用例通过'],
    ['conflict', '禁止自动上传诊断日志', '已启用自动上传诊断日志'],
  ]) {
    const scoped = page.locator('.followup-' + kind)
    await scoped.locator('summary').click()
    await visibleInLog(page, '.followup-' + kind + ' .followupActions')
    const evidence = await scoped.locator('details').innerText()
    assert.ok(evidence.includes(original) && evidence.includes(change))
    await capture(page, kind)
    await scoped.locator('summary').click()
  }
  await merged.locator('summary').click()
  await visibleInLog(page, '.followup-merged .followupActions')
  await capture(page, 'project')
  await page.setViewportSize({ width: 390, height: 844 })
  await merged.locator('.followupActions').scrollIntoViewIfNeeded()
  await capture(page, 'phone')
  await page.setViewportSize({ width: 360, height: 780 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.locator('html[data-theme=dark]').waitFor()
  await merged.locator('.followupActions').scrollIntoViewIfNeeded()
  await capture(page, 'dark')
  await button(page, '拟定补测').click()
  const retestEditor = page.getByLabel('项目消息', { exact: true })
  const retest = await retestEditor.inputValue()
  assert.ok(retest.includes('https://github.com/demo/bookmarks/pull/42'))
  assert.match(retest, /检查书签仍在/)
  assert.ok(
    await retestEditor.evaluate((el) => !CSS.supports('field-sizing', 'content') || el.clientHeight >= 140),
  )
  await capture(page, 'retest')
  const release = Promise.withResolvers<void>()
  await page.route(
    '**/api/work/conversations',
    async (route) => {
      await release.promise
      await route.continue()
    },
    { times: 1 },
  )
  try {
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await button(page, '停止生成').waitFor()
    await retestEditor.fill('下一条不引用任务的草稿')
  } finally {
    release.resolve()
  }
  await preview(page, '确认执行')
  await button(page, '停止生成').waitFor({ state: 'detached' })
  assert.equal(await retestEditor.inputValue(), '下一条不引用任务的草稿')
  assert.equal(await page.locator('.followupReply').count(), 0)
  await retestEditor.fill('')
  assert.equal(one(ctx, 'SELECT id FROM runs WHERE issueId=?', issueId), undefined)
  await button(page, '确认执行').scrollIntoViewIfNeeded()
  await capture(page, 'retest-confirm')
  await button(page, '取消').last().click()
  const progress = page.locator('.followup-progress')
  await progress.getByLabel('更多跟进操作').click()
  await visibleInLog(page, '.followup-progress .followupMore')
  await progress.getByText('1 小时后提醒').click()
  await progress.waitFor({ state: 'detached' })
  const conflict = page.locator('.followup-conflict')
  await conflict.getByLabel('更多跟进操作').click()
  page.once('dialog', (prompt) => prompt.accept())
  await conflict.getByText('停止跟进').click()
  await conflict.waitFor({ state: 'detached' })
  await page.locator('.projectTabs').getByText('白龙跟进').click()
  await button(page, '恢复跟进').click()
  await button(page, '恢复跟进').waitFor({ state: 'detached' })
  await page.getByRole('switch', { name: '开启本项目主动发现' }).click()
  await page.locator('.followupSettings [aria-checked=false]').waitFor()
  await button(page, '对话').click()
  assert.equal(await page.locator('.followupCard').count(), 0)
  await repairs(page, origin)
  assert.deepEqual(errors, [])
  console.log(
    '白龙主动跟进通过 · 审批与输入保护、原任务补测、验收整合、PR 复测、进展与决策、暂缓与停止、自主修复与偏好、桌面和手机',
  )
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0]
  if (page) await capture(page, 'failure').catch(() => {})
  console.error(errors)
  throw error
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  ctx.db.close()
  rmSync(home, { recursive: true, force: true })
}
