import { afterEach, expect, it, vi } from 'vitest'
import { chatScroll } from '../web/chat-scroll.ts'

// Simulate the browser's clamped scrollTop and delayed scroll events separately.
function setup() {
  vi.useFakeTimers()
  vi.stubGlobal('window', { setTimeout })
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 16))
  let resize!: () => void
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect() {}
    },
  )
  function element() {
    const classes = new Set<string>()
    return Object.assign(new EventTarget(), {
      style: { height: '', transform: '' },
      hidden: false,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
        toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
      },
    }) as unknown as HTMLElement
  }
  const log = element()
  const rail = element()
  const thumb = element()
  let top = 0
  const size = { height: 800 }
  Object.defineProperties(log, {
    scrollHeight: { get: () => size.height },
    clientHeight: { value: 400 },
    scrollTop: {
      get: () => top,
      set: (value: number) => (top = Math.max(0, Math.min(value, size.height - 400))),
    },
  })
  Object.assign(rail, {
    firstElementChild: thumb,
    getBoundingClientRect: () => ({ top: 16, height: parseFloat(rail.style.height) }),
  })
  let captured = false
  Object.assign(thumb, {
    getBoundingClientRect: () => ({ top: 204, height: parseFloat(thumb.style.height) }),
    setPointerCapture: () => (captured = true),
    hasPointerCapture: () => captured,
  })
  const view = chatScroll(log, element(), rail, () => {})
  view.sync()
  return { log, rail, thumb, size, resize, view }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('follows delayed stream updates until even a small upward scroll, and resumes at bottom', () => {
  const { log, size, resize, view } = setup()
  size.height += 100
  log.dispatchEvent(new Event('scroll')) // previous automatic scroll
  resize()
  expect(log.scrollTop).toBe(500)
  log.scrollTop -= 8
  size.height += 100
  resize() // before the native scroll event
  expect(log.scrollTop).toBe(492)
  log.scrollTop = log.scrollHeight
  log.dispatchEvent(new Event('scroll'))
  size.height += 100
  resize()
  expect(log.scrollTop).toBe(700)
  view.pauseForCard()
  size.height += 100
  vi.advanceTimersByTime(16)
  resize()
  expect(log.scrollTop).toBe(700)
  size.height += 200
  view.sync(500)
  expect(log.scrollTop).toBe(900)
  view.disconnect()
})

it('keeps following when the browser clamps the log before the next banner resize', () => {
  const { log, size, resize, rail, view } = setup()
  size.height -= 11
  log.scrollTop = 400 // browser clamps the previous position
  view.sync(null, true)
  expect(log.scrollTop).toBe(389)
  expect(rail.classList.contains('showScroll')).toBe(true)
  size.height += 19
  log.dispatchEvent(new Event('scroll'))
  resize()
  expect(log.scrollTop).toBe(408)
  view.disconnect()
})

it('drags from the grabbed point, restarts the hide timer on exit and hides without overflow', () => {
  const { log, size, resize, rail, thumb, view } = setup()
  expect(rail.classList.contains('showScroll')).toBe(false)
  expect(thumb.style.height).toBe('188px')
  expect(thumb.style.transform).toBe('translateY(188px)')
  thumb.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0, clientY: 214 }))
  thumb.dispatchEvent(Object.assign(new Event('pointermove'), { clientY: 120 }))
  log.dispatchEvent(new Event('scroll'))
  expect(log.scrollTop).toBe(200)
  expect(rail.classList.contains('showScroll')).toBe(true)
  thumb.dispatchEvent(new Event('lostpointercapture'))
  expect(rail.classList.contains('dragging')).toBe(false)
  vi.advanceTimersByTime(1000)
  rail.dispatchEvent(new Event('pointerleave'))
  vi.advanceTimersByTime(1499)
  expect(rail.classList.contains('showScroll')).toBe(true)
  vi.advanceTimersByTime(1)
  expect(rail.classList.contains('showScroll')).toBe(false)
  size.height = 400
  resize()
  expect(rail.hidden).toBe(true)
  view.disconnect()
})
