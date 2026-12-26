import { memo, useEffect, useState } from 'react'
import { Brain, ChevronRight, CircleAlert, CircleCheck, LoaderCircle, Sparkles, Wrench } from 'lucide-react'
import type { Activity } from '../server/chat-activity'

function elapsed(step: Activity, now: number) {
  return Math.max(0, (step.endedAt ?? now) - step.startedAt)
}

function duration(ms: number) {
  return ms < 1000 ? '不到 1 秒' : Math.round(ms / 1000) + ' 秒'
}

function summary(items: Activity[], now: number) {
  const tools = items.filter((item) => item.kind === 'tool')
  const thinking = items.filter((item) => item.kind === 'thinking')
  const ms = thinking.reduce((sum, item) => sum + elapsed(item, now), 0)
  return [
    thinking.length ? '已思考 ' + duration(ms) : '',
    tools.length === 1 ? tools[0].label : tools.length ? '调用了 ' + tools.length + ' 次工具' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function progress(current: Activity | undefined, count: number) {
  if (!current) return count ? '正在整理回复' : '正在发送消息'
  return current.kind === 'tool' ? current.label : '正在思考'
}

const states = {
  running: { icon: LoaderCircle, label: '进行中' },
  done: { icon: CircleCheck, label: '已完成' },
  error: { icon: CircleAlert, label: '未完成' },
}

export const ActivitySteps = memo(function ActivitySteps({
  items,
  live = false,
}: {
  items: Activity[]
  live?: boolean
}) {
  const current = items.findLast((item) => item.status === 'running')
  const active = !!current || live
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  if (!items.length && !live) return null

  const failures = items.filter((item) => item.status === 'error').length
  const kind = current?.kind ?? items.at(-1)?.kind
  const Icon = failures ? CircleAlert : kind === 'tool' ? Wrench : active ? Sparkles : Brain
  const label = active ? progress(current, items.length) : summary(items, now)

  // Only the live preview disappears on completion. The native disclosure
  // keeps the reader's choice across step updates and the history refresh.
  return (
    <details className={'chatSteps' + (active ? ' active' : '') + (failures ? ' failed' : '')}>
      <summary>
        <span className="stepsHeading">
          <Icon size={15} />
          <span className="stepsLabel" aria-live="polite">
            {label}
          </span>
          {current && <small role="timer">{Math.floor(elapsed(current, now) / 1000)} 秒</small>}
          {!!failures && <small className="stepsError">{failures} 步未完成</small>}
          <ChevronRight size={14} className="stepsArrow" />
        </span>
        {current && (current.tool || current.detail) && (
          <small className="stepPreview">
            {current.tool && <code>{current.tool}</code>}
            {current.detail}
          </small>
        )}
      </summary>
      <ol aria-label="执行过程">
        {!items.length && (
          <li>
            <LoaderCircle className="stepSpin" size={15} />
            正在发送消息
          </li>
        )}
        {items.map((item) => {
          const { icon: Status, label: status } = states[item.status]
          return (
            <li key={item.id} data-status={item.status}>
              <Status size={15} className={item.status === 'running' ? 'stepSpin' : undefined} />
              <div>
                <div className="stepName">
                  <b>{item.label}</b>
                  {item.tool && <code>{item.tool}</code>}
                </div>
                {item.detail && <p>{item.detail}</p>}
              </div>
              <small>
                <span className={item.status === 'done' ? 'sr-only' : undefined}>{status}</span>
                {duration(elapsed(item, now))}
              </small>
            </li>
          )
        })}
      </ol>
    </details>
  )
})
