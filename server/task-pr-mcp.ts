import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AgentRequest } from './contracts.ts'
import { readPull } from './evidence-github.ts'
import { invalid } from './ext-policy.ts'
import { z } from 'zod'
import { checkText } from './repo-safety.ts'

const draft = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  body: z.string().trim().min(1).max(16000),
})
const prepare = {
  name: 'prepare_pull_request',
  description:
    '准备可公开的 PR 标题和正文，本轮成功结束后由工作台交付。不要包含任务原文、私人路径、账号或凭据。',
  inputSchema: z.toJSONSchema(draft),
}
const [read, create] = [
  {
    name: 'get_pull_request',
    description: '查询当前任务绑定仓库中指定 PR 的状态和提交。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { number: { type: 'integer', minimum: 1 } },
      additionalProperties: false,
      required: ['number'],
    },
  },
  {
    name: 'create_pull_request',
    description:
      '用户明确要求创建 PR 时使用。经工作台确认，将当前任务工作树的全部变更提交到独立分支并创建 GitHub PR。无需先运行 git push。',
    inputSchema: {
      type: 'object',
      properties: {
        base: { type: 'string', description: '目标分支名（不含 origin/），默认使用 origin/HEAD。' },
        title: { type: 'string', description: 'PR 标题，同时作为提交说明。' },
        body: { type: 'string', description: 'PR 正文，包括变更和验证结果。' },
      },
      additionalProperties: false,
      required: ['title', 'body'],
    },
  },
]

// Dynamic tools can only be registered at thread/start. A per-process MCP
// endpoint works on resume and fork too. Only the app server receives its
// short-lived bearer credential. GitHub credentials stay in the Worker.
export async function taskPullServer(req: AgentRequest, tree: string, parent: string) {
  if (req.repair || !req.repo.slug) return
  const tools =
    req.run.delivery === 'pr' ? [read, prepare] : req.run.delivery === 'local' ? [read] : [read, create]
  const secret = randomUUID()
  const stop = new AbortController()
  const active = new Map<number | string, AbortController>()
  let publishing = false
  async function call(name: string, args: any, signal: AbortSignal) {
    signal.throwIfAborted()
    if (!tools.some((tool) => tool.name === name)) invalid('本次任务未授权此工具。')
    if (name === 'prepare_pull_request') {
      const data = draft.safeParse(args)
      if (!data.success || !req.preparePull) invalid('请提供面向仓库读者的 PR 标题和正文。')
      checkText(data.data.title + '\n' + data.data.body)
      req.preparePull(data.data)
      return '已记录 PR 草稿。任务结束后由工作台交付和关联，无需再调用发布工具。'
    }
    if (name === 'get_pull_request') {
      const { number, url, state, head, mergeSha } = await readPull(
        req.ctx,
        req.repo.slug,
        args?.number,
      ).catch(() => invalid('无法查询 PR，请核对编号和仓库权限。'))
      signal.throwIfAborted()
      req.event('git', '已查询 ' + url + ' · ' + state)
      return JSON.stringify({ number, url, state, head, mergeSha })
    }
    if (name !== 'create_pull_request' || publishing) invalid('工具不可用或已有 PR 正在处理。')
    publishing = true
    try {
      const { createTaskPull } = await import('./task-pr.ts')
      return await createTaskPull({ ...req, signal }, tree, parent, args)
    } finally {
      publishing = false
    }
  }

  const server = createServer(async (request, response) => {
    if (
      request.url !== '/mcp' ||
      request.headers.authorization !== 'Bearer ' + secret ||
      request.headers.origin
    )
      return response.writeHead(403).end()
    if (request.method !== 'POST') return response.writeHead(405).end()
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        if ((size += chunk.length) > 128 * 1024) return response.writeHead(413).end()
        chunks.push(chunk)
      }
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
      if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort()
      if (id == null) return response.writeHead(202).end()
      const reply = (result: unknown) =>
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      if (method === 'initialize')
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'mybrain_pr', version: '1.0.0' },
        })
      if (method === 'ping') return reply({})
      if (method === 'tools/list') return reply({ tools })
      if (method !== 'tools/call')
        return response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } }))
      if (active.has(id)) return response.writeHead(409).end()
      const controller = new AbortController()
      active.set(id, controller)
      response.once('close', () => controller.abort())
      try {
        const signal = AbortSignal.any([req.signal, stop.signal, controller.signal])
        const text = await call(params.name, params.arguments, signal)
        return reply({ content: [{ type: 'text', text }] })
      } catch (error) {
        const text =
          error instanceof Error && 'statusCode' in error
            ? error.message
            : '未能核实 PR 操作结果，请检查工作台记录，勿自动重试。'
        return reply({ isError: true, content: [{ type: 'text', text }] })
      } finally {
        active.delete(id)
      }
    } catch {
      response.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('无法启动任务 PR 工具。')
  return {
    config: {
      url: 'http://127.0.0.1:' + address.port + '/mcp',
      bearer_token_env_var: 'MYBRAIN_PR_BEARER',
      tool_timeout_sec: 2100,
      // The tool asks through req.approve after freezing the actual diff.
      // Avoid a second, generic prompt before that preview is available.
      tools: {
        create_pull_request: { approval_mode: 'approve' },
        prepare_pull_request: { approval_mode: 'approve' },
      },
    },
    env: { MYBRAIN_PR_BEARER: secret },
    stop,
    [Symbol.dispose]() {
      stop.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
