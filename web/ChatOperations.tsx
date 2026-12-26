import { useState } from 'react'
import { Check, CircleAlert, CircleCheck, CircleDashed, CircleX, Clock, LoaderCircle } from 'lucide-react'
import type { ChatOperation } from '../server/contracts'
import { useUI } from './common'
import { ChatFold } from './ChatFold'
import { api } from './ui'
import './chat-operations.css'

const states = {
  pending: { label: '待确认', Icon: Clock },
  running: { label: '执行中', Icon: LoaderCircle },
  applied: { label: '已执行', Icon: CircleCheck },
  rejected: { label: '已取消', Icon: CircleX },
  failed: { label: '未完成', Icon: CircleAlert },
  expired: { label: '已失效', Icon: CircleDashed },
}

type Props = {
  operations?: ChatOperation[]
  scope: string
  onRefresh?: () => void
}

export function ChatOperations({ operations, ...props }: Props) {
  return operations?.map((operation) => <Operation key={operation.id} operation={operation} {...props} />)
}

// Structured tool receipts keep IDs for follow-up requests. Only present
// their human-facing message here. Plain text (including failures) is valid.
function receiptText(result?: string) {
  if (!result?.startsWith('{')) return result
  try {
    const { message } = JSON.parse(result)
    if (typeof message === 'string') return message
  } catch {
    // Text returned by an extension may itself start with a brace.
  }
  return result
}

// The model's answer is never parsed for buttons. A decision only carries the
// server-issued ID and scope, never a new payload or model-supplied URL.
function Operation({
  operation,
  scope,
  onRefresh,
}: Omit<Props, 'operations'> & { operation: ChatOperation }) {
  const { refresh, notify } = useUI()
  const [decision, setDecision] = useState<'confirm' | 'reject' | null>(null)
  const [error, report] = useState('')
  const [receipt, setReceipt] = useState<ChatOperation>()
  // Keep the server's receipt visible even for an old page outside the
  // latest history slice, until a newer snapshot has caught up.
  const current =
    receipt &&
    receipt.updatedAt >= operation.updatedAt &&
    (operation.state === 'pending' || operation.state === 'running')
      ? receipt
      : operation
  const { title, detail, state } = current
  const result = receiptText(current.result)
  const { label, Icon } = states[state]
  const pending = state === 'pending'
  async function decide(value: 'confirm' | 'reject') {
    if (decision || !pending) return
    setDecision(value)
    report('')
    try {
      const reply = await api<{ operation: ChatOperation }>('/chat/actions', {
        id: current.id,
        scope,
        decision: value,
      })
      setReceipt(reply.operation)
    } catch (e) {
      report(
        e instanceof TypeError || e instanceof SyntaxError
          ? '未收到有效回执。请刷新对话核对状态，或重试本次操作。'
          : (e as Error).message,
      )
    } finally {
      setDecision(null)
      onRefresh?.()
      void refresh().catch(() => notify('暂时无法刷新工作台，请稍后重试。'))
    }
  }

  const body = (
    <>
      {detail && detail !== title && <p>{detail}</p>}
      {result && result !== detail && <p className="operationResult">{result}</p>}
      {pending && (
        <>
          {error && (
            <p role="alert" className="operationError">
              {error}
            </p>
          )}
          <div className="operationActions">
            <button type="button" className="btn" disabled={!!decision} onClick={() => decide('reject')}>
              {decision === 'reject' ? '取消中…' : '取消'}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={!!decision}
              onClick={() => decide('confirm')}
            >
              {decision === 'confirm' ? (
                <LoaderCircle className="stepSpin" size={15} />
              ) : (
                <Check size={15} />
              )}
              {decision === 'confirm' ? '正在提交…' : '确认执行'}
            </button>
          </div>
        </>
      )}
    </>
  )
  return (
    <article
      className="chatOperation"
      aria-label={title}
      data-state={state}
      aria-busy={!!decision || state === 'running'}
    >
      <div className="operationHead">
        <b>{title}</b>
        <span role="status">
          <Icon className={state === 'running' ? 'stepSpin' : undefined} size={14} />
          {label}
        </span>
      </div>
      {scope === 'today' ? <ChatFold label={pending ? '核对详情' : '详情'}>{body}</ChatFold> : body}
    </article>
  )
}
