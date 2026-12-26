import type { ChatOperation } from '../server/contracts'

// A history page can lag a click, omit the live deployment query or exclude
// this older reply altogether. Merge by card ID, preserving subsequent cards.
export function mergeOperations(history: ChatOperation[], receipts: ChatOperation[]) {
  const rows = new Map(history.map((row) => [row.id, row]))
  for (const row of receipts) {
    const previous = rows.get(row.id)
    if (
      !previous ||
      row.updatedAt > previous.updatedAt ||
      (row.updatedAt === previous.updatedAt &&
        (previous.state === 'pending' ||
          (previous.state === 'running' && row.state !== 'pending') ||
          previous.state === row.state))
    ) {
      const deployment = row.deployment ?? previous?.deployment
      rows.set(row.id, deployment ? { ...row, deployment } : row)
    }
  }
  return [...rows.values()]
}

export function needsStatus(row: ChatOperation) {
  return (
    row.state === 'running' ||
    (row.tool === 'rebuild_and_deploy_self' && row.state === 'applied' && !row.deployment?.finished)
  )
}

export function deploymentText(deployment: NonNullable<ChatOperation['deployment']>) {
  const { phase, revision, webRevision, finished } = deployment
  return [
    phase,
    '目标提交 ' + revision,
    webRevision ? '核对时的 Web 发布 ' + webRevision : 'Web 发布版本未知',
    finished && webRevision && (revision === webRevision ? '核对版本与目标一致。' : '核对版本与目标不同。'),
    finished && '健康检查不验证功能。',
  ]
    .filter(Boolean)
    .join('\n')
}

export type OperationReply = { operation: ChatOperation; operations: ChatOperation[] }

export function replyOperations(reply: OperationReply, id: string) {
  if (reply?.operation?.id !== id || !reply.operations?.some((row) => row.id === id))
    throw new TypeError('未收到对应的操作回执。')
  return reply.operations
}

// Run only read requests on reconnect. One request at a time, even if both
// visibility and online events arrive while the service is restarting.
export function watchStatus(
  scope: string,
  id: string,
  api: (path: string, body: unknown, signal: AbortSignal) => Promise<OperationReply>,
  receive: (rows: ChatOperation[]) => void,
  unavailable: () => void,
) {
  let closed = false
  let busy = false
  let delay = 3000
  let timer: number
  async function read() {
    if (closed || busy || document.hidden) return
    window.clearTimeout(timer)
    busy = true
    try {
      const reply = await api('/chat/actions/status', { id, scope }, AbortSignal.timeout(15000))
      if (!closed) receive(replyOperations(reply, id))
      delay = 3000
    } catch {
      if (!closed) unavailable()
      delay = Math.min(delay * 2, 30000)
    } finally {
      busy = false
      if (!closed) timer = window.setTimeout(read, delay)
    }
  }
  window.addEventListener('online', read)
  window.addEventListener('focus', read)
  document.addEventListener('visibilitychange', read)
  void read()
  return () => {
    closed = true
    window.clearTimeout(timer)
    window.removeEventListener('online', read)
    window.removeEventListener('focus', read)
    document.removeEventListener('visibilitychange', read)
  }
}
