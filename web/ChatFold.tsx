import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

export function ChatFold({
  children,
  label = '全文',
  streaming = false,
}: {
  children: ReactNode
  label?: string
  streaming?: boolean
}) {
  const id = useId()
  const preview = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = preview.current!
    if (open) return
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1)
    measure()
    // Observe the inner content too, as the preview stops growing at its cap.
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    observer.observe(el.firstElementChild!)
    return () => observer.disconnect()
  }, [open])
  return (
    <div className="chatFold">
      <div
        ref={preview}
        id={id}
        className="foldPreview"
        inert={long && !open}
        aria-hidden={long && !open}
        data-open={open}
      >
        <div>{children}</div>
      </div>
      {long && (
        <button
          type="button"
          className="foldToggle"
          aria-controls={id}
          aria-expanded={open}
          onClick={(event) => {
            const button = event.currentTarget
            setOpen(!open)
            if (open) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }))
          }}
        >
          <ChevronDown size={15} />
          {open ? '收起' : '展开'}
          {label}
          {streaming && !open && <span>正在生成…</span>}
        </button>
      )}
    </div>
  )
}
