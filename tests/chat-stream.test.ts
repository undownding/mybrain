import { afterEach, expect, it, vi } from 'vitest'
import { chatStream, fadeMs, type ChatFrame } from '../web/chat-stream.ts'

function setup(reduce = false) {
  vi.useFakeTimers()
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key))
  vi.stubGlobal('window', { setTimeout, matchMedia: () => ({ matches: reduce }) })
  vi.stubGlobal('document', { hidden: false })
  const controller = new AbortController()
  const updates: string[] = []
  const paints: ChatFrame[] = []
  const stream = chatStream(controller.signal, (paint) => {
    paints.push(paint)
    updates.push(paint.text)
  })
  function frame() {
    vi.advanceTimersByTime(16)
    for (const [key, cb] of [...frames]) {
      frames.delete(key)
      cb(performance.now())
    }
  }
  return { stream, frame, controller, updates, frames, paints }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('paces a burst of text across frames, preserving emoji and the exact final reply', async () => {
  const { stream, frame, updates, frames } = setup()
  const reply = '进度 🐉'.repeat(40)
  for (const char of reply) stream.append(char)
  expect(frames.size).toBe(1)
  const drained = stream.drain()
  frame()
  frame()
  expect(updates).toHaveLength(1)
  expect(updates[0].length).toBeLessThan(reply.length)
  for (let i = 0; i < 20; i++) frame()
  await drained
  expect(updates.length).toBeGreaterThan(3)
  for (const [index, text] of updates.entries()) {
    expect(reply.startsWith(text) && text.isWellFormed()).toBe(true)
    expect(text.length).toBeGreaterThan(updates[index - 1]?.length ?? 0)
  }
  expect(updates.at(-1)).toBe(reply)
  expect(frames.size).toBe(0)
})

it('cancels queued output on reset, including the fallback timer', async () => {
  const { stream, controller, updates, frames } = setup()
  stream.append('已重置的回复')
  const drained = stream.drain()
  controller.abort()
  vi.advanceTimersByTime(1000)
  await drained
  expect(updates).toEqual([])
  expect(frames.size).toBe(0)
})

it('limits overlapping fades to recent paints and keeps graphemes intact across deltas', async () => {
  const { stream, frame, paints } = setup()
  stream.append('👩')
  frame()
  frame()
  stream.append('‍💻好')
  frame()
  frame()
  expect(paints[1].text).toBe('👩‍💻')
  expect(paints[1].fades).toEqual(paints[0].fades)
  stream.append('你好👩‍💻é'.repeat(50))
  for (let i = 0; i < 35; i++) frame()
  const drained = stream.drain()
  for (let i = 0; i < 20; i++) frame()
  await drained
  const boundaries = new Set(Array.from(new Intl.Segmenter().segment(paints.at(-1)!.text), (s) => s.index))
  for (const { fades = [] } of paints) {
    for (const fade of fades) {
      expect(boundaries.has(fade.start)).toBe(true)
      expect(fades.at(-1)!.at - fade.at).toBeLessThan(fadeMs)
    }
  }
  expect(paints.at(-1)!.fades![0].start).toBeGreaterThan(0)
})

it('flushes without animation under reduced motion or when frames are suspended', async () => {
  const { stream, updates } = setup(true)
  stream.append('完整回复')
  await stream.drain()
  expect(updates).toEqual(['完整回复'])
  const background = setup()
  background.stream.append('后台标签')
  const drained = background.stream.drain()
  vi.advanceTimersByTime(320)
  await drained
  expect(background.updates).toEqual(['后台标签'])
})
