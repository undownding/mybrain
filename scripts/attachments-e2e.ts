// Use a disposable database, local-only chat, and synthetic browser clipboard
// events. The system clipboard and the user's files are never touched.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import sharp from 'sharp'
import type { AppData } from '../server/contracts.ts'

if (!existsSync('dist/index.html')) throw Error('先运行 pnpm build，再运行 pnpm e2e。')
const root = mkdtempSync(join(tmpdir(), 'mybrain-attachments-'))
const home = (process.env.MYBRAIN_HOME = join(root, 'mybrain'))
process.env.CODEX_HOME = join(root, 'codex')
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const app = await buildApp(home)
const auth = authDB(home)
let browser: Browser | undefined

type Fixture = { name: string; mime: string; bytes: Buffer }
const png = await sharp({
  create: { width: 200, height: 120, channels: 3, background: '#647ce5' },
})
  .png()
  .toBuffer()

async function paste(input: Locator, files: Fixture[] = []) {
  await input.focus()
  const handled = await input.evaluate(
    (element, entries) => {
      const data = new DataTransfer()
      if (!entries.length) data.setData('text/plain', '普通剪贴板文字')
      for (const f of entries) {
        data.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mime }))
      }
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      element.dispatchEvent(event)
      return event.defaultPrevented
    },
    files.map((f) => ({ name: f.name, mime: f.mime, bytes: [...f.bytes] })),
  )
  // Synthetic events do not perform the browser's native text insertion.
  assert.equal(handled, files.length > 0, '有文件时拦截粘贴，普通文本保留浏览器默认行为')
}

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const overflow = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        '.today-chat-log, .today-chat-compose, .log, .composer, .bubble.user, dialog[open]',
      ),
    ]
      .filter((e) => e.scrollWidth > e.clientWidth + 1)
      .map((e) => e.className || e.tagName),
  )
  assert.deepEqual(overflow, [], name + ' 出现横向溢出')
  await page.screenshot({ path: 'test-results/attachments-' + name + '.png', animations: 'disabled' })
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const decode = (parent: Locator) =>
  parent.locator('img').evaluate((img) => (img as HTMLImageElement).decode())

async function exercise(page: Page, project: boolean) {
  const label = project ? 'project-mobile' : 'today'
  const input = page.getByLabel(project ? '项目消息' : '今日消息', { exact: true })
  const send = button(page, project ? '发送' : '发送今日消息')
  const endpoint = project ? '/api/work/conversations' : '/api/work/chat'
  const image: Fixture = { name: project ? '项目布局.png' : '页面截图.png', mime: 'image/png', bytes: png }
  const note: Fixture = {
    name: project ? '移动端验收记录与反馈汇总-第二版.md' : '会议纪要.txt',
    mime: project ? 'text/markdown' : 'text/plain',
    bytes: Buffer.from('已完成第一次验收。\n'),
  }
  const text = project ? '对照附件，概括一下改动。' : ''
  const posts: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(new URL(r.url()).pathname)
  })
  await input.waitFor()
  await paste(input)
  await input.fill(text)
  const chooser = page.waitForEvent('filechooser')
  await button(page, '添加附件').click()
  const picker = await chooser
  assert.ok(picker.isMultiple())
  await picker.setFiles({ name: '草稿.txt', mimeType: 'text/plain', buffer: Buffer.from('不要上传') })
  await button(page, '移除 草稿.txt').waitFor()
  await paste(input, [image, note])
  const draft = page.locator('[aria-label="待发送附件"]')
  await draft.waitFor()
  await button(page, '移除 草稿.txt').click()
  await button(page, '移除 草稿.txt').waitFor({ state: 'hidden' })
  for (const file of [image, note]) await button(page, '移除 ' + file.name).waitFor()
  assert.equal(await input.inputValue(), text)
  assert.ok(await send.isEnabled())
  await decode(draft)
  await capture(page, label + '-draft')
  assert.deepEqual(posts, [], '发送前不上传附件')
  const response = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === endpoint,
  )
  await send.click()
  const result = await response
  assert.ok(result.ok(), String(result.status()))
  assert.equal(await result.finished(), null)
  const payload = result.request().postDataJSON()
  assert.equal(payload.text, text)
  assert.equal(payload.mode, 'chat')
  assert.equal(payload.shareAttachments, false)
  assert.ok(payload.requestId)
  assert.deepEqual(
    payload.attachments.map((a: { name: string }) => a.name).sort(),
    [image.name, note.name].sort(),
  )
  assert.deepEqual(posts, [endpoint])
  await draft.waitFor({ state: 'hidden' })
  await page.reload()
  const saved = page.locator('.bubble.user [aria-label="消息附件"]')
  await saved.waitFor()
  assert.equal(await saved.count(), 1)
  const open = button(page, '查看 ' + image.name)
  await decode(open)
  await capture(page, label + '-history')
  await open.click()
  const dialog = page.getByRole('dialog', { name: image.name, exact: true })
  await dialog.waitFor()
  await decode(dialog)
  await capture(page, label + '-preview')
  await button(page, '关闭预览').click()
  await dialog.waitFor({ state: 'hidden' })
  const download = page.waitForEvent('download')
  await saved.getByRole('link', { name: '下载 ' + note.name, exact: true }).click()
  const file = await download
  assert.equal(file.suggestedFilename(), note.name)
  assert.deepEqual(readFileSync(await file.path()), note.bytes)
  assert.equal(await input.inputValue(), '')
}

async function forwardMemo(page: Page) {
  const projectUrl = page.url()
  const origin = new URL(projectUrl).origin
  const projectId = new URL(projectUrl).hash.split('/').at(-1)!
  const text = '文件不能保存，需修复'
  const name = '验收清单.txt'
  const bytes = Buffer.from('首页布局、按钮可用性、返回手势')
  await page.goto(origin + '/#today')
  const today = page.getByLabel('今日消息', { exact: true })
  await today.fill(text)
  await button(page, '存为备忘').click()
  await paste(today, [{ name, mime: 'text/plain', bytes }])
  await button(page, '移除 ' + name).waitFor()
  await button(page, '发送今日消息').click()
  const project = page.getByLabel('选择归属项目', { exact: true })
  await project.waitFor()
  assert.ok(await button(page, '核对备忘').isDisabled())
  await project.selectOption(projectId)
  await button(page, '核对备忘').click()
  const draft = page.getByLabel('项目消息', { exact: true })
  await draft.waitFor()
  assert.equal(await draft.inputValue(), text)
  const dialog = page.getByRole('dialog')
  const saving = dialog.getByRole('button', { name: '存为备忘' })
  assert.equal(await saving.getAttribute('aria-pressed'), 'true')
  assert.ok(await saving.isDisabled())
  const attachment = dialog.getByRole('group', { name: '待发送附件' }).getByText(name, { exact: true })
  await attachment.waitFor()
  assert.equal(await dialog.getByRole('button', { name: '移除 ' + name }).count(), 0)
  const edited = text + '（手机端）'
  await draft.fill(edited)
  await capture(page, 'memo-mobile')
  const snapshot = async () => (await page.request.get(origin + '/api/work/today')).json()
  assert.deepEqual((await snapshot()).issues, [])
  // A rejected upload must preserve both parts of the draft for a retry.
  let attempted = ''
  await page.route(
    '**/api/work/conversations',
    (route) => {
      attempted = route.request().postDataJSON().requestId
      return route.fulfill({
        status: 413,
        json: { message: '测试拒绝上传' },
      })
    },
    { times: 1 },
  )
  await button(page, '发送').click()
  await page.getByText('测试拒绝上传', { exact: true }).waitFor()
  await attachment.waitFor()
  assert.equal(await draft.inputValue(), edited)
  const reply = page.waitForResponse((r) => r.url() === origin + '/api/work/conversations')
  await button(page, '发送').click()
  const result = await reply
  assert.equal(result.status(), 200)
  assert.equal(await result.finished(), null)
  const request = result.request().postDataJSON()
  assert.ok(attempted)
  assert.equal(request.requestId, attempted)
  assert.equal(request.mode, 'memo')
  assert.equal(request.shareAttachments, false)
  assert.equal(request.text, edited)
  assert.ok(Number.isSafeInteger(request.memoDraft))
  await dialog.waitFor({ state: 'hidden' })
  await button(page, '查看 移动端重构 备忘').waitFor()
  await project.waitFor({ state: 'hidden' })
  // A second device may still have the old draft open. Changing the transport
  // request ID must not turn that one memo into a second issue.
  await page.request.post(origin + '/api/work/conversations', {
    headers: { origin },
    data: { ...request, requestId: crypto.randomUUID() },
  })
  const { issues, messages } = await snapshot()
  assert.equal(issues.length, 1)
  assert.equal(issues[0].projectId, projectId)
  assert.equal(issues[0].title, edited)
  const source = messages.find((m: { id: string }) => m.id === issues[0].sourceId)
  assert.equal(source.attachments[0].name, name)
  await page.goto(projectUrl)
  await page.reload()
  const link = page.getByRole('link', { name: '下载 ' + name, exact: true })
  await link.waitFor()
  const download = page.waitForEvent('download')
  await link.click()
  assert.deepEqual(readFileSync(await (await download).path()), bytes)
}

async function directMemo(page: Page) {
  const projectUrl = new URL(page.url())
  const projectId = projectUrl.hash.split('/').at(-1)!
  const snapshot = async (): Promise<AppData> =>
    (await page.request.get(projectUrl.origin + '/api/work/today')).json()
  const before = await snapshot()
  const text = '移动端重构 的 PR #42 正在调整书签同步，阅读记录已适配'
  const name = '书签同步.md'
  const bytes = Buffer.from('演示阅读器的书签同步方案')
  await page.goto(projectUrl.origin + '/#today')
  const today = page.getByLabel('今日消息', { exact: true })
  await today.fill(text)
  await button(page, '存为备忘').click()
  await paste(today, [{ name, mime: 'text/markdown', bytes }])
  await button(page, '移除 ' + name).waitFor()
  await button(page, '发送今日消息').click()

  // The receipt should open the saved memory without selecting a project or reloading.
  const receipt = button(page, '查看 移动端重构 备忘').nth(1)
  await receipt.click()
  await page.getByText('记忆详情', { exact: true }).waitFor()
  const content = await page.getByRole('textbox', { name: '记忆内容' }).inputValue()
  await page
    .getByRole('link', { name: '下载 ' + name, exact: true })
    .last()
    .waitFor()
  assert.match(content, /PR #42/)
  await page.reload()
  await receipt.waitFor()
  await capture(page, 'direct-memo-mobile')
  const history = await (await page.request.get(projectUrl.origin + '/api/work/chat')).json()
  const memo = history.messages.at(-1).memo
  assert.equal(memo.projectId, projectId)
  assert.equal(memo.projectName, '移动端重构')
  const after = await snapshot()
  assert.equal(after.issues.length, before.issues.length + 1)
  assert.equal(after.memories.length, before.memories.length + 1)
  const memory = after.memories.find((m) => m.id === memo.memoryId)
  const issue = after.issues.find((i) => i.id === memo.issueId)
  assert.ok(memory && issue)
  assert.equal(memory.projectId, projectId)
  assert.equal(memory.text, content)
  assert.equal(issue.projectId, projectId)
  assert.equal(issue.status, 'inbox')
  assert.equal(issue.sourceId, memory.sourceId)
  const source = after.messages.find((m) => m.id === memory.sourceId)
  assert.equal(source?.text, text)
  assert.equal(source?.attachments?.[0].name, name)
  await page.goto(projectUrl.href)
  const download = page.waitForEvent('download')
  await page.getByRole('link', { name: '下载 ' + name, exact: true }).click()
  assert.deepEqual(readFileSync(await (await download).path()), bytes)
}

try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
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
    await page.goto(origin + '/#today')
    await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
    await button(page, '配对此设备').click()
    await page.getByLabel('今日消息', { exact: true }).waitFor()
    if (mobile) {
      await decode(button(page, '查看 页面截图.png'))
      await capture(page, 'today-mobile')
      const create = await page.request.post(origin + '/api/work/projects', {
        headers: { origin },
        data: { name: '移动端重构', groupName: '工作' },
      })
      assert.ok(create.ok())
      await page.goto(origin + '/#projects/' + (await create.json()).id)
      await page.reload()
      await page.getByLabel('项目消息', { exact: true }).waitFor()
      assert.equal(await page.locator('[aria-label="消息附件"]').count(), 0)
    }
    await exercise(page, mobile)
    if (mobile) {
      await forwardMemo(page)
      await directMemo(page)
    }
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log(
    '对话粘贴、移除、纯附件发送、预览、下载、备忘自动写入与归属确认、失败重试和移动端布局验证通过',
  )
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  rmSync(root, { recursive: true, force: true })
}
