import { api, url } from './ui'

// A lost connection is retryable. Only an explicit stop may cancel the
// matching server turn. Share the same lifecycle across both composers.
export function chatRequest(requestId: string, projectId?: string) {
  const path = projectId ? '/conversations' : '/chat'
  const controller = new AbortController()
  const { signal } = controller
  let response: Promise<Response> | undefined
  let received = false
  let finished = false
  let stopping = false

  return {
    signal,
    get submitted() {
      return !!response
    },
    abort: () => controller.abort(),
    async post(body: object) {
      response = fetch(url(path), {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, requestId, projectId }),
      })
      const res = await response
      received = true
      return res
    },
    finish(stopped?: boolean) {
      finished = true
      if (stopped) controller.abort()
    },
    async stop() {
      if (stopping || signal.aborted) return
      if (!response) return controller.abort() // still encoding attachments
      if (finished) return '回复已完成，正在同步记录。'
      stopping = true
      const cancel = () =>
        api<{ stopped: boolean }>(path + '/stop', { requestId, projectId }, AbortSignal.timeout(5000))
      try {
        // During uploads the stop can arrive before the server registers
        // the turn. Retry once after the stream opens, using the same ID.
        const uploading = !received
        let result = await cancel()
        if (!result.stopped && uploading && !finished && !signal.aborted) {
          const res = await response
          if (res.ok && !finished && !signal.aborted) result = await cancel()
        }
        if (result.stopped) controller.abort()
        else if (!signal.aborted)
          return finished ? '回复已完成，正在同步记录。' : '未找到正在生成的请求，请核对对话记录。'
      } catch {
        if (!signal.aborted && !finished) return '未确认服务器已停止生成，请重试或刷新记录核对。'
      } finally {
        stopping = false
      }
    },
  }
}
