import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ActivitySteps, MarkdownReply } from '../web/ChatReply.tsx'

function reply(text: string, ...starts: number[]) {
  const fades = starts.length ? starts.map((start, i) => ({ start, at: (i + 1) * 40 })) : undefined
  return renderToStaticMarkup(createElement(MarkdownReply, { text, fades }))
}

it('fades only recent Chinese batches and leaves no animation markup in history', () => {
  const text = '已经完成第一步🐉'
  expect(reply(text, 2, 4)).toContain(
    '已经<span data-reveal="40">完成</span><span data-reveal="80">第一步🐉</span>',
  )
  expect(reply(text)).toContain('<p>' + text + '</p>')
  expect(reply(text)).not.toContain('<span')
})

it('keeps inline and fenced code intact while revealing text in GFM tables and links', () => {
  const text = [
    '| 说明 | 命令 |',
    '| --- | --- |',
    '| [文档](https://example.org/) | `pnpm test` |',
    '',
    '```js',
    'a < b',
    '```',
  ].join('\n')
  const html = reply(text, 0)
  expect(html).toContain('<th><span data-reveal="40">说明</span></th>')
  expect(html).toContain('href="https://example.org/"')
  expect(html).toContain('<span data-reveal="40">文档</span></a>')
  expect(html).toContain('<code>pnpm test</code>')
  expect(html).toContain('<pre><code class="language-js">a &lt; b\n</code></pre>')
})

it('preserves escaped text and the Markdown safety rules during streaming', () => {
  expect(reply('原文&amp;', 2)).toBe(reply('原文&amp;'))
  expect(reply('原文&#128009;结束', 10)).toBe(reply('原文&#128009;结束'))
  const prefix = '原文 \\* &amp; '
  const text = prefix + '追加 [链接](javascript:alert(1)) ![图片](https://example.org/) <script>x</script>'
  const html = reply(text, prefix.length)
  expect(html).toContain('原文 * &amp; <span data-reveal="40">追加 ')
  expect(html).not.toMatch(/javascript:|<a |<img|<script/)
  expect(html.replace(/<span data-reveal="\d+">([^<]*)<\/span>/g, '$1')).toBe(reply(text))
})

it('surfaces failed tools in the collapsed summary and retains the error detail', () => {
  const html = renderToStaticMarkup(
    createElement(ActivitySteps, {
      items: [
        {
          id: 1,
          kind: 'tool',
          label: '读取文件',
          status: 'error',
          detail: '不可用',
          startedAt: 1,
          endedAt: 2,
        },
      ],
    }),
  )
  expect(html.split('</summary>')[0]).toContain('1 步未完成')
  expect(html).toContain('data-status="error"')
  expect(html).toContain('不可用')
})
