// Real browser and loopback server, disposable database, synthetic files only.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import type { AppData } from '../server/contracts.ts'

if (!existsSync('dist/index.html')) throw Error('请先运行 pnpm build。')
const home = (process.env.MYBRAIN_HOME = mkdtempSync(join(tmpdir(), 'mybrain-records-')))
process.env.CODEX_HOME = join(home, 'codex')
delete process.env.MYBRAIN_ORIGIN
delete process.env.MYBRAIN_PASSKEY_RP_ID
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const { git } = await import('../server/agent-git.ts')
const { openSpace } = await import('../server/db.ts')
const { recordTaskPull } = await import('../server/run-delivery.ts')
const { runNext } = await import('../server/tasks.ts')
const app = await buildApp(home)
const auth = authDB(home)
let browser: Browser | undefined
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function capture(page: Page, name: string) {
  const wide = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        'dialog[open], .todoList, .recordFilters, .memory, .taskDelivery, .runFooter',
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className || el.tagName),
  )
  assert.deepEqual(wide, [], name + ' 横向溢出')
  await page.screenshot({ path: 'test-results/records-' + name + '.png', animations: 'disabled' })
}

try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {})
  const errors: string[] = []
  for (const mobile of [false, true]) {
    const tag = mobile ? 'mobile' : 'desktop'
    const page = await browser.newPage({
      viewport: mobile ? { width: 375, height: 812 } : { width: 1366, height: 840 },
      isMobile: mobile,
      hasTouch: mobile,
      colorScheme: mobile ? 'dark' : 'light',
      locale: 'zh-CN',
    })
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(7500)
    await page.goto(origin + '/#issues')
    await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
    await button(page, '配对此设备').click()
    await page.locator('.issuePage').waitFor()
    const snapshot = async (): Promise<AppData> =>
      (await page.request.get(origin + '/api/work/today')).json()
    const project = await page.request.post(origin + '/api/work/projects', {
      headers: { origin },
      data: { name: mobile ? '移动端体验' : '桌面端体验' },
    })
    const projectId: string = (await project.json()).id
    await page.reload()
    await page.getByLabel('筛选项目').selectOption(projectId)
    await button(page, '添加事项').click()
    const dialog = page.getByRole('dialog')
    const title = '核对' + (mobile ? '手机' : '桌面') + '上的操作流程'
    const body = '从登录页进入项目，核对时间展示、按钮反馈和窄屏布局。'
    await dialog.getByLabel('事项标题').fill(title)
    const prUrl = 'https://github.com/demo/example/pull/42'
    await dialog.getByLabel('关联 PR').fill(prUrl)
    if (!mobile) assert.ok((await dialog.boundingBox())!.width > 950)
    const content = dialog.getByLabel('正文')
    await content.fill(body)
    await content.evaluate((input) => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['fixture'], '核对说明.txt', { type: 'text/plain' }))
      input.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
      )
    })
    const picker = page.waitForEvent('filechooser')
    await button(page, '添加附件').click()
    await (
      await picker
    ).setFiles({ name: '界面截图.png', mimeType: 'image/png', buffer: readFileSync('dist/icon-192.png') })
    await button(page, '移除 界面截图.png').waitFor()
    const first = '用配对码登录',
      second = '核对清单布局'
    for (const task of [first, second]) {
      await dialog.getByLabel('新待办').fill(task)
      await dialog.getByLabel('新待办').press('Enter')
    }
    await dialog.getByRole('checkbox', { name: first }).check()
    await capture(page, 'draft-' + tag)
    await dialog.locator('button[type=submit]').click()
    await dialog.waitFor({ state: 'hidden' })
    await page.reload()
    await page.getByLabel('筛选项目').selectOption(projectId)
    const row = page.locator('.issueRow').filter({ hasText: title })
    await row.getByText(body).waitFor()
    await row.getByText('2 个附件').waitFor()
    const link = row.getByRole('link', { name: 'PR #42' })
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.equal(await link.getAttribute('href'), prUrl)
    // Exercise opening the real anchor without making a network request.
    await page.context().route(prUrl, (route) => route.fulfill({ body: 'PR fixture' }))
    const popup = page.waitForEvent('popup')
    await link.click()
    const pr = await popup
    await pr.waitForURL(prUrl)
    await pr.close()
    assert.equal((await snapshot()).issues.find((i) => i.projectId === projectId)?.status, 'inbox')
    await page.getByLabel('筛选状态').selectOption('pull')
    await row.locator('.todoList summary').click()
    assert.ok(await row.getByRole('checkbox', { name: first }).isChecked())
    await row.getByRole('checkbox', { name: second }).click()
    await row.getByText('0 项待办', { exact: false }).waitFor()
    await capture(page, 'list-' + tag)
    if (mobile) {
      await page.setViewportSize({ width: 320, height: 640 })
      await capture(page, 'narrow')
      await page.setViewportSize({ width: 375, height: 812 })
    }
    await button(page, '看板').click()
    assert.equal(
      await page.locator('.board').getByRole('link', { name: 'PR #42' }).getAttribute('href'),
      prUrl,
    )
    await page.locator('.board summary').click()
    await page.locator('.board').getByRole('checkbox', { name: first }).click()
    await page.locator('.board summary').filter({ hasText: '1 项待办' }).waitFor()
    await capture(page, 'board-' + tag)
    await button(page, '列表').click()
    await page.getByPlaceholder('搜索事项…').fill('核对说明')
    await row.getByText(title).click()
    assert.equal(
      await dialog.getByRole('link', { name: '查看变更' }).getAttribute('href'),
      prUrl + '/files',
    )
    await button(page, '查看 界面截图.png').click()
    await page
      .locator('.attachmentDialog[open] > img')
      .evaluate((img) => (img as HTMLImageElement).decode())
    await button(page, '关闭预览').click()
    const download = page.waitForEvent('download')
    await page.getByRole('link', { name: '下载 核对说明.txt' }).click()
    assert.equal(readFileSync(await (await download).path(), 'utf8'), 'fixture')
    await button(page, '移除 界面截图.png').click()
    await button(page, '编辑待办').click()
    await button(page, '删除待办 ' + first).click()
    await dialog.getByLabel('待办标题 1').fill('核对间距')
    await dialog.locator('button[type=submit]').click()
    await dialog.waitFor({ state: 'hidden' })
    const issue = (await snapshot()).issues.find((i) => i.projectId === projectId)!
    assert.equal(issue.body, body)
    assert.equal(issue.attachments?.length, 1)
    assert.deepEqual(
      issue.todos?.map((t) => [t.title, t.done]),
      [['核对间距', true]],
    )

    // Stop in the queue, then change the requested baseline through the
    // original run's confirmation dialog. No external account is involved.
    const repo = mkdtempSync(join(home, 'repo-'))
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, [
      '-c',
      'user.name=T',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      'base',
    ])
    await git(repo, ['branch', 'topic'])
    const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim()
    // Manual dispatch and resume must work with MyBrain's ChatGPT connection off.
    assert.equal((await snapshot()).connected, false)
    for (const [slug, path] of [
      ['demo/example', repo],
      ['', mkdtempSync(join(home, 'local-'))],
    ]) {
      await page.request.post(origin + '/api/work/repos', {
        headers: { origin },
        data: { projectId, slug, path },
      })
    }
    const repos = (await snapshot()).repos.filter((r) => r.projectId === projectId)
    await page.reload()
    await page.getByLabel('筛选项目').selectOption(projectId)
    await row.getByText(title).click()
    await button(page, '交给 Codex').click()
    if (!mobile) assert.ok((await dialog.boundingBox())!.width > 850)
    assert.equal(await dialog.getByLabel('任务标题').inputValue(), title)
    const taskTitle = '验证登录与布局'
    await dialog.getByLabel('任务标题').fill(taskTitle)
    assert.equal(await dialog.getByLabel('任务目标').inputValue(), body + '\n\n- [x] 核对间距')
    const delivery = dialog.getByRole('checkbox', { name: '交付 PR' })
    const selectRepo = dialog.getByLabel('执行仓库')
    await selectRepo.selectOption(repos.find((r) => !r.slug)!.id)
    assert.ok((await delivery.isDisabled()) && !(await delivery.isChecked()))
    await selectRepo.selectOption(repos.find((r) => r.path === repo)!.id)
    assert.ok(await delivery.isChecked())
    for (const field of ['任务标题', '任务目标', '验收标准']) {
      const input = dialog.getByLabel(field)
      const original = await input.inputValue()
      await input.fill(original + '，不要推送')
      assert.ok((await delivery.isDisabled()) && !(await delivery.isChecked()))
      await input.fill(original)
      assert.ok(await delivery.isChecked())
    }
    await dialog
      .getByText(/自动提交任务工作树的全部改动.*demo\/example.*无需再次确认/)
      .scrollIntoViewIfNeeded()
    await capture(page, 'delivery-' + tag)
    if (mobile) await delivery.uncheck()
    await dialog.getByText('指定 Git 基线', { exact: false }).click()
    await dialog.getByLabel('任务基线').fill('topic')
    await dialog.getByLabel('只读对照').fill('main')
    await button(page, '预览任务').click()
    await dialog.getByText('基线 · topic · ' + sha).waitFor()
    await dialog.getByRole('heading', { name: taskTitle }).waitFor()
    const currentRun = async () => (await snapshot()).runs.find((run) => run.issueId === issue.id)!
    assert.equal((await currentRun()).title, taskTitle)
    assert.equal((await currentRun()).delivery, mobile ? 'local' : 'pr')
    assert.equal(await delivery.isChecked(), !mobile)
    await delivery.setChecked(mobile)
    await dialog.getByText(/通过 ChatGPT 登录 Codex/).waitFor()
    await dialog.getByText(/主机.*Codex.*Skills 和 MCP/).waitFor()
    await capture(page, 'dispatch-' + tag)
    await button(page, '确认执行').click()
    await button(page, '中断').click()
    await dialog.getByText(/Codex 当前的 ChatGPT 账号和模型配置/).waitFor()
    assert.equal(await delivery.isChecked(), mobile)
    await delivery.check()
    await dialog.getByLabel('补充要求').fill('这次先不要推送')
    assert.ok((await delivery.isDisabled()) && !(await delivery.isChecked()))
    await dialog.getByText('调整任务基线或对照').click()
    await dialog.getByLabel('任务基线').fill('main')
    await dialog.getByLabel('只读对照').fill('topic')
    page.once('dialog', async (prompt) => {
      assert.ok(prompt.message().includes('只读对照 · topic · ' + sha))
      await prompt.accept()
    })
    await button(page, '继续执行').click()
    await dialog.getByText('基线 · main · ' + sha).waitFor()
    assert.equal((await currentRun()).delivery, 'local')
    // Simulate Codex becoming ready after the modal already shows "running".
    // Session details must arrive over SSE even without a new log or status.
    const ctx = openSpace('work', home)
    const threadId = crypto.randomUUID()
    const openThread = dialog.getByRole('link', { name: '在 Codex 打开' })
    const worktree = join(ctx.dir, 'trees', tag)
    const done = Promise.withResolvers<void>()
    const job = runNext(ctx, async ({ progress }) => {
      await dialog.getByText('执行中 · ' + repo).waitFor()
      const invalid = threadId + '?prompt=ignored'
      progress({ threadId: invalid })
      await dialog.getByText(invalid, { exact: true }).waitFor()
      assert.equal(await openThread.count(), 0)
      progress({ threadId, worktree })
      await done.promise
      return { summary: '', diff: '' }
    })
    try {
      await dialog.getByText('Codex 会话 ID · ' + threadId, { exact: true }).waitFor()
      assert.equal(await openThread.getAttribute('href'), 'codex://threads/' + threadId)
      await dialog.getByText('MyBrain · ' + taskTitle, { exact: false }).scrollIntoViewIfNeeded()
      await capture(page, 'codex-link-' + tag)
      await dialog.getByText(worktree, { exact: true }).waitFor()
      await button(page, '中断').click()
      await button(page, '继续执行').waitFor()
    } finally {
      done.resolve()
      await job
      ctx.db.close()
    }
    // Simulate a completed retry. The issue row should open this result
    // directly and accepting it must update both histories.
    assert.ok(!(await delivery.isChecked()))
    await delivery.check()
    await button(page, '继续执行').click()
    await button(page, '中断').waitFor()
    assert.equal((await currentRun()).delivery, 'pr')
    const retry = openSpace('work', home)
    const taskPull = 'https://github.com/demo/example/pull/73'
    try {
      assert.ok(
        await runNext(retry, async ({ event, run, repo }) => {
          recordTaskPull(retry, run, repo, taskPull)
          event('command', 'pnpm test\n退出码 0\n24 tests passed')
          event('files', 'web/login.tsx\nweb/styles.css')
          return {
            summary:
              '### 验证结果\n\n已修复登录页布局，**全部测试通过**。\n\n- 检查窄屏换行\n- 核对按钮间距',
            diff: [
              'diff --git a/web/login.tsx b/web/login.tsx',
              '--- a/web/login.tsx',
              '+++ b/web/login.tsx',
              '@@ -1 +1 @@',
              '-<div>登录</div>',
              '+<button>登录</button>',
              'diff --git a/web/styles.css b/web/styles.css',
              '--- a/web/styles.css',
              '+++ b/web/styles.css',
              '@@ -0,0 +1 @@',
              '+.button { padding: 8px 12px; }',
            ].join('\n'),
          }
        }),
      )
    } finally {
      retry.db.close()
    }
    await dialog.getByRole('heading', { name: '验证结果' }).waitFor()
    await page.keyboard.press('Escape')
    await row.getByRole('button', { name: '验收结果' }).waitFor()
    assert.equal(await row.getByRole('link', { name: 'PR #42' }).getAttribute('href'), prUrl)
    await capture(page, 'review-' + tag)
    await row.getByRole('button', { name: '验收结果' }).click()
    await dialog.locator('.runResult strong').filter({ hasText: '全部测试通过' }).waitFor()
    assert.equal(await dialog.getByRole('link', { name: 'PR #73' }).getAttribute('href'), taskPull)
    if (!mobile) assert.ok((await dialog.boundingBox())!.width > 1000)
    await capture(page, 'result-' + tag)
    await dialog.getByRole('button', { name: /代码变更/ }).click()
    await dialog.locator('.runDiff .remove').filter({ hasText: '-<div>登录</div>' }).waitFor()
    await dialog.getByText('web/styles.css', { exact: true }).click()
    await dialog.locator('.runDiff .add').filter({ hasText: 'padding' }).waitFor()
    await dialog.getByText('新增 2 行 · 删除 1 行').waitFor()
    await capture(page, 'diff-' + tag)
    await button(page, '全部收起').click()
    assert.equal(await dialog.locator('.diffFile pre').count(), 0)
    await button(page, '全部展开').click()
    assert.equal(await dialog.locator('.diffFile pre').count(), 2)
    if (mobile) {
      await page.setViewportSize({ width: 320, height: 640 })
      await capture(page, 'diff-narrow')
      await page.setViewportSize({ width: 375, height: 812 })
    }
    await dialog.getByRole('button', { name: /执行日志/ }).click()
    await dialog.locator('.runLog summary').getByText('pnpm test').click()
    await dialog.locator('.runLog pre').filter({ hasText: '24 tests passed' }).waitFor()
    await capture(page, 'log-' + tag)
    await button(page, '继续执行').click()
    assert.ok(await delivery.isChecked())
    await dialog.getByLabel('补充要求').fill('补充本地验证')
    await button(page, '取消').click()
    // A pre-upgrade run lacks publication consent. The issue's own link
    // should still be visible, without enabling a push on the next turn.
    await page.keyboard.press('Escape')
    await page.route(
      '**/api/work/runs/' + (await currentRun()).id,
      async (route) => {
        const response = await route.fetch()
        const detail = await response.json()
        detail.run.delivery = null
        detail.run.prUrl = null
        await route.fulfill({ response, json: detail })
      },
      { times: 1 },
    )
    await row.getByRole('button', { name: '验收结果' }).click()
    assert.equal(await dialog.getByRole('link', { name: 'PR #42' }).getAttribute('href'), prUrl)
    await button(page, '继续执行').click()
    assert.ok((await delivery.isEnabled()) && !(await delivery.isChecked()))
    await button(page, '取消').click()
    await button(page, '接受结果').click()
    await dialog.locator('.runHeading').getByText('已验收').waitFor()
    assert.equal((await snapshot()).issues.find((i) => i.id === issue.id)?.status, 'done')
    await page.keyboard.press('Escape')
    await page.goto(origin + '/#runs')
    await page.getByLabel('筛选项目').selectOption(projectId)
    await page.getByLabel('筛选执行状态').selectOption('accepted')
    await page.getByLabel('搜索执行记录').fill('全部测试通过')
    await page.locator('.runRow').getByText(taskTitle, { exact: true }).waitFor()
    await capture(page, 'runs-' + tag)
    await page.locator('.runRow').click()
    await dialog.getByRole('heading', { name: '验证结果' }).waitFor()
    await page.keyboard.press('Escape')

    await page.goto(origin + '/#memory')
    await page.getByLabel('筛选项目').selectOption(projectId)
    await button(page, '新记忆').click()
    await dialog.getByLabel('记忆内容').fill('约定每周五检查移动布局。')
    await dialog.locator('[name=kind]').selectOption('decision')
    await dialog.getByLabel('置顶并优先检索').check()
    await dialog.locator('button[type=submit]').click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByLabel('筛选记忆类型').selectOption('decision')
    await page.getByPlaceholder('搜索记忆…').fill('移动布局')
    await page.locator('.memory').click()
    const edited = '约定每周五检查移动布局与触屏体验，确认窄屏也能清晰展示所有待办。'
    await dialog.getByLabel('记忆内容').fill(edited)
    await dialog.locator('button[type=submit]').click()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('.memory').getByText(edited).waitFor()
    await capture(page, 'memory-' + tag)
    const memory = (await snapshot()).memories.find((m) => m.projectId === projectId)!
    assert.deepEqual([memory.kind, memory.text, memory.pinned, memory.version], ['decision', edited, 1, 2])
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log('事项正文、附件、列表和看板待办、记忆筛选与编辑、桌面和手机布局通过')
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  rmSync(home, { recursive: true, force: true })
}
