import { memo, useLayoutEffect, useRef } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ElementContent, Root } from 'hast'
import { fadeMs, type ChatFrame, type Fade } from './chat-stream'

export { ActivitySteps } from './ActivitySteps'

// Like Streamdown's animate plugin, work on rendered Markdown text. Group by
// paint instead of whitespace so a Chinese paragraph can fade incrementally.
// Only the last few frames need spans, even for very long replies.
function revealText(source: string, fades: Fade[]) {
  return () => (tree: Root) => {
    function split(node: ElementContent): ElementContent | ElementContent[] {
      if (node.type === 'element') {
        if (!['pre', 'code', 'svg', 'math'].includes(node.tagName))
          node.children = node.children.flatMap(split)
        return node
      }
      if (node.type !== 'text' || !node.value.trim()) return node
      const end = node.position?.end.offset
      if (end == null || end <= fades[0].start) return node
      // Work backwards from the end of the node. If Markdown has decoded
      // an entity or escape, leave that prefix intact rather than guessing
      // the source offset and potentially splitting a Unicode character.
      const parts: ElementContent[] = []
      let cursor = end
      let prefix = node.value
      for (let i = fades.length - 1; i >= 0 && prefix; i--) {
        const { start, at } = fades[i]
        if (start >= cursor) continue
        const piece = source.slice(Math.max(start, cursor - prefix.length), cursor)
        if (!prefix.endsWith(piece)) break
        parts.unshift({
          type: 'element',
          tagName: 'span',
          properties: { dataReveal: at },
          children: [{ type: 'text', value: piece }],
        })
        cursor -= piece.length
        prefix = prefix.slice(0, -piece.length)
      }
      if (prefix) parts.unshift({ type: 'text', value: prefix })
      return parts
    }
    for (const child of tree.children) if (child.type === 'element') split(child)
  }
}

const plugins = [remarkGfm]
const components: Components = {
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
}

export const MarkdownReply = memo(function MarkdownReply({ text, fades }: ChatFrame) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!fades?.length) return
    // Markdown can re-parent text as a link or bold span closes. Resume at
    // the original frame time even when React has replaced the DOM node.
    for (const el of root.current!.querySelectorAll<HTMLElement>('[data-reveal]')) {
      const at = Number(el.dataset.reveal)
      const previous = el.getAnimations()[0]
      if (previous?.startTime === at) continue
      previous?.cancel()
      if (performance.now() - at < fadeMs)
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: fadeMs, easing: 'ease-out' }).startTime =
          at
    }
  }, [fades])
  return (
    <div className="chatMarkdown" ref={root}>
      <Markdown
        remarkPlugins={plugins}
        rehypePlugins={fades?.length ? [revealText(text, fades)] : undefined}
        skipHtml
        components={components}
      >
        {text}
      </Markdown>
    </div>
  )
})
