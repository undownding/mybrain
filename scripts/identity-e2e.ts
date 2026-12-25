/**
 * Exercise actual WebAuthn APIs in an isolated Chrome profile and database.
 * The virtual platform authenticator exists only in the CDP session.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import type { Browser, Page } from 'playwright'

if (!existsSync('dist/index.html')) throw Error('先运行 pnpm build。')
const root = mkdtempSync(join(tmpdir(), 'mybrain-identity-'))
process.env.MYBRAIN_HOME = root
delete process.env.MYBRAIN_ORIGIN
delete process.env.MYBRAIN_PASSKEY_RP_ID
delete process.env.MYBRAIN_OWNER
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const app = await buildApp(root, undefined, resolve('.mybrain'))
const auth = authDB(root)
let browser: Browser | undefined
let origin = ''

const viewport = { width: 1400, height: 930 }

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}

async function pair(page: Page, db = auth) {
  await page.getByLabel('配对码', { exact: true }).fill(newCode(db))
  await button(page, '配对此设备').click()
  await page.locator('.shell').waitFor()
}

async function signOut(page: Page) {
  await button(page, '退出设备').click()
  await page.getByLabel('配对码', { exact: true }).waitFor()
  assert.equal(await page.evaluate(async () => (await fetch('/api/passkeys')).status), 401)
}

async function narrow(page: Page, label: string) {
  await page.setViewportSize({ width: 390, height: 844 })
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  assert.ok(fits, label + ' 在手机宽度下溢出')
  await page.setViewportSize(viewport)
}

async function capture(page: Page, filename: string) {
  mkdirSync('test-results', { recursive: true })
  await page.evaluate(async () => {
    await document.fonts.ready
    window.scrollTo(0, 0)
  })
  await page.screenshot({ path: 'test-results/' + filename + '.png', animations: 'disabled' })
}

async function virtualAuthenticator(page: Page, rpID: string) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable', { enableUI: false })
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  const result = {
    registered: false,
    asserted: false,
    async close() {
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
      await cdp.detach()
    },
  }
  cdp.on('WebAuthn.credentialAdded', (e) => {
    result.registered =
      e.authenticatorId === authenticatorId &&
      e.credential.isResidentCredential &&
      e.credential.rpId === rpID
  })
  cdp.on('WebAuthn.credentialAsserted', (e) => {
    result.asserted = e.authenticatorId === authenticatorId && e.credential.rpId === rpID
  })
  return result
}

async function passkeys(page: Page) {
  const device = await virtualAuthenticator(page, 'localhost')
  await page.goto(origin + '/#today')
  await pair(page)
  await page.getByLabel('今日消息', { exact: true }).waitFor()
  await page.getByRole('link', { name: '设置', exact: true }).click()
  await button(page, '登录与安全').click()
  const original = '测试电脑'
  const renamed = '我的笔记本'
  await page.getByLabel('通行密钥名称').fill(original)
  await button(page, '创建 Passkey').click()
  await page.getByText(original, { exact: true }).waitFor()
  assert.ok(device.registered, '应在平台验证器中创建 localhost 可发现凭据')
  await button(page, '重命名').click()
  await page.getByLabel('新名称').fill(renamed)
  await button(page, '保存名称').click()
  await page.getByText(renamed, { exact: true }).waitFor()
  assert.equal(await page.getByText(original, { exact: true }).count(), 0)
  await narrow(page, '通行密钥管理')
  await signOut(page)
  await narrow(page, '登录')
  await button(page, '使用 Passkey 登录').click()
  await page.locator('.shell').waitFor()
  assert.ok(device.asserted, '应由平台验证器完成登录验证')
  const saved = await page.request.get(origin + '/api/passkeys')
  assert.equal(saved.status(), 200)
  const { keys } = await saved.json()
  assert.equal(keys.length, 1)
  assert.equal(keys[0].name, renamed)
  assert.equal(keys[0].rpID, 'localhost')
  assert.ok(keys[0].current && keys[0].lastUsedAt)
  await button(page, '登录与安全').click()
  await page.getByText(renamed, { exact: true }).waitFor()
  await capture(page, 'passkeys')
  await button(page, '删除').click()
  await button(page, '确认删除').click()
  // The session issued with the removed credential must have been revoked.
  await page.getByLabel('配对码', { exact: true }).waitFor()
  assert.equal((await page.request.get(origin + '/api/passkeys')).status(), 401)
  await pair(page)
  const list = await page.request.get(origin + '/api/passkeys')
  assert.equal(list.status(), 200)
  assert.deepEqual((await list.json()).keys, [])
  await device.close()
  console.log('通行密钥创建、改名、登录、删除和配对恢复通过')
}

async function domainPasskeys(browser: Browser) {
  const rpID = 'brain.example.test'
  const domain = 'https://' + rpID
  const security = domain + '/#settings/security'
  const dir = join(root, 'fixed-domain')
  process.env.MYBRAIN_PASSKEY_RP_ID = rpID
  const server = await buildApp(dir, domain)
  const db = authDB(dir)
  const context = await browser.newContext({ viewport, locale: 'zh-CN', serviceWorkers: 'block' })
  try {
    // Keep both origins inside this temporary app. Chrome supplies the actual
    // Origin, cookies and WebAuthn responses without DNS or a real certificate.
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== domain && url.origin !== origin) return route.abort()
      const method = request.method()
      if (method !== 'GET' && method !== 'POST') return route.abort()
      const response = await server.inject({
        method,
        url: url.pathname + url.search,
        headers: { ...(await request.allHeaders()), host: url.host },
        payload: request.postDataBuffer() ?? undefined,
      })
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(response.headers)) {
        if (value != null && name !== 'content-length') headers[name] = String(value)
      }
      await route.fulfill({ status: response.statusCode, headers, body: response.rawPayload })
    })
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const link = page.locator(`a[href="${security}"]`)
    await page.goto(origin + '/#settings/security')
    await link.waitFor()
    assert.equal(await button(page, '使用 Passkey 登录').count(), 0)
    await pair(page, db)
    await link.waitFor()
    assert.equal(await button(page, '创建 Passkey').count(), 0)

    await link.click()
    await page.waitForURL(security)
    await button(page, '使用 Passkey 登录').waitFor()
    const device = await virtualAuthenticator(page, rpID)
    await pair(page, db)
    await page.getByLabel('通行密钥名称').fill('域名测试设备')
    await button(page, '创建 Passkey').click()
    await page.getByText('域名测试设备', { exact: true }).waitFor()
    assert.ok(device.registered, '应在指定域名下创建可发现凭据')
    await signOut(page)
    await button(page, '使用 Passkey 登录').click()
    await page.locator('.shell').waitFor()
    assert.ok(device.asserted, '应使用指定域名的凭据登录')
    const session = (await context.cookies(domain)).find((cookie) => cookie.name === 'mb')
    assert.ok(session?.domain === rpID && session.secure && session.httpOnly)
    const { keys } = await page.evaluate(async () => (await fetch('/api/passkeys')).json())
    assert.equal(keys.length, 1)
    assert.equal(keys[0].rpID, rpID)
    assert.ok(keys[0].current && keys[0].lastUsedAt)
    await device.close()
    console.log('固定域名下的本地入口引导、HTTPS 通行密钥注册、退出与重新登录通过')
  } finally {
    await context.close()
    await server.close()
    db.close()
    delete process.env.MYBRAIN_PASSKEY_RP_ID
  }
}

async function today(page: Page) {
  const work = '今天有哪些事情需要优先推进？'
  const personal = '个人项目和工作项目还有哪些未完成的事？'
  const input = page.getByLabel('今日消息', { exact: true })
  async function send(text: string) {
    await input.fill(text)
    await button(page, '发送今日消息').click()
    if (text === '/reset') await page.locator('.today-chat-boundary').waitFor()
    else await page.locator('.today-chat-log .bubble.user').filter({ hasText: text }).waitFor()
  }
  // Create two groups using the regular API. They share one timeline.
  async function post(path: string, data: object) {
    const response = await page.request.post(origin + '/api/work/' + path, { headers: { origin }, data })
    assert.ok(response.ok(), path)
    return response.json()
  }
  const projects = [
    ['移动端重构', '#506bea', '检查登录超时的修复结果', 'review', '工作'],
    ['读书计划', '#17a987', '整理读书笔记', 'doing', '个人'],
  ]
  for (const [name, color, title, status, groupName] of projects) {
    const project = await post('projects', { name, color, groupName })
    await post('issues', { projectId: project.id, title, status })
  }
  await page.reload()
  await page.locator('aside nav a[href="#projects"]').click()
  for (const [name, , , , groupName] of projects) {
    const group = page
      .locator('.projectGroup')
      .filter({ has: page.getByRole('heading', { name: groupName }) })
    await group.getByText(name, { exact: true }).waitFor()
    const side = page.locator('aside .sideGroup').filter({ hasText: groupName })
    const link = side.getByRole('link', { name, exact: true })
    await link.waitFor()
    await side.locator('summary').click()
    await link.waitFor({ state: 'hidden' })
    await side.locator('summary').click()
    await link.waitFor()
  }
  const retired = await page.request.get(origin + '/api/personal/today')
  assert.equal(retired.status(), 404)
  await page.locator('aside nav a[href="#today"]').click()
  await input.waitFor()
  await send(work)
  const reply = page
    .locator('.today-chat-log .bubble.assistant')
    .filter({ hasText: '移动端重构' })
    .filter({ hasText: '读书计划' })
  await reply.waitFor()
  await page.reload()
  await page.getByText(work, { exact: true }).waitFor()
  await reply.waitFor()
  const steps = page.locator('.today-chat-log .chatSteps')
  const summary = steps.locator(':scope > summary')
  await summary.click()
  await steps.locator('ol').getByText('查看项目进展', { exact: true }).waitFor()
  await summary.click()
  assert.equal(await steps.getAttribute('open'), null)
  await narrow(page, '今日对话')
  await capture(page, 'chat-updated')
  await send('/reset')
  await page.reload()
  await page.locator('.today-chat-boundary').waitFor()
  await page.getByText(work, { exact: true }).waitFor()
  await send(personal)
  await reply.nth(1).waitFor()
  await page.reload()
  await page.getByText(work, { exact: true }).waitFor()
  await page.locator('.today-chat-boundary').waitFor()
  await page.getByText(personal, { exact: true }).waitFor()
  assert.equal(await reply.count(), 2)
  // A full page of newer turns should not make the earlier timeline inaccessible.
  for (let i = 1; i <= 25; i++) {
    const reply = await page.request.post(origin + '/api/work/chat', {
      headers: { origin },
      data: { text: '第' + i + '次本地核对' },
    })
    assert.equal(reply.status(), 200)
  }
  await page.reload()
  await page.getByText('第25次本地核对', { exact: true }).waitFor()
  assert.equal(await page.getByText(work, { exact: true }).count(), 0)
  await button(page, '查看更早的消息').click()
  await page.getByText(work, { exact: true }).waitFor()
  await page.locator('.today-chat-boundary').waitFor()
  assert.equal(await page.locator('.today-chat-log .bubble.user').count(), 27)
  console.log('项目分组、统一今日对话、活动记录展开、重置与历史翻页通过')
}

try {
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  origin = address.replace('127.0.0.1', 'localhost')
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chrome) ? { executablePath: chrome } : {}),
  })
  const page = await browser.newPage({ viewport, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await passkeys(page)
  await today(page)
  assert.deepEqual(errors, [])
  await domainPasskeys(browser)
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  rmSync(root, { recursive: true, force: true })
}
