/**
 * Run after `pnpm build`. Use a disposable home and HTTP listener. No worker,
 * OAuth, external PR, image API or real project data is involved.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import type { Browser, Page } from 'playwright'
import sharp from 'sharp'
import type { AppData } from '../server/contracts.ts'

if (!existsSync('dist/index.html')) throw Error('先运行 pnpm build，再运行 pnpm e2e。')
const root = mkdtempSync(join(tmpdir(), 'mybrain-browser-'))
const assets = resolve('.mybrain')
const poster = existsSync(join(assets, 'companion', 'idle.png'))
const animation = existsSync(join(assets, 'companion', 'idle.webm'))
process.env.MYBRAIN_HOME = root
process.env.CODEX_HOME = join(root, 'codex')
const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const { openSpace, setSecret } = await import('../server/db.ts')
const { tick } = await import('../server/evidence.ts')
const app = await buildApp(root, undefined, assets)
const auth = authDB(root)
const projectName = '浏览器验收项目'
const memo = '移动端登录偶尔超时'
let browser: Browser | undefined
let address = ''

async function snapshot(page: Page) {
  const res = await page.request.get(address + '/api/work/today')
  assert.equal(res.status(), 200)
  return (await res.json()) as AppData
}

async function connect(page: Page) {
  await page.goto(address)
  await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
  await page.getByRole('button', { name: '配对此设备' }).click()
  await page.locator('.today').waitFor()
}

async function openNavigation(page: Page) {
  const toggle = page.getByRole('button', { name: '打开导航' })
  if ((await toggle.isVisible()) && !(await page.locator('.shell.opened').count())) await toggle.click()
}

async function navigate(page: Page, hash: string) {
  await openNavigation(page)
  await page
    .locator('aside a[href="#' + hash + '"]')
    .last()
    .click()
  await page.waitForURL(address + '/#' + hash)
}

async function fits(page: Page, label: string) {
  const { screen, width } = await page.evaluate(() => ({
    screen: window.innerWidth,
    width: document.documentElement.scrollWidth,
  }))
  assert.ok(width <= screen + 1, label + ' 横向溢出 ' + width + ' > ' + screen)
}

async function checkAppearance(page: Page, phone: boolean) {
  const themed = (theme: string) =>
    page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme)
  await themed('dark')
  await openNavigation(page)
  await page.getByRole('button', { name: '切换到浅色模式' }).click()
  await themed('light')
  await page.reload()
  await page.locator('.today').waitFor()
  await themed('light')
  await navigate(page, 'settings')
  const picker = page.getByRole('group', { name: '外观模式' })
  await picker.getByRole('button', { name: '深色' }).click()
  await page.emulateMedia({ colorScheme: 'light' })
  await themed('dark')
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark')
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#10141e')
  await fits(page, '外观设置')
  await picker.getByRole('button', { name: '跟随系统' }).click()
  await themed('light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await themed('dark')
  if (!phone) await page.emulateMedia({ colorScheme: 'light' })
  await themed(phone ? 'dark' : 'light')
  await navigate(page, 'today')
  await page.locator('.today').waitFor()
}

async function todayLayout(page: Page, phone: boolean) {
  const input = page.getByLabel('今日消息', { exact: true })
  await input.waitFor()
  assert.equal(await page.locator('button.scope, .today .quick, .today .issueRow').count(), 0)
  assert.equal(await page.getByText('快速记录', { exact: true }).count(), 0)
  const banner = await page.locator('.today .hero').boundingBox()
  const compose = await input.boundingBox()
  const screen = page.viewportSize()!
  assert.ok(banner && compose && banner.y + banner.height <= compose.y)
  assert.ok(
    compose.y > screen.height / 2 && compose.y + compose.height <= screen.height + 1,
    '大对话框的输入区应在首屏下半部',
  )
  if (phone) assert.ok(banner.y + banner.height / 2 < screen.height / 2, '手机上的白龙简报应在上半屏')
  const overview = page.getByRole('button', { name: '今日概览', exact: true })
  await overview.click()
  const panel = page.locator('dialog.overviewPanel[open]')
  await panel.getByRole('heading', { name: '今日焦点' }).waitFor()
  await panel.getByRole('heading', { name: '白龙的建议' }).waitFor()
  await panel.getByRole('heading', { name: '项目进度' }).waitFor()
  await fits(page, '今日概览')
  await panel.evaluate(async (panel) => {
    await Promise.all(panel.getAnimations().map((a) => a.finished))
  })
  const bounds = await panel.boundingBox()
  assert.ok(bounds && bounds.x >= -1 && bounds.x + bounds.width <= screen.width + 1)
  if (!phone) assert.ok(bounds.x > screen.width / 2, '桌面概览应从右边打开')
  await panel.getByRole('button', { name: '关闭概览' }).click()
  await panel.waitFor({ state: 'hidden' })
  assert.equal(await overview.getAttribute('aria-expanded'), 'false')
}

async function heroToggle(page: Page, phone: boolean) {
  const hero = page.locator('.today .hero')
  await hero.waitFor()
  const toggle = hero.locator('.heroToggle')
  const animate = () =>
    hero.evaluate(async (el) => {
      const animations = el.getAnimations()
      await Promise.all(animations.map((a) => a.finished))
      return animations.length
    })
  const original = page.viewportSize()!
  for (const viewport of phone ? [{ width: 320, height: 568 }, original] : [original]) {
    await page.setViewportSize(viewport)
    await animate()
    const full = await hero.boundingBox()
    const button = await toggle.boundingBox()
    const pet = await hero.locator('.pet').boundingBox()
    assert.ok(full && button && pet && button.width >= 44 && button.height >= 44)
    assert.ok(full.x + full.width - button.x - button.width <= 8)
    assert.ok(full.y + full.height - button.y - button.height <= 8)
    assert.ok(pet.x + pet.width <= button.x || pet.y + pet.height <= button.y + 1)
    const content = await hero.locator('.heroText').innerText()
    for (let i = 0; i < 2; i++) {
      await hero.getByRole('button', { name: '收起白龙简报', expanded: true }).click()
      assert.equal((await animate()) > 0, !phone, '简报收起动画应遵循减少动态设置')
      const compact = await hero.boundingBox()
      const avatar = await hero.locator('.pet').boundingBox()
      const text = await hero.locator('.heroText').boundingBox()
      const expand = hero.getByRole('button', { name: '展开白龙简报', expanded: false })
      const target = await expand.boundingBox()
      assert.ok(compact && avatar && text && target && compact.height < full.height * 0.6)
      assert.ok(avatar.width < pet.width && Math.abs(avatar.width - avatar.height) < 1)
      assert.ok(text.x + text.width <= avatar.x && avatar.x + avatar.width <= target.x)
      assert.ok(await hero.locator('.eyebrow').isHidden())
      for (const selector of ['h1', 'p']) {
        const singleLine = await hero.locator(selector).evaluate((line) => {
          const style = getComputedStyle(line)
          return (
            Math.abs(line.clientHeight - parseFloat(style.lineHeight)) < 1 &&
            style.overflow === 'hidden' &&
            style.textOverflow === 'ellipsis'
          )
        })
        assert.ok(singleLine)
      }
      await expand.click()
      assert.equal((await animate()) > 0, !phone, '简报展开动画应遵循减少动态设置')
      assert.equal((await hero.boundingBox())?.height, full.height)
      assert.equal(await hero.locator('.heroText').innerText(), content)
    }
  }
}

async function companion(page: Page, mobile: boolean) {
  const pet = page.locator('.today .hero .pet')
  await pet.waitFor()
  if (animation && !mobile) {
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('.hero video[data-mood="idle"]')
      return !!video && video.readyState >= 2 && video.videoWidth > 0
    })
  } else if (poster && mobile) {
    await page.waitForFunction(
      () => !!document.querySelector<HTMLImageElement>('.hero .pet img')?.naturalWidth,
    )
    assert.equal(await pet.locator('canvas, video').count(), 0, '减少动态时只显示静态表情')
  }
  const surface =
    animation &&
    !mobile &&
    (await page.evaluate(() => 'requestVideoFrameCallback' in HTMLVideoElement.prototype))
      ? await pet.locator('canvas[data-ready="idle"]').elementHandle()
      : null
  const first = await pet.boundingBox()
  const viewport = page.viewportSize()!
  assert.ok(first && first.width > 30 && first.height > 30)
  const center = first.x + first.width / 2
  assert.ok(
    center > 0 && center < viewport.width && first.y + first.height / 2 < viewport.height,
    '白龙应在首屏内',
  )
  await pet.click()
  await pet.getByText('我在！').waitFor()
  if (animation && !mobile && existsSync(join(assets, 'companion', 'happy.webm'))) {
    await page.waitForFunction(
      () => !!document.querySelector<HTMLVideoElement>('.hero video[data-mood="happy"]')?.videoWidth,
    )
    if (surface) {
      await pet.locator('canvas[data-ready="happy"]').waitFor()
      assert.ok(await surface.evaluate((layer) => layer.isConnected), '切换表情时应保留同一绘制层')
    }
  }
  const next = await pet.boundingBox()
  assert.ok(
    next && Math.abs(next.x - first.x) < 2 && Math.abs(next.y - first.y) < 2,
    '切换动作后白龙的锚点发生偏移',
  )
}

async function send(page: Page, text: string) {
  await page.getByLabel('项目消息').fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('.bubble.user').filter({ hasText: text }).first().waitFor()
}

async function desktop(page: Page) {
  await page.getByRole('button', { name: '创建第一个项目' }).click()
  const dialog = page.locator('dialog[open]')
  await dialog.getByLabel('项目名称').fill(projectName)
  await dialog.getByLabel('项目分组').fill('工作')
  await dialog.getByLabel('项目简介').fill('测试项目说明')
  await dialog.locator('button[type="submit"]').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('heading', { name: projectName }).waitFor()
  await page.getByRole('button', { name: '存为备忘', exact: true }).click()
  await send(page, memo)
  await page.locator('.bubble.assistant').filter({ hasText: '记下了' }).waitFor()
  const initial = await snapshot(page)
  assert.equal(initial.projects[0].groupName, '工作')
  assert.equal(initial.issues.length, 1)
  assert.equal(initial.issues[0].status, 'inbox')
  assert.equal(initial.memories.length, 1)
  assert.equal(initial.issues[0].sourceId, initial.memories[0].sourceId)
  assert.equal(initial.runs.length, 0)
  await page.getByRole('button', { name: '绑定仓库' }).click()
  await dialog.getByLabel('GitHub 仓库').fill('example/mobile')
  await dialog.getByRole('button', { name: '绑定仓库' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '已绑定 1 个仓库' }).click()
  await dialog.getByRole('link', { name: 'example/mobile' }).waitFor()
  await dialog.getByRole('button', { name: '关闭' }).click()
  // Cover the legacy settings approval list separately from inline tool
  // approvals, which require the simulated connected model in chatgpt-e2e.
  const change = await page.request.post(address + '/api/work/settings/propose', {
    headers: { origin: address },
    data: { digestTime: '09:00', weekends: false },
  })
  assert.ok(change.ok())
  await navigate(page, 'settings')
  await page.locator('.ext-pending').getByText('09:00', { exact: true }).waitFor()
  assert.equal((await snapshot(page)).settings.digestTime, '08:30')
  await page.getByRole('button', { name: '确认应用' }).click()
  await page.locator('.ext-pending').waitFor({ state: 'hidden' })
  const settings = (await snapshot(page)).settings
  assert.equal(settings.digestTime, '09:00')
  assert.equal(settings.weekends, false)
  await page.keyboard.press('Control+k')
  await dialog.getByPlaceholder('搜索项目、事项、执行记录、记忆和对话').fill('登录')
  await dialog.getByText(memo, { exact: false }).first().waitFor()
  await dialog.getByLabel('关闭').click()
  await navigate(page, 'issues')
  await page.getByRole('button', { name: '看板' }).click()
  await page.locator('.board').getByText(memo).waitFor()
  await page.getByRole('button', { name: '列表' }).click()
  await page.getByLabel('完成事项').click()
  await page.getByLabel('重新打开').waitFor()
  assert.equal((await snapshot(page)).issues[0].status, 'done')
  await page.getByLabel('重新打开').click()
  await page.getByLabel('完成事项').waitFor()
  assert.equal((await snapshot(page)).issues[0].status, 'todo')
}

// Advance only the reminder scheduler. Feed it a completed but unrelated PR.
// Its evidence should be visible to the separately paired phone after restart.
async function overnight() {
  const ctx = openSpace('work', root)
  try {
    setSecret(ctx, 'github', 'simulated-token')
    const date = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
    const night = Date.parse(date + 'T23:00:00+08:00') + 86400000
    const morning = night + 10 * 3_600_000
    const stamp = new Date(night - 60_000).toISOString()
    const hooks = {
      fetcher: async (url: string) =>
        Response.json(
          url.includes('state=open')
            ? []
            : [
                {
                  number: 13,
                  title: 'Update documentation',
                  body: null,
                  head: { ref: 'docs' },
                  state: 'closed',
                  updated_at: stamp,
                  merged_at: stamp,
                },
              ],
        ),
    }
    await tick(ctx, night, hooks)
    await tick(ctx, morning - 600_000, hooks)
    await tick(ctx, morning, hooks)
    await tick(ctx, morning + 60_000, hooks)
  } finally {
    ctx.db.close()
  }
}

async function mobile(page: Page) {
  await navigate(page, 'today')
  await page.getByRole('button', { name: '今日概览', exact: true }).click()
  const panel = page.locator('dialog.overviewPanel[open]')
  await panel.locator('.issueRow').getByText(memo).waitFor()
  const reminder = panel.locator('.suggestion').filter({ hasText: '暂未找到' })
  assert.equal(await reminder.count(), 1)
  await reminder.click()
  const dialog = page.locator('dialog[open]:not(.overviewPanel)')
  const evidence = await dialog.locator('.evidence').first().innerText()
  for (const clue of [memo, 'example/mobile', '近 7 天'])
    assert.ok(evidence.includes(clue), '提醒缺少核查依据 ' + clue)
  await dialog.getByLabel('关闭').click()
  if (await panel.isVisible()) await panel.getByRole('button', { name: '关闭概览' }).click()
  assert.equal((await snapshot(page)).runs.length, 0)
  await navigate(page, 'settings')
  await page.getByLabel('晨报时间').waitFor()
  assert.equal(await page.getByLabel('晨报时间').inputValue(), '09:00')
  assert.equal(await page.getByRole('switch', { name: '周末提醒' }).getAttribute('aria-checked'), 'false')
  const dream = page.getByRole('switch', { name: '整理 Codex 会话' })
  assert.equal(await dream.getAttribute('aria-checked'), 'false')
  await dream.click()
  await page.getByRole('button', { name: '预览变更' }).click()
  const apply = page.getByRole('button', { name: '确认应用' })
  await apply.waitFor()
  assert.equal((await snapshot(page)).settings.codexSessions, false)
  await apply.click()
  await page.getByRole('button', { name: '立即整理' }).click()
  await page.getByText('请先在项目里绑定本地 Git 仓库。').waitFor()
  await fits(page, '手机设置')
  await navigate(page, 'album')
  const png = await sharp({ create: { width: 24, height: 16, channels: 3, background: 'white' } })
    .png()
    .toBuffer()
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'layout.png', mimeType: 'image/png', buffer: png })
  await page.getByText('layout.png').click()
  await page.getByRole('button', { name: '编辑新版本' }).click()
  await page.getByText('付费生图已关闭', { exact: false }).waitFor()
  await fits(page, '手机相簿')
  await navigate(page, 'projects')
  const card = page.locator('.card').filter({ hasText: projectName })
  await card.getByText('测试项目说明').waitFor()
  await card.getByText('example/mobile', { exact: true }).waitFor()
  await page
    .locator('.projectGroup')
    .filter({ hasText: '工作' })
    .getByText(projectName, { exact: true })
    .waitFor()
  await fits(page, '手机项目分组')
}

async function conversationScroll(page: Page, phone: boolean) {
  const log = page.locator('.today-chat-log')
  const rail = log.locator('.chatScrollRail')
  const composer = page.locator('.todayComposer')
  const latest = page.getByRole('button', { name: '回到最新消息' })
  await page.locator('.today-chat-log[aria-busy=false]').waitFor()
  await page.locator('.today .hero').evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished))
  })
  await latest.waitFor({ state: 'hidden' })
  const fixed = (await composer.boundingBox())!
  const area = (await log.boundingBox())!
  assert.ok(area.y + area.height <= fixed.y)
  if (phone) {
    assert.equal(await rail.boundingBox(), null)
    const session = await page.context().newCDPSession(page)
    const x = area.x + area.width / 2
    const y = area.y + area.height / 4
    try {
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (let i = 1; i <= 5; i++)
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: y + (i * area.height) / 10 }],
        })
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await latest.waitFor()
    } finally {
      await session.detach()
    }
    assert.equal((await composer.boundingBox())?.y, fixed.y)
    return
  }

  const original = page.viewportSize()!
  const turns = log.locator('.turns')
  await page.mouse.move(0, 0)
  for (const size of [{ ...original, width: 780 }, original]) {
    await page.setViewportSize(size)
    const bar = (await rail.boundingBox())!
    const column = (await turns.boundingBox())!
    const bounds = (await log.boundingBox())!
    const gap = bar.x + bar.width / 2 - (column.x + column.width)
    assert.ok(Math.abs(gap - 16) <= 1 && bar.width >= 20)
    assert.ok(bar.y >= bounds.y && bar.y + bar.height <= bounds.y + bounds.height)
    assert.ok(bar.x + bar.width <= bounds.x + bounds.width)
    assert.equal(await log.evaluate((el) => getComputedStyle(el).scrollbarWidth), 'none')
    await fits(page, '消息滚动条')
  }
  const appearance = (opacity: string, width: string) =>
    page.waitForFunction(
      ([opacity, width]) =>
        getComputedStyle(document.querySelector('.chatScrollRail')!).opacity === opacity &&
        getComputedStyle(document.querySelector('.chatScrollThumb')!, '::before').width === width,
      [opacity, width],
      { timeout: 4000 },
    )
  await appearance('0', '4px')
  const thumb = (await rail.locator('.chatScrollThumb').boundingBox())!
  const column = (await turns.boundingBox())!
  // Start inside the expanded hit target, outside the painted 4px thumb.
  await page.mouse.move(thumb.x + 3, thumb.y + thumb.height / 2)
  await appearance('1', '6px')
  await page.mouse.down()
  await page.mouse.move(thumb.x - 40, area.y + area.height / 3, { steps: 5 })
  const start = await page.evaluate(() => performance.now())
  await page.mouse.up()
  await latest.waitFor()
  await appearance('0', '4px')
  assert.ok((await page.evaluate(() => performance.now())) - start >= 1450)
  assert.equal((await turns.boundingBox())?.width, column.width)
  const middle = area.y + area.height / 2
  for (const x of [area.x + 5, thumb.x + 12, area.x + area.width - 5]) {
    const before = await log.evaluate((el) => el.scrollTop)
    const overThumb = x === thumb.x + 12
    const current = (await rail.locator('.chatScrollThumb').boundingBox())!
    await page.mouse.move(x, overThumb ? current.y + current.height / 2 : middle)
    await page.mouse.wheel(0, 100)
    await page.waitForFunction((top) => document.querySelector('.today-chat-log')!.scrollTop > top, before)
    if (!overThumb) await appearance('1', '4px')
  }
  await log.focus()
  await page.keyboard.press('End')
  await latest.waitFor({ state: 'hidden' })
  await page.keyboard.press('PageUp')
  await latest.waitFor()
  assert.equal((await composer.boundingBox())?.y, fixed.y)
}

async function todayConversation(page: Page, phone: boolean) {
  // Hold back the persisted history to check the full live message first.
  const endpoint = address + '/api/work/chat'
  const release = Promise.withResolvers<void>()
  const question = '帮我检查项目进展'
  const answer = '第一段\n\n' + '项目进展 🐉\n'.repeat(32) + '**报告结束**'
  const operation = {
    id: 'preview',
    title: '核对代码变更',
    state: 'pending',
    detail: '文件变更\n'.repeat(32),
  }
  let posts = 0
  await page.route(endpoint, async (route) => {
    if (route.request().method() === 'POST') {
      posts++
      const events =
        posts === 1
          ? [{ delta: answer }, { done: true, userId: 1, replyId: 2 }]
          : [{ delta: '收到' }, { done: true, userId: 3, replyId: 4 }]
      return route.fulfill({
        contentType: 'application/x-ndjson',
        body: events.map((event) => JSON.stringify(event)).join('\n'),
      })
    }
    if (posts) await release.promise
    const messages = [
      { id: 1, role: 'user', text: question },
      { id: 2, role: 'assistant', text: answer, operations: [operation] },
      { id: 3, role: 'user', text: answer },
      { id: 4, role: 'assistant', text: '收到' },
    ].slice(0, posts * 2)
    await route.fulfill({ json: { messages, hasMore: false, expiresAt: null } })
  })
  try {
    await navigate(page, 'today')
    const log = page.getByRole('log')
    const input = page.getByLabel('今日消息', { exact: true })
    await log.locator('.today-chat-empty h2').waitFor()
    assert.ok(await log.locator('.chatScrollRail').evaluate((el) => el.hasAttribute('hidden')))
    await input.fill(question)
    const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
    const fading =
      !reduced &&
      page.waitForFunction(() =>
        Array.from(document.querySelectorAll('.chatMarkdown [data-reveal]')).some((el) => {
          const opacity = Number(getComputedStyle(el).opacity)
          return el.getAnimations().length && opacity > 0 && opacity < 1
        }),
      )
    await input.press('Enter')
    if (fading) await fading
    const expandBanner = page.getByRole('button', { name: '展开白龙简报' })
    await expandBanner.waitFor()
    const toggle = log.getByRole('button', { name: /(?:展开|收起)全文/ })
    const live = await log.locator('.chatMarkdown').elementHandle()
    await log.locator('strong').filter({ hasText: '报告结束' }).waitFor()
    if (reduced) assert.equal(await log.locator('[data-reveal]').count(), 0)
    assert.equal(await toggle.count(), 0)
    assert.equal(await log.locator('.chatFold').count(), 0)
    assert.ok(await live.evaluate((el) => el.scrollHeight > 400 && el.scrollHeight <= el.clientHeight + 1))
    await log.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.getByRole('button', { name: '回到最新消息' }).waitFor()
    release.resolve()
    const card = log.getByRole('article', { name: operation.title })
    await card.waitFor()
    assert.equal(await log.locator('.bubble').count(), 2)
    assert.ok(await live.evaluate((el) => el.isConnected), '流式正文和历史应复用同一节点')
    assert.equal(await log.locator('[data-reveal]').count(), 0)
    assert.equal(await toggle.count(), 0)
    assert.equal(await log.locator('.chatFold').count(), 1)
    assert.equal(await log.evaluate((el) => el.scrollTop), 0)
    assert.equal(await card.getByRole('button', { name: '确认执行' }).count(), 0)
    await log.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    await page.getByRole('button', { name: '回到最新消息' }).waitFor({ state: 'hidden' })
    const before = await card.boundingBox()
    await card.getByRole('button', { name: '展开核对详情' }).click()
    await page.getByRole('button', { name: '回到最新消息' }).waitFor()
    const after = await card.boundingBox()
    assert.ok(before && after && Math.abs(before.y - after.y) < 2, '展开时保留阅读位置')
    await card.getByRole('button', { name: '确认执行' }).waitFor()
    await card.getByRole('button', { name: '收起核对详情' }).click()
    await card.getByRole('button', { name: '展开核对详情' }).waitFor()
    assert.equal(await card.getByRole('button', { name: '确认执行' }).count(), 0)
    await expandBanner.click()
    await input.fill(answer)
    await input.press('Enter')
    await log.getByText('收到', { exact: true }).waitFor()
    const longQuestion = log.locator('.bubble.user').last()
    assert.equal(await longQuestion.textContent(), answer)
    assert.equal(await toggle.count(), 0)
    assert.equal(await longQuestion.locator('.chatFold').count(), 0)
    assert.ok(
      await longQuestion.evaluate((el) => el.scrollHeight > 400 && el.scrollHeight <= el.clientHeight + 1),
    )
    assert.ok(await page.getByRole('button', { name: '收起白龙简报' }).isVisible())
    assert.equal(posts, 2)
    await fits(page, '今日长消息')
    await conversationScroll(page, phone)
  } finally {
    release.resolve()
    await page.unroute(endpoint)
  }
}

async function exercise(browser: Browser, phone: boolean) {
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    locale: 'zh-CN',
    colorScheme: 'dark',
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: phone ? 'reduce' : 'no-preference',
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(10_000)
  try {
    await connect(page)
    await checkAppearance(page, phone)
    await heroToggle(page, phone)
    await companion(page, phone)
    await fits(page, '今日')
    await todayLayout(page, phone)
    if (!phone) await desktop(page)
    await navigate(page, 'memory')
    await page.getByPlaceholder('搜索记忆…').fill('登录')
    await page.locator('.memory').getByText(memo, { exact: true }).first().waitFor()
    await fits(page, '记忆')
    if (phone) await mobile(page)
    await todayConversation(page, phone)
    await page.waitForFunction(() => !!navigator.serviceWorker?.controller)
    const cached = await page.evaluate(async () => {
      const names = await caches.keys()
      return (
        await Promise.all(
          names.map(async (n) => (await (await caches.open(n)).keys()).map((r) => new URL(r.url).pathname)),
        )
      ).flat()
    })
    assert.ok(cached.includes('/'))
    assert.ok(!cached.some((path) => path.startsWith('/api/')), 'Service Worker 不应缓存私人数据')
    assert.deepEqual(errors, [])
    console.log(phone ? '手机端验证通过' : '桌面端验证通过')
  } catch (e) {
    console.error(phone ? 'mobile' : 'desktop', page.url(), errors)
    throw e
  } finally {
    await context.close()
  }
}

try {
  address = await app.listen({ host: '127.0.0.1', port: 0 })
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chrome) ? { executablePath: chrome } : {}),
  })
  await exercise(browser, false)
  await overnight()
  await exercise(browser, true)
} finally {
  await browser?.close()
  await app.close()
  auth.close()
  rmSync(root, { recursive: true, force: true })
}
