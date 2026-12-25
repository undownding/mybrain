// Visual smoke test with an isolated, disposable database.
import { buildApp } from '../server/app.ts'
import { authDB, newCode } from '../server/pair.ts'
import { openSpace, write } from '../server/db.ts'
import { chromium } from 'playwright'
import { resolve, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
const root = mkdtempSync(join(tmpdir(), 'mybrain-preview-'))
const app = await buildApp(root, undefined, resolve('.mybrain'))
const addr = await app.listen({ port: 0, host: '127.0.0.1' })
const auth = authDB(root),
  space = openSpace('work', root)
mkdirSync('test-results', { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 925 } })
  page.on('pageerror', (e) => console.log(e))
  async function capture(filename: string) {
    await page.waitForTimeout(500)
    await page.screenshot({ path: 'test-results/' + filename + '.png', fullPage: true })
  }
  await page.goto(addr)
  await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
  await page.getByRole('button', { name: '配对此设备' }).click()
  await page.locator('.hero').waitFor({ timeout: 6000 })
  await capture('empty')
  const now = Date.now()
  const projects = [
    ['移动端重构', '#506bea'],
    ['开发者平台', '#17a987'],
    ['知识库迁移', '#8a5bd9'],
    ['设计系统', '#e9933c'],
  ]
  projects.forEach(([name, color], n) => {
    write(
      space,
      'INSERT INTO projects VALUES(?,?,?,?,?,?,?)',
      'p' + n,
      name,
      '',
      n < 2 ? '工作' : '个人',
      color,
      now,
      now - n,
    )
    for (let i = 0; i <= n; i++)
      write(
        space,
        'INSERT INTO issues VALUES(?,?,?,?,NULL,?,?,NULL,NULL,NULL)',
        'a' + n + i,
        'p' + n,
        '整理项目需求 ' + (i + 1),
        'done',
        now,
        now - 86400000,
      )
  })
  ;[
    ['核查移动端登录偶尔超时的问题', 'inbox'],
    ['确认新版本 API 文档与接口变更', 'review'],
    ['同步迁移脚本的测试结果', 'doing'],
    ['对齐组件库图标规范', 'todo'],
  ].forEach(([title, status], n) => {
    write(
      space,
      'INSERT INTO issues VALUES(?,?,?,?,NULL,?,?,NULL,NULL,NULL)',
      'i' + n,
      'p' + n,
      title,
      status,
      now,
      now - 720000 * n,
    )
  })
  write(
    space,
    "INSERT INTO suggestions VALUES('s','p0','i0','移动端登录偶尔超时','暂未找到对应的修复 PR，今天要跟进吗？','示例项目',?,'active','unmatched')",
    now,
  )
  await page.reload()
  await page.locator('.hero').waitFor({ timeout: 6000 })
  await capture('today')
  await page.setViewportSize({ width: 390, height: 844 })
  await capture('phone')

  await page.getByLabel('今日消息', { exact: true }).fill('今天有哪些事情需要优先推进？')
  await page.getByLabel('发送今日消息').click()
  await page.locator('.today-chat-log .assistant').filter({ hasText: '当前优先事项' }).waitFor()
  await capture('chat')
  await page.getByRole('button', { name: '今日概览', exact: true }).click()
  await capture('overview')
  await page.getByLabel('关闭概览').click()
  await page.setViewportSize({ width: 1400, height: 925 })
  await capture('discussion')
  await page.locator('.chatSteps summary').click()
  await capture('expanded')
  await page.getByRole('button', { name: '今日概览', exact: true }).click()
  await capture('sidebar')
  await page.getByLabel('关闭概览').click()
  await page.getByRole('link', { name: '设置', exact: true }).click()
  await capture('dream-settings')
} finally {
  await browser.close()
  auth.close()
  space.db.close()
  await app.close()
  rmSync(root, { recursive: true })
}
