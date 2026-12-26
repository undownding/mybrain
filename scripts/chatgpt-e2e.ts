/**
 * Follow a full browser redirect through localhost → mock identity provider →
 * 127.0.0.1 → localhost. No external auth, user files or model calls.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { chromium } from 'playwright'
import type { Browser } from 'playwright'
import type { AppData } from '../server/contracts.ts'

if (!existsSync('dist/index.html')) throw Error('先运行 pnpm build。')
const root = mkdtempSync(join(tmpdir(), 'mybrain-oauth-'))
process.env.MYBRAIN_HOME = root
process.env.CODEX_HOME = join(root, 'codex')
const issuer = 'https://auth.openai.com'
const clientId = 'oaiapp_test'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const starts: URLSearchParams[] = []
const original = globalThis.fetch
let exchanged = 0
let revoked = false
// Release each stage only after the previous one was observable in the UI.
const showTool = Promise.withResolvers<void>()
const showAnswer = Promise.withResolvers<void>()
const moreText = Promise.withResolvers<void>()
const finishText = Promise.withResolvers<void>()
let projectSearch: PromiseWithResolvers<void> | undefined
let cancelStarted = false
let cancelObserved = false
const seen: string[] = []
let nextTool: { name: string; args: object } | undefined
let fixtures = false
globalThis.fetch = async (input, options) => {
  const url = input instanceof Request ? input.url : String(input)
  const form = options?.body as URLSearchParams
  switch (url) {
    case issuer + '/api/accounts/oauth/token': {
      const params = starts[exchanged++]
      assert.ok(params)
      assert.equal(form.get('client_id'), clientId)
      assert.equal(form.get('code'), 'test-code-' + exchanged)
      assert.equal(form.get('redirect_uri'), params.get('redirect_uri'))
      assert.equal(
        createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),
        params.get('code_challenge'),
      )
      if (exchanged === 1) return new Response('mock-forbidden-secret', { status: 403 })
      const id = await new SignJWT({ nonce: params.get('nonce') })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setSubject('test-user')
        .setExpirationTime('5m')
        .sign(privateKey)
      return Response.json({
        id_token: id,
        scope: params.get('scope'),
        access_token: 'mock-access-secret',
        refresh_token: 'mock-refresh-secret',
        expires_in: 3600,
      })
    }
    case issuer + '/.well-known/openid-configuration':
      return Response.json({ issuer, jwks_uri: issuer + '/jwks', revocation_endpoint: issuer + '/revoke' })
    case issuer + '/jwks':
      return Response.json({ keys: [await exportJWK(publicKey)] })
    case issuer + '/revoke':
      assert.equal(form.get('token'), 'mock-refresh-secret')
      revoked = true
      return new Response('')
    case 'https://api.openai.com/v1/models':
      return Response.json({ models: [{ visibility: 'list', slug: 'test-model' }] })
    case 'https://api.openai.com/v1/responses': {
      if (fixtures) {
        const body = String(options?.body)
        seen.push(body)
        const request = JSON.parse(body)
        const last = request.input.at(-1)
        if (request.tools?.[0]?.type === 'web_search') {
          assert.deepEqual(request.input, [{ role: 'user', content: 'Node.js' }])
          assert.doesNotMatch(body, /演示项目|看看最新进展|SHARED_MARKER/)
          if (projectSearch) await projectSearch.promise
          const citation = { type: 'url_citation', url: 'https://nodejs.org/', title: 'Node.js 官网' }
          const data = [
            { type: 'response.web_search_call.completed', item_id: 'ws1' },
            { type: 'response.output_text.annotation.added', annotation: citation },
            { type: 'response.completed' },
          ]
          return new Response(data.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
        }
        if (last.content === '等待取消') {
          const signal = options!.signal!
          cancelStarted = true
          return new Promise<Response>((_, reject) => {
            const timeout = setTimeout(() => reject(Error('停止生成超时')), 10_000)
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timeout)
                cancelObserved = true
                reject(signal.reason)
              },
              { once: true },
            )
          })
        }
        const continuation = last.type === 'function_call_output'
        const result = continuation ? JSON.parse(last.output) : null
        const event =
          nextTool && !continuation
            ? {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                  type: 'function_call',
                  namespace: 'mybrain',
                  name: nextTool.name,
                  arguments: JSON.stringify(nextTool.args),
                  call_id: 'call_' + seen.length,
                  id: 'fc_' + seen.length,
                  status: 'completed',
                },
              }
            : {
                type: 'response.output_text.delta',
                delta:
                  result?.state === 'pending'
                    ? '请在操作卡片上核对并确认。'
                    : result?.sources?.length
                      ? '已核对公开资料 [1]。未核实 [2]。'
                      : '已收到消息。',
              }
        nextTool = undefined
        const data = [event, { type: 'response.completed' }]
          .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
          .join('')
        return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
      }
      const item = { type: 'function_call', name: 'set_mood', namespace: 'mybrain' }
      const stream = new ReadableStream({
        async start(controller) {
          const send = (event: object) =>
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'))
          await showTool.promise
          send({ type: 'response.output_item.added', output_index: 1, item })
          await showAnswer.promise
          send({
            type: 'response.output_item.done',
            output_index: 1,
            item: { ...item, arguments: '{"mood":"happy"}' },
          })
          send({
            type: 'response.output_item.added',
            item: { type: 'message', role: 'assistant', phase: 'final_answer' },
          })
          send({ type: 'response.output_text.delta', delta: '**今日测试结果**\n\n' + '正文\n'.repeat(60) })
          await moreText.promise
          send({ type: 'response.output_text.delta', delta: '更多内容\n'.repeat(20) + '中段结束' })
          await finishText.promise
          send({ type: 'response.output_text.delta', delta: '\n末段\n'.repeat(20) + '已就绪。' })
          send({ type: 'response.completed' })
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    default:
      throw Error('意外的网络请求')
  }
}

const { buildApp } = await import('../server/app.ts')
const { authDB, newCode } = await import('../server/pair.ts')
const app = await buildApp(root)
const auth = authDB(root)
let browser: Browser | undefined
try {
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const origin = address.replace('127.0.0.1', 'localhost')
  const settings = origin + '/#settings/connection'
  const chrome = process.env.CHROME_PATH || '/usr/bin/google-chrome'
  browser = await chromium.launch({
    headless: true,
    ...(existsSync(chrome) ? { executablePath: chrome } : {}),
  })
  const page = await browser.newPage({
    viewport: { width: 1400, height: 930 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin || url.origin === address) return route.continue()
    if (url.origin !== issuer || url.pathname !== '/api/accounts/authorize') return route.abort()
    const params = url.searchParams
    assert.equal(params.get('redirect_uri'), address + '/auth/callback')
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.ok(params.get('state') && params.get('nonce'))
    starts.push(params)
    const callback = new URL(params.get('redirect_uri')!)
    callback.search = new URLSearchParams({
      code: 'test-code-' + starts.length,
      state: params.get('state')!,
      client_id: clientId,
    }).toString()
    await route.fulfill({ status: 302, headers: { location: callback.href } })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const status = async () => {
    const result = await page.request.get(origin + '/api/work/agent-auth/status')
    assert.ok(result.ok())
    assert.doesNotMatch(await result.text(), /mock-.*-secret|test-code-|code_verifier|id_token/)
    return (await result.json()).state
  }
  await page.goto(settings)
  await page.getByLabel('配对码', { exact: true }).fill(newCode(auth))
  await button('配对此设备').click()
  const start = button('Continue with ChatGPT')
  await start.click()
  await page.locator('.ext-auth').getByText('授权未完成', { exact: true }).waitFor()
  await page.locator('.ext-auth').getByText(/403/).waitFor()
  assert.equal(page.url(), settings)
  assert.equal(await status(), 'failed')
  assert.doesNotMatch(await page.locator('body').innerText(), /mock-forbidden-secret/)
  await start.click()
  const connected = page.locator('.ext-auth').getByText('已连接 ChatGPT', { exact: true })
  await connected.waitFor()
  assert.equal(page.url(), settings)
  assert.equal(exchanged, 2)
  assert.notEqual(starts[0].get('state'), starts[1].get('state'))
  assert.notEqual(starts[0].get('code_challenge'), starts[1].get('code_challenge'))
  assert.equal(await status(), 'connected')
  assert.equal((await page.request.get(origin + '/api/personal/agent-auth/status')).status(), 404)
  await page.reload()
  await connected.waitFor()
  await page.getByText(/项目授权仅供白龙.*对话中使用/).waitFor()
  mkdirSync('test-results', { recursive: true })
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await page.screenshot({ path: 'test-results/chatgpt.png', animations: 'disabled' })
  await page.locator('aside nav a[href="#today"]').click()
  const composer = page.getByLabel('今日消息', { exact: true })
  const sent: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url() === origin + '/api/work/chat') sent.push(r.postDataJSON().text)
  })
  await composer.fill('看看最新进展')
  await button('发送今日消息').click()
  const steps = page.locator('.today-chat-log .chatSteps')
  const active = page.locator('.today-chat-log .chatSteps.active > summary')
  const motion = () => active.locator('.stepsLabel').evaluate((el) => getComputedStyle(el).animationName)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await active.filter({ hasText: '正在思考' }).waitFor()
  assert.notEqual(await motion(), 'none')
  await active.getByRole('timer').waitFor()
  await active.press('Enter')
  await steps.locator('ol').getByText('思考', { exact: true }).waitFor()
  await active.press('Space')
  assert.ok(await composer.isEditable())
  await composer.fill('/reset')
  await composer.press('Enter')
  await composer.press('Control+Enter')
  assert.ok(await button('发送今日消息').isDisabled())
  await composer.fill('下一条')
  await composer.press('Shift+Enter')
  await composer.pressSequentially('draft')
  assert.equal(await composer.inputValue(), '下一条\ndraft')
  showTool.resolve()
  await active.filter({ hasText: '调整白龙表情' }).waitFor()
  await active.getByText('mybrain.set_mood', { exact: true }).waitFor()
  assert.equal(await steps.getAttribute('open'), null)
  await active.click()
  await steps.locator('li[data-status="running"]').getByText('mybrain.set_mood', { exact: true }).waitFor()
  await page.locator('.today-chat-log .turns').screenshot({ path: 'test-results/activity.png' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await motion(), 'none')
  assert.equal(
    await steps
      .locator('.stepSpin')
      .first()
      .evaluate((el) => getComputedStyle(el).animationName),
    'none',
  )
  showAnswer.resolve()
  await page.locator('.today-chat-log .chatMarkdown strong').filter({ hasText: '今日测试结果' }).waitFor()
  const log = page.getByRole('log')
  await composer.press('Enter')
  assert.ok(await composer.isEditable())
  await log.evaluate((el) => {
    el.scrollTop = 50
  })
  const latest = button('回到最新消息')
  await latest.waitFor()
  moreText.resolve()
  await log.getByText(/中段结束/).waitFor()
  assert.equal(await log.evaluate((el) => el.scrollTop), 50)
  await latest.click()
  await latest.waitFor({ state: 'hidden' })
  finishText.resolve()
  await active.waitFor({ state: 'hidden' })
  await steps.locator('li[data-status="done"]').getByText('mybrain.set_mood', { exact: true }).waitFor()
  assert.equal(await steps.locator('.stepPreview').count(), 0)
  const idle = page.locator('.today-chat-log[aria-busy=false]')
  await idle.waitFor()
  await log.getByText(/已就绪。/).waitFor()
  assert.notEqual(await steps.getAttribute('open'), null)
  assert.equal(await log.locator('[data-reveal]').count(), 0)
  assert.ok(await log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 1))
  assert.equal(await composer.inputValue(), '下一条\ndraft')
  assert.ok(await button('发送今日消息').isEnabled())
  const composed = await composer.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true, bubbles: true }),
    ),
  )
  assert.ok(composed, 'IME Enter 交给输入法')
  assert.deepEqual(sent, ['看看最新进展'])
  fixtures = true
  await composer.press('Enter')
  await log.getByText('已收到消息。', { exact: true }).waitFor()
  await idle.waitFor()
  assert.deepEqual(sent, ['看看最新进展', '下一条\ndraft'])
  await page.reload()
  const firstSteps = steps.first()
  await firstSteps.locator('summary').filter({ hasText: '已思考' }).waitFor()
  assert.equal(await firstSteps.getAttribute('open'), null)
  await firstSteps.locator('summary').click()
  await firstSteps.getByText('mybrain.set_mood', { exact: true }).waitFor()
  await composer.fill('等待取消')
  await composer.press('Enter')
  await active.filter({ hasText: '正在思考' }).waitFor()
  await page.locator('.today-chat-log .chatSteps.active').getByText('思考', { exact: true }).waitFor({
    state: 'attached',
  })
  await composer.fill('取消时的草稿')
  assert.ok(cancelStarted)
  await button('停止生成').click()
  await idle.waitFor()
  assert.ok(cancelObserved)
  assert.equal(await composer.inputValue(), '取消时的草稿')
  assert.equal(sent.length, 3)
  const fail = Promise.withResolvers<void>()
  await page.route('**/api/work/chat', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await fail.promise
    await route.fulfill({ status: 503, json: { message: '模拟发送失败' } })
  })
  await composer.press('Enter')
  await button('停止生成').waitFor()
  await composer.fill('失败时的新草稿')
  fail.resolve()
  await page.getByRole('alert').filter({ hasText: '模拟发送失败' }).waitFor()
  await idle.waitFor()
  assert.equal(await composer.inputValue(), '失败时的新草稿')
  assert.ok(await button('发送今日消息').isEnabled())
  assert.equal(sent.length, 4)
  await page.unroute('**/api/work/chat')
  const snapshot = async (): Promise<AppData> => (await page.request.get(origin + '/api/work/today')).json()
  const create = await page.request.post(origin + '/api/work/projects', {
    headers: { origin },
    data: { name: '演示项目', groupName: '工作' },
  })
  assert.ok(create.ok())
  const projectId = (await create.json()).id
  await page.reload()
  async function submit(scope: 'today' | 'project', text: string, expected = 200) {
    const today = scope === 'today'
    const input = page.getByLabel(today ? '今日消息' : '项目消息', { exact: true })
    await input.fill(text)
    const endpoint = origin + '/api/work/' + (today ? 'chat' : 'conversations')
    const response = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === 'POST')
    await button(today ? '发送今日消息' : '发送').click()
    const result = await response
    assert.equal(result.status(), expected)
    assert.equal(await result.finished(), null)
    if (today) await page.locator('.today-chat-log[aria-busy="false"]').waitFor()
    else await page.locator('.chat .log[aria-busy=false]').waitFor()
    const request = result.request().postDataJSON()
    assert.equal(request.text, text)
    assert.ok(request.requestId)
    return request
  }
  const credential = '帮我设置生图 API Key 为 NOT_A_REAL_KEY_48817'
  async function rejectCredential(scope: 'today' | 'project') {
    const count = seen.length
    await submit(scope, credential, 400)
    await page.getByRole('link', { name: '设置连接', exact: true }).waitFor()
    assert.equal(seen.length, count)
    assert.doesNotMatch(await (await page.request.get(origin + '/api/work/chat')).text(), /NOT_A_REAL_KEY/)
    assert.doesNotMatch(JSON.stringify(await snapshot()), /NOT_A_REAL_KEY/)
  }
  const pending = page.locator('.chatOperation[data-state="pending"]')
  const applied = page.locator('.chatOperation[data-state="applied"]')
  const rejected = page.locator('.chatOperation[data-state="rejected"]')
  nextTool = { name: 'web_search', args: { query: 'Node.js' } }
  await submit('today', '查一下 Node.js 的最新版本')
  const source = page.getByRole('link', { name: /Node.js 官网/ })
  const citation = page.getByRole('link', { name: '[1]', exact: true })
  assert.equal(await source.getAttribute('href'), 'https://nodejs.org/')
  assert.equal(await citation.getAttribute('href'), 'https://nodejs.org/')
  assert.equal(await page.getByRole('link', { name: '[2]', exact: true }).count(), 0)
  await page.reload()
  assert.equal(await source.getAttribute('target'), '_blank')
  assert.match((await source.getAttribute('rel'))!, /noreferrer/)
  await rejectCredential('today')
  nextTool = { name: 'create_issue', args: { projectId, title: '复测移动端', status: 'todo' } }
  const todo = '请在演示项目新增待办复测移动端'
  // Drop the browser response after the server has committed the proposal.
  // Replaying this unchanged draft must not call the model or propose twice.
  await page.route(
    '**/api/work/chat',
    async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const result = await route.fetch()
      assert.ok(result.ok())
      await route.fulfill({ status: 503, json: { message: '测试响应丢失' } })
    },
    { times: 1 },
  )
  const lost = await submit('today', todo, 503)
  assert.equal(await page.getByLabel('今日消息', { exact: true }).inputValue(), todo)
  const attempts = seen.length
  const replay = await submit('today', todo)
  assert.equal(replay.requestId, lost.requestId)
  assert.equal(seen.length, attempts)
  assert.match(seen.at(-1)!, /function_call_output/)
  await pending.filter({ hasText: '复测移动端' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await pending.waitFor()
  assert.equal((await snapshot()).issues.length, 0)
  const bounds = await pending.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391)
  await page.screenshot({ path: 'test-results/tool-confirm-mobile.png', animations: 'disabled' })
  // A network error must leave a retryable decision on this same card.
  await page.route(
    '**/api/work/chat/actions',
    (route) => route.fulfill({ status: 503, json: { message: '测试请求未送达' } }),
    { times: 1 },
  )
  await pending.getByRole('button', { name: '确认执行' }).click()
  await pending.getByRole('alert').filter({ hasText: '测试请求未送达' }).waitFor()
  assert.equal((await snapshot()).issues.length, 0)
  const decision = page.waitForRequest(origin + '/api/work/chat/actions')
  await pending.getByRole('button', { name: '确认执行' }).click()
  const body = (await decision).postDataJSON()
  assert.ok(body.id)
  assert.deepEqual(body, { id: body.id, scope: 'today', decision: 'confirm' })
  await applied.waitFor()
  await page.reload()
  await applied.waitFor()
  assert.equal(await applied.getByRole('button').count(), 0)
  const issues = (await snapshot()).issues
  assert.equal(issues.length, 1)
  assert.equal(issues[0].title, '复测移动端')
  assert.equal(issues[0].projectId, projectId)
  nextTool = { name: 'create_issue', args: { projectId, title: '复测桌面端', status: 'todo' } }
  await submit('today', '请在演示项目新增待办复测桌面端')
  await pending.getByRole('button', { name: '取消' }).click()
  await rejected.waitFor()
  await page.reload()
  await rejected.waitFor()
  assert.equal((await snapshot()).issues.length, 1)

  nextTool = { name: 'create_issue', args: { projectId, title: '复测平板端', status: 'todo' } }
  await submit('today', '演示项目还需复测平板端，帮我建一条事项')
  await pending.waitFor()
  await submit('today', '/reset')
  await page.reload()
  await page.locator('.chatOperation[data-state="expired"]').filter({ hasText: '复测平板端' }).waitFor()
  assert.equal(await pending.count(), 0)
  assert.equal((await snapshot()).issues.length, 1)

  await page.setViewportSize({ width: 1400, height: 930 })
  const projectUrl = origin + '/#projects/' + projectId
  await page.goto(projectUrl)
  await rejectCredential('project')
  nextTool = { name: 'update_settings', args: { digestTime: '09:00', weekends: false } }
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const [liveReply] = await Promise.all([
    page.waitForSelector('.log .chatMarkdown:has([data-reveal])'),
    submit('project', '把工作日晨报安排在早上九点，周末停一下'),
  ])
  await pending.filter({ hasText: '09:00' }).waitFor()
  assert.ok(await liveReply.evaluate((el) => el.isConnected && !el.querySelector('[data-reveal]')))
  assert.equal(await page.locator('.log .bubble.assistant').count(), 1)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal((await snapshot()).settings.digestTime, '08:30')
  await page.reload()
  await pending.waitFor()
  const projectSteps = page.locator('.log .chatSteps').last()
  await projectSteps.locator('summary').click()
  await projectSteps.getByText('mybrain.update_settings', { exact: true }).waitFor()
  await page.screenshot({ path: 'test-results/tool-confirm-project.png', animations: 'disabled' })
  const applying = page.waitForRequest(origin + '/api/work/chat/actions')
  await pending.getByRole('button', { name: '确认执行' }).click()
  assert.equal((await applying).postDataJSON().scope, projectId)
  await applied.waitFor()
  assert.equal(page.url(), projectUrl)
  const updated = (await snapshot()).settings
  assert.equal(updated.digestTime, '09:00')
  assert.equal(updated.weekends, false)

  const description = '核对长卡片和普通发言的显示范围。\n'.repeat(25)
  nextTool = { name: 'create_issue', args: { projectId, title: '复测长消息', body: description } }
  await submit('project', '请创建复测事项。\n' + description.trim())
  assert.equal(await page.locator('.log .bubble.user .chatFold').count(), 0)
  await pending.getByRole('button', { name: '展开核对详情' }).waitFor()
  assert.equal(await pending.getByRole('button', { name: '确认执行' }).count(), 0)
  await pending.getByRole('button', { name: '展开核对详情' }).click()
  await pending.getByRole('button', { name: '取消' }).click()
  await rejected.waitFor()

  const share = page.getByRole('checkbox', { name: '允许 ChatGPT 读取附件' })
  const attach = async (token: string) => {
    const chooser = page.waitForEvent('filechooser')
    await button('添加附件').click()
    await (await chooser).setFiles({ name: '记录.txt', mimeType: 'text/plain', buffer: Buffer.from(token) })
  }
  const beforeNote = seen.length
  await button('存为备忘').click()
  await attach('PRIVATE_MARKER_MEMO')
  await page.getByText('附件仅保存在本机', { exact: true }).waitFor()
  const note = await submit('project', '文件不能保存，需修复')
  assert.equal(note.mode, 'memo')
  assert.equal(note.shareAttachments, false)
  assert.equal(seen.length, beforeNote)
  assert.equal((await snapshot()).memories.length, 1)
  assert.equal(await button('存为备忘').getAttribute('aria-pressed'), 'false')
  await attach('PRIVATE_MARKER_CHAT')
  assert.equal(await share.isChecked(), false)
  await share.check()
  await share.uncheck()
  const local = await submit('project', '之前让 Codex 做的任务完成了吗？')
  assert.equal(local.mode, 'chat')
  assert.equal(local.shareAttachments, false)
  await attach('SHARED_MARKER')
  assert.equal(await share.isChecked(), false)
  await share.check()
  const shared = await submit('project', '不要开启 Dream，也不要记下这句话或派活。')
  assert.equal(shared.shareAttachments, true)
  assert.match(seen.at(-1)!, /SHARED_MARKER/)
  assert.doesNotMatch(seen.join(''), /PRIVATE_MARKER|NOT_A_REAL_KEY/)
  const after = await snapshot()
  assert.equal(after.memories.length, 1)
  assert.equal(after.runs.length, 0)
  assert.equal(after.issues.length, 2)
  assert.equal(await pending.count(), 0)
  const progress = '已完成触控手势验收'
  await attach('PRIVATE_MARKER_REPLY')
  assert.equal(await share.isChecked(), false)
  nextTool = {
    name: 'save_memo',
    args: { projectId, quote: progress, summary: progress, kind: 'fact', track: false },
  }
  const fact = await submit('project', '同步一条进展，' + progress + '。')
  assert.equal(fact.mode, 'chat')
  assert.equal(fact.shareAttachments, false)
  assert.doesNotMatch(seen.join(''), /PRIVATE_MARKER|NOT_A_REAL_KEY/)
  const recorded = await snapshot()
  assert.ok(
    recorded.memories.some((m) => m.text === progress && m.kind === 'fact' && m.projectId === projectId),
  )
  assert.equal(recorded.issues.length, after.issues.length)
  assert.equal(await pending.count(), 0)

  // The same isolated search must survive history refresh in project chat.
  // Keystrokes while waiting belong to the next draft, never to this request.
  nextTool = { name: 'web_search', args: { query: 'Node.js' } }
  projectSearch = Promise.withResolvers<void>()
  const projectInput = page.getByLabel('项目消息', { exact: true })
  const question = '查一下 Node.js 的最新版本'
  await projectInput.fill(question)
  await projectInput.press('Enter')
  await page.locator('.chat .log[aria-busy=true]').waitFor()
  assert.ok(await projectInput.isEditable())
  await projectInput.fill('留给下次发送的项目草稿')
  await projectInput.press('Enter')
  assert.ok(await button('发送').isDisabled())
  projectSearch.resolve()
  await page.locator('.chat .log[aria-busy=false]').waitFor()
  assert.equal(await projectInput.inputValue(), '留给下次发送的项目草稿')
  assert.equal(await source.getAttribute('href'), 'https://nodejs.org/')
  const projectMessages = (await snapshot()).messages.filter((m) => m.projectId === projectId)
  assert.equal(projectMessages.at(-2)?.text, question)
  assert.equal(projectMessages.at(-1)?.role, 'assistant')
  await page.reload()
  assert.equal(await source.getAttribute('target'), '_blank')
  assert.match((await source.getAttribute('rel'))!, /noreferrer/)
  assert.equal(await citation.getAttribute('href'), 'https://nodejs.org/')

  cancelStarted = cancelObserved = false
  const projectPost = page.waitForRequest(origin + '/api/work/conversations')
  await projectInput.fill('等待取消')
  await projectInput.press('Enter')
  const turn = (await projectPost).postDataJSON()
  await page.locator('.chat .log .chatSteps.active').filter({ hasText: '正在思考' }).waitFor()
  await projectInput.fill('取消时的项目草稿')
  assert.ok(cancelStarted)
  const cancel = page.waitForRequest(origin + '/api/work/conversations/stop')
  await button('停止生成').click()
  assert.deepEqual((await cancel).postDataJSON(), { projectId, requestId: turn.requestId })
  await page.locator('.chat .log[aria-busy=false]').waitFor()
  assert.ok(cancelObserved)
  assert.equal(await projectInput.inputValue(), '取消时的项目草稿')
  assert.ok(await button('发送').isEnabled())
  await page.goto(settings)
  await connected.waitFor()
  page.once('dialog', (dialog) => dialog.dismiss())
  await button('断开连接').click()
  assert.equal(await status(), 'connected')
  assert.equal(revoked, false)
  page.once('dialog', (dialog) => dialog.accept())
  await button('断开连接').click()
  await connected.waitFor({ state: 'hidden' })
  await start.waitFor()
  await page.locator('.ext-auth').getByText('尚未连接', { exact: true }).waitFor()
  assert.equal(await status(), 'idle')
  assert.ok(revoked)
  assert.deepEqual(errors, [])
  console.log(
    '工作台 ChatGPT 网页授权、403 后重试、流式思考和工具状态、Markdown、对话内确认与取消、隐私防护、断开连接通过',
  )
} finally {
  showTool.resolve()
  showAnswer.resolve()
  moreText.resolve()
  finishText.resolve()
  projectSearch?.resolve()
  await browser?.close()
  await app.close()
  auth.close()
  globalThis.fetch = original
  rmSync(root, { recursive: true, force: true })
}
