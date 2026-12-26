// Model deltas range from individual characters to an entire validated reply.
// Coalesce them before parsing Markdown. After a burst, catch up in a handful
// of frames and never hold the composer hostage to a suspended background tab.
export function chatStream(signal: AbortSignal, render: (text: string) => void) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  let text = ''
  let shown = 0
  let last = 0
  let frame = 0
  let timer = 0
  let deadline = Infinity
  let finish: (() => void) | undefined

  function stop() {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    finish?.()
  }

  function flush() {
    if (shown < text.length && !signal.aborted) render(text)
    stop()
  }

  function paint(now: number) {
    frame = 0
    if (now - last >= 30) {
      const remaining = text.length - shown
      const frames = Math.max(1, Math.min(5, (deadline - now) / 32))
      shown += reduced.matches ? remaining : Math.ceil(remaining / frames)
      // Do not render a dangling high surrogate when splitting an emoji.
      if (shown < text.length && /[\uDC00-\uDFFF]/.test(text[shown])) shown++
      render(text.slice(0, shown))
      last = now
    }
    if (shown < text.length) frame = requestAnimationFrame(paint)
    else if (finish) stop()
  }

  signal.addEventListener('abort', stop, { once: true })
  return {
    append(delta: string) {
      text += delta
      if (!frame) frame = requestAnimationFrame(paint)
    },
    async drain() {
      if (signal.aborted || shown === text.length) return stop()
      if (document.hidden || reduced.matches) return flush()
      await new Promise<void>((resolve) => {
        finish = resolve
        deadline = performance.now() + 320
        timer = window.setTimeout(flush, 320)
      })
    },
    stop,
  }
}
