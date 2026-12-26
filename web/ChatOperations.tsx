import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  LoaderCircle,
} from 'lucide-react'
import type { ChatOperation } from '../server/contracts'
import { useUI } from './common'
import { ChatFold } from './ChatFold'
import { commitReview } from './commit-review'
import { api } from './ui'
import {
  deploymentText,
  mergeOperations,
  needsStatus,
  type OperationReply,
  replyOperations,
  watchStatus,
} from './operation-receipts'
import './chat-operations.css'

const states = {
  pending: { label: '待确认', Icon: Clock },
  running: { label: '执行中', Icon: LoaderCircle },
  applied: { label: '已执行', Icon: CircleCheck },
  rejected: { label: '已取消', Icon: CircleX },
  failed: { label: '未完成', Icon: CircleAlert },
  expired: { label: '已失效', Icon: CircleDashed },
}

function status({ tool, state, deployment }: ChatOperation, unverified: boolean) {
  if (tool !== 'rebuild_and_deploy_self' || state !== 'applied') return states[state]
  if (unverified) return { label: '发布版本未核实', Icon: CircleAlert }
  if (deployment?.finished) return { label: '部署任务已结束', Icon: CircleDashed }
  return { label: deployment ? '核对部署中' : '已排队', Icon: LoaderCircle }
}

type Props = {
  operations?: ChatOperation[]
  scope: string
  onRefresh?: () => void
}

export function ChatOperations({ operations, ...props }: Props) {
  if (!operations?.length) return null
  return <Cards key={props.scope + operations[0].id} operations={operations} {...props} />
}

function Cards({ operations, ...props }: Props & { operations: ChatOperation[] }) {
  const [receipts, setReceipts] = useState<ChatOperation[]>([])
  const receive = useCallback((rows: ChatOperation[]) => {
    setReceipts((old) => mergeOperations(old, rows))
  }, [])
  return mergeOperations(operations, receipts).map((operation) => (
    <Operation
      key={operation.id}
      operation={operation}
      appended={!operations.some((row) => row.id === operation.id)}
      receive={receive}
      {...props}
    />
  ))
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

type Decision = 'confirm' | 'reject' | 'preview_push'
const releaseActions: Record<string, string> = {
  run_action: '确认执行',
  write_file: '确认写入',
  write_files: '确认整组写入',
  commit_changes: '确认本地提交',
  push_changes: '确认推送',
  rebuild_and_deploy_self: '确认本机部署',
}

function CommitFile({ file }: { file: NonNullable<ReturnType<typeof commitReview>>['files'][number] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="diffFile">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={16} />
        <bdi className="grow">{file.name}</bdi>
        <b className="added">+{file.added}</b>
        <b className="danger">−{file.removed}</b>
      </button>
      {open && (
        <pre tabIndex={0} aria-label={file.name + ' 的完整差异'}>
          {file.text}
        </pre>
      )}
    </div>
  )
}

function CommitDetail({ detail }: { detail: string }) {
  const review = useMemo(() => commitReview(detail), [detail])
  if (!review || (review.files.length === 1 && detail.length <= 2000)) return <p>{detail}</p>
  return (
    <div className="runDiff commitReview">
      <strong>
        共 {review.files.length} 个文件 · 新增 {review.added} 行 · 删除 {review.removed} 行
      </strong>
      <p>{review.header}</p>
      {review.files.map((file, index) => (
        <CommitFile key={index} file={file} />
      ))}
      {review.footer && <p>{review.footer}</p>}
    </div>
  )
}

// A decision only carries the server-issued ID and scope, never a new
// payload or model-supplied URL. A push preview requires a separate click.
function Operation({
  operation,
  scope,
  onRefresh,
  receive,
  appended,
}: Omit<Props, 'operations'> & {
  operation: ChatOperation
  receive: (rows: ChatOperation[]) => void
  appended: boolean
}) {
  const { refresh, notify } = useUI()
  const [decision, setDecision] = useState<Decision | null>(null)
  const [error, report] = useState('')
  const [checking, check] = useState(false)
  const [offline, setOffline] = useState(false)
  const [unverified, setUnverified] = useState(false)
  const article = useRef<HTMLElement>(null)
  const { id, title, detail, state, deployment } = operation
  const result = deployment ? deploymentText(deployment) : receiptText(operation.result)
  const receipt = result && result !== detail && <p className="operationResult">{result}</p>
  const action = releaseActions[operation.tool]
  const pending = state === 'pending'
  const optional = state === 'applied' && operation.canPreviewPush
  const disabled = !!decision || checking
  const { label, Icon } = status(operation, unverified)
  const polling = !decision && (checking || (!unverified && needsStatus(operation)))
  useEffect(() => {
    if (appended && pending) article.current?.scrollIntoView({ block: 'start' })
  }, [appended, pending])
  useEffect(() => {
    if (!polling) return
    return watchStatus(
      scope,
      id,
      api,
      (rows) => {
        // A reset conversation or an old, incomplete receipt may no longer
        // identify a deployment. Never substitute the latest queue entry.
        const row = rows.find((r) => r.id === id)!
        setUnverified(row.tool === 'rebuild_and_deploy_self' && row.state === 'applied' && !row.deployment)
        receive(rows)
        setOffline(false)
        check(false)
      },
      () => setOffline(true),
    )
  }, [polling, scope, id, receive])

  async function decide(value: Decision) {
    if (disabled || !(value === 'preview_push' ? optional : pending)) return
    setDecision(value)
    report('')
    try {
      const reply = await api<OperationReply>(
        '/chat/actions',
        { id, scope, decision: value },
        AbortSignal.timeout(60000),
      )
      receive(replyOperations(reply, id))
    } catch (e) {
      report(
        e instanceof TypeError || e instanceof SyntaxError || e instanceof DOMException
          ? '未收到有效回执。'
          : (e as Error).message,
      )
      check(true)
    } finally {
      setDecision(null)
      onRefresh?.()
      void refresh().catch(() => notify('暂时无法刷新工作台，请稍后重试。'))
    }
  }

  const preview = (
    <>
      {detail &&
        detail !== title &&
        (operation.tool === 'commit_changes' ? <CommitDetail detail={detail} /> : <p>{detail}</p>)}
      {!action && receipt}
      {pending && (
        <div className="operationActions">
          <button type="button" className="btn" disabled={disabled} onClick={() => decide('reject')}>
            {decision === 'reject' ? '取消中…' : '取消'}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={disabled}
            onClick={() => decide('confirm')}
          >
            {decision === 'confirm' ? <LoaderCircle className="stepSpin" size={15} /> : <Check size={15} />}
            {decision === 'confirm' ? '正在执行…' : (action ?? '确认执行')}
          </button>
        </div>
      )}
    </>
  )
  return (
    <article
      ref={article}
      className="chatOperation"
      aria-label={title}
      data-state={state}
      data-tool={operation.tool}
      aria-busy={!!decision || polling}
    >
      <div className="operationHead">
        <b>{title}</b>
        <span role="status">
          <Icon className={polling ? 'stepSpin' : undefined} size={14} />
          {label}
        </span>
      </div>
      {scope === 'today' ? <ChatFold label={pending ? '核对详情' : '详情'}>{preview}</ChatFold> : preview}
      {action && receipt}
      {error && (pending || optional) && (
        <p role="alert" className="operationError">
          {error}
        </p>
      )}
      {offline && polling ? (
        <p role="status" className="operationError">
          暂时无法核对回执，重连后自动查询，不会重复执行。
        </p>
      ) : (
        checking && <p role="status">正在核对回执…</p>
      )}
      {optional && (
        <div className="operationActions">
          <button type="button" className="btn" disabled={disabled} onClick={() => decide('preview_push')}>
            {decision === 'preview_push' ? '正在核对远端…' : '预览推送（另行确认）'}
          </button>
        </div>
      )}
      {(deployment?.finished || unverified) && (
        <button type="button" className="textBtn" disabled={checking} onClick={() => check(true)}>
          核对当前发布版本
        </button>
      )}
    </article>
  )
}
