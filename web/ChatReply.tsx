import { memo, useLayoutEffect, useRef } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { WebSource } from '../server/web-search'
import type { ElementContent, Root } from 'hast'
import { fadeMs, type ChatFrame, type Fade } from './chat-stream'

export { ActivitySteps } from './ActivitySteps'

function sourceUrl(source: WebSource | undefined) {
  if (!source || !/^https?:\/\//i.test(source.url)) return
  try {
    const url = new URL(source.url)
    if (!url.username && !url.password) return url
  } catch {
    return
  }
}

export const SearchSources = memo(function SearchSources({ sources }: { sources: WebSource[] }) {
  if (!sources.length) return null
  return (
    <ol className="chatSources" aria-label="网页来源">
      {sources.map((source, index) => {
        const link = sourceUrl(source)
        return (
          link && (
            <li key={link.href}>
              <a href={link.href} target="_blank" rel="noopener noreferrer" title={link.href}>
                [{index + 1}] {source.title && <bdi>{source.title} · </bdi>}
                {link.hostname}
              </a>
            </li>
          )
        )
      })}
    </ol>
  )
})

// Like Streamdown's animate plugin, work on rendered Markdown text. Group by
// paint instead of whitespace so a Chinese paragraph can fade incrementally.
// Only the last few frames need spans, even for very long replies.
function formatText(source: string, fades: Fade[] = [], sources: WebSource[] = []) {
  return () => (tree: Root) => {
    function reveal(value: string, end: number): ElementContent[] {
      if (!fades.length || end <= fades[0].start || !value.trim()) return [{ type: 'text', value }]
      // Work backwards from the end of the node. If Markdown has decoded
      // an entity or escape, leave that prefix intact rather than guessing
      // the source offset and potentially splitting a Unicode character.
      const parts: ElementContent[] = []
      let cursor = end
      let prefix = value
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

    function split(node: ElementContent, linked = false): ElementContent | ElementContent[] {
      if (node.type === 'element') {
        if (!['pre', 'code', 'svg', 'math'].includes(node.tagName))
          node.children = node.children.flatMap((child) => split(child, linked || node.tagName === 'a'))
        return node
      }
      if (node.type !== 'text' || !node.value.trim()) return node
      const end = node.position?.end.offset
      if (end == null) return node
      const { value } = node
      if (linked || !sources.length || !value.includes('[')) return reveal(value, end)

      // Match citations before a paint cuts through "[1]". Never invent a
      // target for an unknown number or create a nested anchor.
      const parts: ElementContent[] = []
      const base = end - value.length
      let from = 0
      for (const match of value.matchAll(/\[([1-9]\d*)\]/g)) {
        const url = sourceUrl(sources[Number(match[1]) - 1])
        if (!url) continue
        if (match.index > from) parts.push(...reveal(value.slice(from, match.index), base + match.index))
        from = match.index + match[0].length
        parts.push({
          type: 'element',
          tagName: 'a',
          properties: { href: url.href },
          children: reveal(match[0], base + from),
        })
      }
      if (from < value.length) parts.push(...reveal(value.slice(from), end))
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

export const MarkdownReply = memo(function MarkdownReply({
  text,
  fades,
  sources,
}: ChatFrame & { sources?: WebSource[] }) {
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
  }, [fades, sources])
  return (
    <div className="chatMarkdown" ref={root}>
      <Markdown
        remarkPlugins={plugins}
        rehypePlugins={fades?.length || sources?.length ? [formatText(text, fades, sources)] : undefined}
        skipHtml
        components={components}
      >
        {text}
      </Markdown>
    </div>
  )
})
