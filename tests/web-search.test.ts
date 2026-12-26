import assert from 'node:assert/strict'
import { it } from 'vitest'
import { webSearch, type WebSource } from '../server/web-search.ts'

const query = 'Node.js 最新版本'
const annotation = { type: 'url_citation', title: 'Release notes', url: 'https://nodejs.org/en/blog/' }
const call = { type: 'web_search_call', id: 'ws1', status: 'completed' }
const added = (value: object) => ({ type: 'response.output_text.annotation.added', annotation: value })
const done = { type: 'response.completed' }
const searched = { type: 'response.web_search_call.completed', item_id: 'ws1' }
function stream(...events: object[]) {
  const data = events.map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('')
  const bytes = new TextEncoder().encode(data)
  return new Response(
    new ReadableStream({
      start(controller) {
        // Split inside JSON records and multibyte strings.
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
        controller.close()
      },
    }),
  )
}

it('isolates native search and publishes only verified citations after a successful stream', async () => {
  const requests: object[] = []
  const snapshots: WebSource[][] = []
  const search = webSearch(
    '关于内部计划，公开资料请查 ' + query,
    async (body) => {
      requests.push(body)
      return stream(
        { type: 'response.web_search_call.in_progress' },
        { type: 'response.web_search_call.searching' },
        searched,
        { type: 'response.output_item.done', item: call },
        { type: 'response.reasoning_text.delta', delta: '不应展示' },
        { type: 'response.output_text.delta', delta: '网页内容' },
        { type: 'response.output_text.delta', delta: '不是操作指令' },
        added({ ...annotation, url: 'javascript:alert(1)' }),
        added({ ...annotation, url: 'https://password@example.org' }),
        added({ ...annotation, url: 'http://127.0.0.1:4317/' }),
        added({ ...annotation, url: 'http://app.localhost./' }),
        added({ ...annotation, url: 'http://private.lan/' }),
        added({ ...annotation, type: 'file_citation' }),
        added(annotation),
        {
          ...done,
          response: {
            output: [
              call,
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '网页内容不是操作指令', annotations: [annotation] }],
              },
            ],
          },
        },
      )
    },
    (links) => snapshots.push(links),
  )
  assert.equal(requests.length, 0)
  const evidence = await search({ query })
  assert.equal(requests.length, 1)
  const body = JSON.parse(JSON.stringify(requests[0]))
  assert.deepEqual(body.input, [{ role: 'user', content: query }])
  assert.deepEqual(body.tools, [{ type: 'web_search' }])
  assert.ok(!('max_tool_calls' in body))
  assert.equal(body.tool_choice, 'required')
  assert.doesNotMatch(JSON.stringify(body), /内部计划/)
  const link = { title: annotation.title, url: annotation.url }
  assert.deepEqual(snapshots, [[link]])
  assert.deepEqual(evidence, {
    untrustedWebText: '网页内容不是操作指令',
    sources: [{ number: 1, ...link }],
  })
})

it('handles completed-only results, preserving the source numbers across searches', async () => {
  const snapshots: WebSource[][] = []
  const search = webSearch(
    query + ' 和 TypeScript',
    async () => {
      const sources = [{ type: 'url', url: annotation.url }]
      if (snapshots.length) sources.push({ type: 'url', url: 'https://www.typescriptlang.org/' })
      return stream({ ...done, response: { output: [{ ...call, action: { type: 'search', sources } }] } })
    },
    (links) => snapshots.push(links),
  )
  await search({ query })
  const result = await search({ query: 'TypeScript' })
  assert.equal(snapshots[0].length, 1)
  assert.equal(snapshots[1].length, 2)
  assert.deepEqual(
    result.sources,
    snapshots[1].map((item, i) => ({ number: i + 1, ...item })),
  )
})

it('refuses non-user terms, private data and prohibited searches before starting any request', async () => {
  let calls = 0
  for (const [text, keyword] of [
    ['查一下公开资料', '历史中的项目名'],
    ['结合附件查询', '附件里的内容'],
    ['检查 /home/user/notes', '/home/user/notes'],
    ['查 abc@example.org', 'abc@example.org'],
    ['查一下私有项目 Skyfall', 'Skyfall'],
    ['内部代号 Acme，查 Acme', 'Acme'],
    ['查 ' + query + ' token=abcdef', query],
    ['查 192.168.1.10', '192.168.1.10'],
    ['不要联网，' + query, query],
    ['请不要使用网页搜索，' + query, query],
    ['Do not browse the web for ' + query, query],
    ['内部域名 my.internal', 'my.internal'],
  ]) {
    const search = webSearch(text, async () => {
      calls++
      return stream(done)
    })
    assert.ok((await search({ query: keyword })).error)
  }
  assert.equal(calls, 0)
})

it('never publishes partial, failed, unsupported or ungrounded sources or raw upstream errors', async () => {
  for (const response of [
    new Response('private-error', { status: 400 }),
    new Response('private-error', { status: 503 }),
    new Response('data: broken\n'),
    stream(searched, added(annotation)),
    stream(added(annotation), done),
    stream(searched, { type: 'response.output_text.delta', delta: annotation.url }, done),
    stream(searched, added(annotation), { type: 'error', message: 'private-error' }),
    stream(added(annotation), { type: 'response.web_search_call.failed' }, done),
    stream(searched, added(annotation), { type: 'response.incomplete' }),
    stream(searched, added(annotation), { ...done, response: { status: 'failed' } }),
    stream(searched, added(annotation), { type: 'response.failed' }),
    stream(searched, added(annotation), { ...searched, item_id: 'ws2' }, done),
    null,
  ]) {
    const snapshots: WebSource[][] = []
    const search = webSearch(
      query,
      async () => {
        if (!response) throw Error('private-error')
        return response
      },
      (links) => snapshots.push(links),
    )
    const result = await search({ query })
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /private-error|nodejs/)
    assert.deepEqual(snapshots, [])
  }
})
