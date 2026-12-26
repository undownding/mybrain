// Let the native log handle wheel, keyboard and touch. Its sticky overlay
// only translates a mouse drag on the thumb into a scroll position.
export function chatScroll(
  log: HTMLElement,
  turns: HTMLElement,
  rail: HTMLElement,
  setScrolled: (scrolled: boolean) => void,
) {
  const thumb = rail.firstElementChild as HTMLElement
  const listeners = new AbortController()
  const { signal } = listeners
  const inset = 24 // 16px for the top fade and 8px above the composer
  let follow = true
  let lastTop = 0
  let hideTimer = 0
  let frame = 0
  let grab = 0

  function hide() {
    rail.classList.remove('showScroll')
  }

  function reveal() {
    if (rail.hidden) return
    clearTimeout(hideTimer)
    rail.classList.add('showScroll')
    hideTimer = window.setTimeout(hide, 1500)
  }

  function update() {
    const { scrollTop, scrollHeight, clientHeight } = log
    const range = scrollHeight - clientHeight
    lastTop = scrollTop
    follow = range - scrollTop <= 1
    setScrolled(!follow)
    log.classList.toggle('hasPrevious', scrollTop > 12)

    const track = clientHeight - inset
    rail.hidden = range <= 1 || track <= 32
    if (rail.hidden) return hide()
    const height = Math.max(32, (track * clientHeight) / scrollHeight)
    thumb.style.height = height + 'px'
    thumb.style.transform = `translateY(${((track - height) * scrollTop) / range}px)`
  }

  function sync(anchor: number | null = null, showMovement = false) {
    const previous = lastTop
    // Size the rail before measuring scrollHeight so a shrinking viewport
    // never counts the old overlay as overflow.
    rail.style.height = Math.max(0, log.clientHeight - inset) + 'px'
    if (anchor !== null) log.scrollTop = log.scrollHeight - anchor
    // A wheel/touch move can precede its scroll event in the same frame.
    else if (follow && log.scrollTop >= lastTop) log.scrollTop = log.scrollHeight
    update()
    if (showMovement && previous !== lastTop) reveal()
  }

  log.addEventListener(
    'scroll',
    () => {
      // Ignore our own delayed scroll events, even if a new delta has
      // already increased scrollHeight since we positioned the viewport.
      if (log.scrollTop === lastTop) return
      update()
      reveal()
    },
    { signal },
  )
  const observer = new ResizeObserver(() => sync(null, true))
  observer.observe(log)
  observer.observe(turns)

  rail.addEventListener('pointerleave', reveal, { signal })
  thumb.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0 || event.pointerType === 'touch') return
      event.preventDefault()
      const rect = thumb.getBoundingClientRect()
      grab = (event.clientY - rect.top) / rect.height
      thumb.setPointerCapture(event.pointerId)
      rail.classList.add('dragging')
    },
    { signal },
  )
  thumb.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch' || !thumb.hasPointerCapture(event.pointerId)) return
      const height = thumb.getBoundingClientRect().height
      const track = rail.getBoundingClientRect()
      if (track.height <= height) return
      const progress = (event.clientY - track.top - grab * height) / (track.height - height)
      log.scrollTop = progress * (log.scrollHeight - log.clientHeight)
    },
    { signal },
  )
  thumb.addEventListener(
    'lostpointercapture',
    () => {
      rail.classList.remove('dragging')
      reveal()
    },
    { signal },
  )

  return {
    sync,
    latest() {
      log.scrollTop = log.scrollHeight
      if (lastTop !== log.scrollTop) reveal()
      update()
    },
    pauseForCard() {
      follow = false
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    },
    disconnect() {
      listeners.abort()
      observer.disconnect()
      clearTimeout(hideTimer)
      cancelAnimationFrame(frame)
    },
  }
}
