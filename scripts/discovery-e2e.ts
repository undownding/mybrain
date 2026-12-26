// Disposable workspace and Codex rollouts. No worker, network Git operations or user sessions.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import type { AppData } from '../server/contracts.ts'

if (!existsSync('dist/index.html')) throw Error('先运行 pnpm build，再运行 pnpm e2e。')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mybrain-discovery-')))
const home = (process.env.MYBRAIN_HOME = join(root, 'mybrain'))
const codex = (process.env.CODEX_HOME = join(root, 'codex'))
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const app = await buildApp(home)
const auth = authDB(home)
let browser: Browser | undefined

function checkout(folder: string, remote?: string) {
  const path = join(root, folder)
  const git = join(path, '.git')
  mkdirSync(join(git, 'objects'), { recursive: true })
  mkdirSync(join(git, 'refs'))
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
  if (remote) writeFileSync(join(git, 'config'), '[remote "origin"]\n  url = ' + remote + '\n')
  return path
}

function rollout(cwd: string) {
  const id = randomUUID()
  const timestamp = new Date().toISOString()
  const dir = join(codex, 'sessions', ...timestamp.slice(0, 10).split('-'))
  mkdirSync(dir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const meta = { type: 'session_meta', timestamp, payload: { id, timestamp, cwd, source: 'cli' } }
  writeFileSync(join(dir, 'rollout-' + id + '.jsonl'), JSON.stringify(meta) + '\n')
}

async function snapshot(page: Page) {
  const res = await page.request.get(new URL('/api/work/today', page.url()).href)
  assert.equal(res.status(), 200)
  return (await res.json()) as AppData
}

async function fits(page: Page) {
  const overflow = await page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll('dialog[open], .discoveryList, .discoveryRow')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className || el.tagName),
  )
  assert.deepEqual(overflow, [], '项目预览横向溢出')
  const bounds = await page.getByRole('dialog').boundingBox()
  const viewport = page.viewportSize()!
  assert.ok(bounds && bounds.x >= -1 && bounds.x + bounds.width <= viewport.width + 1)
  assert.ok(bounds.y >= -1 && bounds.y + bounds.height <= viewport.height + 1)
}

try {
  const work = checkout('work/orbit-api', 'git@github.com:team/orbit-api.git')
  const personal = checkout('personal/field-notes', 'https://github.com/alice/field-notes.git')
  rollout(work)
  rollout(join(work, 'src'))
  rollout(personal)
  rollout(checkout('projects/local-scratch'))

  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chrome) ? { executablePath: chrome } : {}),
  })
  const errors: string[] = []
  for (const mobile of [false, true]) {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile,
      hasTouch: mobile,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)
    await page.goto(address + '/#projects')
    await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
    await page.getByRole('button', { name: '配对此设备' }).click()
    const discover = page.getByRole('button', { name: '从 Codex 发现', exact: true })
    await discover.click()
    const dialog = page.getByRole('dialog')
    const row = (text: string) => dialog.locator('.discoveryRow').filter({ hasText: text })
    await dialog.getByText(/扫描 4 个会话.*发现 3 个仓库/).waitFor()
    await row('team/orbit-api')
      .getByText(/2 个会话/)
      .waitFor()
    assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 3)
    assert.equal(await row('team/orbit-api').getByLabel('项目分组').inputValue(), '工作')
    const group = row('alice/field-notes').getByLabel('项目分组')
    assert.equal(await group.inputValue(), '个人')
    await fits(page)
    await page.screenshot({
      path: mobile ? 'test-results/discovery-mobile.png' : 'test-results/discovery.png',
    })

    if (!mobile) {
      await dialog.getByRole('button', { name: '关闭' }).click()
      await page.close()
      continue
    }

    await dialog.getByRole('button', { name: '取消全选' }).click()
    assert.ok(await dialog.getByRole('button', { name: '导入所选（0）' }).isDisabled())
    await dialog.getByRole('button', { name: '全选推荐项' }).click()
    await row('local-scratch').getByRole('checkbox').uncheck()
    await group.fill('写作')
    const before = await snapshot(page)
    assert.deepEqual(before.projects, [])
    assert.deepEqual(before.repos, [])
    await dialog.getByRole('button', { name: '导入所选（2）' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('.projectGroup h2').filter({ hasText: '写作' }).waitFor()
    const after = await snapshot(page)
    assert.equal(after.projects.length, 2)
    assert.equal(after.repos.length, 2)
    assert.deepEqual(after.runs, [])
    for (const [path, slug, label] of [
      [work, 'team/orbit-api', '工作'],
      [personal, 'alice/field-notes', '写作'],
    ]) {
      const repo = after.repos.find((r) => r.path === path)
      assert.equal(repo?.slug, slug)
      assert.equal(after.projects.find((p) => p.id === repo.projectId)?.groupName, label)
    }

    await discover.click()
    await dialog.getByText(/已绑定 2 个仓库/).click()
    await row('alice/field-notes').getByText(/写作/).waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 1)
    assert.ok(await row('local-scratch').getByRole('checkbox').isChecked())
    const again = await snapshot(page)
    assert.deepEqual(again.projects, after.projects)
    assert.deepEqual(again.repos, after.repos)
    await dialog.getByRole('button', { name: '关闭' }).click()

    const card = page.locator('.card').filter({ hasText: 'team/orbit-api' })
    await card.getByRole('button', { name: '打开项目' }).click()
    const draft = page.getByLabel('项目消息', { exact: true })
    await draft.fill('待发送的草稿')
    await page.getByRole('button', { name: '已绑定 1 个仓库' }).click()
    await dialog.getByText(work, { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('link').count(), 1)
    assert.equal(await dialog.getByRole('link').getAttribute('href'), 'https://github.com/team/orbit-api')
    await dialog.getByRole('button', { name: '关闭' }).click()
    assert.equal(await draft.inputValue(), '待发送的草稿')
    await page.getByRole('button', { name: 'PR 与仓库' }).click()
    await page.getByRole('button', { name: '添加仓库' }).waitFor()
    await page.getByText(work, { exact: true }).waitFor()
    assert.deepEqual((await snapshot(page)).repos, after.repos)

    // The quick chat is itself a dialog. Escape should only dismiss the repository list.
    await page.getByRole('button', { name: '新建', exact: true }).click()
    await dialog.getByRole('button', { name: '项目对话' }).click()
    await draft.fill('快速对话草稿')
    await page.getByRole('button', { name: '已绑定 1 个仓库' }).click()
    const detail = page.locator('dialog[open] dialog[open]')
    await detail.getByText(work, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await detail.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('dialog[open]').count(), 1, '查看仓库后应保留快速对话')
    assert.equal(await draft.inputValue(), '快速对话草稿')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    await page.goto(address + '/#settings')
    const switcher = page.getByRole('switch', { name: 'Codex 自动发现项目' })
    await switcher.click()
    await page.getByRole('button', { name: '预览变更' }).click()
    const confirm = page.getByRole('button', { name: '确认应用' })
    await confirm.waitFor()
    assert.equal((await snapshot(page)).settings.codexDiscovery, false)
    await confirm.click()
    await confirm.waitFor({ state: 'hidden' })
    const config = (await snapshot(page)).settings
    assert.equal(config.codexDiscovery, true)
    assert.equal(config.codexSessions, false)
    assert.equal(config.dream, false)
    await page.goto(address + '/#today')
    const chat = page.getByLabel('今日消息', { exact: true })
    await chat.fill('/dream')
    await page.getByRole('button', { name: '发送今日消息' }).click()
    const report = page.locator('.today-chat-log .bubble.assistant').filter({ hasText: '本次 Dream' })
    await report.waitFor()
    assert.match(await report.innerText(), /自动整理设置保持不变/)
    await report.locator('summary').click()
    await report.getByText('手动整理 Dream', { exact: true }).waitFor()
    await report.getByText('检查本地分支、工作树和未提交改动', { exact: true }).waitFor()
    assert.equal((await snapshot(page)).settings.codexSessions, false)
    await chat.fill('我记得今天是不是还有改动还没提 PR')
    await page.getByRole('button', { name: '发送今日消息' }).click()
    const reply = page.locator('.today-chat-log .bubble.assistant').last()
    await page.locator('.today-chat-log .bubble.assistant').nth(1).waitFor()
    await reply.locator('summary').click()
    // Offline free text must not trigger repository scans or more Dream runs.
    await reply.locator('ol').getByText('查看项目进展', { exact: true }).waitFor()
    assert.equal(await reply.getByText('检查本地分支、工作树和未提交改动', { exact: true }).count(), 0)
    assert.equal(await reply.getByText('手动整理 Dream', { exact: true }).count(), 0)
    await page.screenshot({ path: 'test-results/work-review-mobile.png' })
    assert.deepEqual((await snapshot(page)).runs, [])
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log('Codex 项目发现、分组、批量导入及重复扫描验证通过')
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  rmSync(root, { recursive: true, force: true })
}
