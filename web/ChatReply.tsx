import { memo, useEffect, useState } from 'react'
import { ChevronRight, CircleCheck, CircleAlert, LoaderCircle, Sparkles, Wrench, Brain } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Activity } from '../server/chat-activity'

const plugins = [remarkGfm]
export const MarkdownReply = memo(function MarkdownReply({ text }: { text: string }) {
  return (
    <div className="chatMarkdown">
      <Markdown
        remarkPlugins={plugins}
        skipHtml
        components={{
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} rel="noreferrer noopener" target="_blank">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }) => <span>{alt}</span>,
          table: ({ children }) => (
            <div className="tableScroll">
              <table>{children}</table>
            </div>
          ),
          input: ({ checked }) => <input type="checkbox" readOnly checked={checked} disabled />,
        }}
      >
        {text}
      </Markdown>
    </div>
  )
})

function duration(ms: number) {
  return ms < 1000 ? '不到 1 秒' : Math.round(ms / 1000) + ' 秒'
}
export function ActivitySteps({ items, live = false }: { items: Activity[]; live?: boolean }) {
  const current = items.findLast((s) => s.status === 'running')
  const active = !!current || live
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  if (!items.length && !live) return null
  const tools = items.filter((s) => s.kind === 'tool')
  const thinking = items.filter((s) => s.kind === 'thinking')
  const ms = thinking.reduce((sum, i) => sum + Math.max(0, (i.endedAt ?? now) - i.startedAt), 0)
  const failed = items.some((s) => s.status === 'error')
  const label = active
    ? current?.kind === 'tool'
      ? current.label
      : '正在思考'
    : failed
      ? '部分步骤未完成'
      : [
          thinking.length ? '已思考 ' + duration(ms) : '',
          tools.length === 1 ? tools[0].label : tools.length ? '调用了 ' + tools.length + ' 次工具' : '',
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <details className={'chatSteps' + (active ? ' active' : '') + (failed ? ' failed' : '')}>
      <summary>
        {active ? (
          <Sparkles size={15} />
        ) : failed ? (
          <CircleAlert size={14} />
        ) : thinking.length ? (
          <Brain size={15} />
        ) : (
          <Wrench size={14} />
        )}
        <span>{label}</span>
        <ChevronRight size={14} className="stepsArrow" />
      </summary>
      <ol>
        {!items.length && (
          <li>
            <LoaderCircle className="stepSpin" size={15} />
            正在发送消息
          </li>
        )}
        {items.map((item) => (
          <li key={item.id}>
            {item.status === 'running' ? (
              <LoaderCircle className="stepSpin" size={15} />
            ) : item.status === 'done' ? (
              <CircleCheck size={15} />
            ) : (
              <CircleAlert size={15} />
            )}
            <div>
              <b>{item.label}</b>
              {item.tool && <code>{item.tool}</code>}
              {item.detail && <p>{item.detail}</p>}
            </div>
            <small>{duration(Math.max(0, (item.endedAt ?? now) - item.startedAt))}</small>
          </li>
        ))}
      </ol>
    </details>
  )
}
