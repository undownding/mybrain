export const fadeMs = 180
export type Fade = { start: number; at: number }
export type ChatFrame = { text: string; fades?: Fade[] }

// Model deltas range from individual characters to an entire validated reply.
// Coalesce them before parsing Markdown. After a burst, catch up in a handful
// of frames and never hold the composer hostage to a suspended background tab.
export function chatStream(signal: AbortSignal, render: (frame: ChatFrame) => void) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined
  let fades: Fade[] = []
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
    if (shown < text.length && !signal.aborted) render({ text })
    stop()
  }

  function paint(now: number) {
    frame = 0
    if (now - last >= 30) {
      const remaining = text.length - shown
      const frames = Math.max(1, Math.min(5, 1 + (deadline - fadeMs - now) / 32))
      let start = shown
      shown += reduced.matches ? remaining : Math.ceil(remaining / frames)
      // A new delta can extend the previous grapheme (e.g. a skin tone or
      // a joined emoji). Do not insert a span boundary inside it.
      const segments = segmenter?.segment(text)
      function boundary(index: number) {
        if (index === 0 || index === text.length) return index
        const cluster = segments?.containing(index - 1)
        if (cluster) return cluster.index + cluster.segment.length
        return /[\uDC00-\uDFFF]/.test(text[index]) ? index + 1 : index
      }
      shown = boundary(shown)
      start = boundary(start)
      fades = reduced.matches ? [] : fades.filter((f) => now - f.at < fadeMs)
      if (!reduced.matches && start < shown) fades.push({ start, at: now })
      render({ text: text.slice(0, shown), fades })
      last = now
    }
    if (shown < text.length) frame = requestAnimationFrame(paint)
    else if (finish) settle()
  }

  function settle() {
    // Let the tail finish fading before static history replaces the live spans.
    const lastPaint = fades.at(-1)
    if (!lastPaint || reduced.matches || document.hidden) return stop()
    const now = performance.now()
    const wait = Math.min(lastPaint.at + fadeMs, deadline) - now
    clearTimeout(timer)
    if (wait > 0) timer = window.setTimeout(stop, wait)
    else stop()
  }

  signal.addEventListener('abort', stop, { once: true })
  return {
    append(delta: string) {
      if (!delta || signal.aborted) return
      text += delta
      if (!frame) frame = requestAnimationFrame(paint)
    },
    async drain() {
      if (signal.aborted) return stop()
      if (document.hidden || reduced.matches) return flush()
      await new Promise<void>((resolve) => {
        finish = resolve
        deadline = performance.now() + 320
        if (shown === text.length) return settle()
        timer = window.setTimeout(flush, 320)
      })
    },
    stop,
  }
}
