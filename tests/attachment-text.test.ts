import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { expect, it } from 'vitest'
import { extractAttachmentText as extract } from '../server/attachment-text.ts'

it('preserves UTF-8 source, Markdown and delimited text without leaking binary fragments', async () => {
  for (const name of ['notes.md', 'data.csv', 'example.ts', 'README']) {
    const text = '    名称,值\r\n项目,🍵\t42\n'
    expect(await extract(name, Buffer.from('\ufeff' + text))).toEqual({ text, truncated: false })
  }
  for (const bytes of [
    Buffer.from(''),
    Buffer.from('  \n'),
    Buffer.from('some text\0binary'),
    Buffer.concat([Buffer.alloc(70000, 65), Buffer.of(0xff)]),
  ])
    expect(await extract('fake.txt', bytes)).toBeUndefined()
})

it('limits text to 24,000 characters without breaking a surrogate pair', async () => {
  const text = '界'.repeat(24_000)
  expect(await extract('a', Buffer.from(text))).toEqual({ text, truncated: false })
  const prefix = text.slice(1)
  expect(await extract('a', Buffer.from(prefix + '💡'))).toEqual({ text: prefix, truncated: true })
})

// Build all fixtures in memory. Do not open local user documents.
const office = it.skipIf(!existsSync('/usr/bin/python3') || !existsSync('/usr/bin/prlimit'))
function zip(parts: Record<string, string>) {
  return execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-S',
      '-c',
      `import json, sys, zipfile
with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
    for key, text in json.load(sys.stdin).items():
        archive.writestr(key, text)`,
    ],
    { input: JSON.stringify(parts) },
  )
}

office(
  'reads Office text only from document parts, in slide order, without following relationships',
  async () => {
    const bytes = zip({
      'word/document.xml':
        '<w:doc xmlns:w="urn:word"><w:p><w:r><w:t>A &amp; </w:t></w:r><w:r><w:t>B</w:t></w:r></w:p></w:doc>',
      'word/comments.xml': '<p><t>not in the document</t></p>',
      'ppt/slides/slide10.xml': '<root><p><t>Last</t></p></root>',
      'ppt/slides/slide2.xml': '<root><p><t>First</t></p></root>',
      'xl/sharedStrings.xml': '<sst><si><t>增速</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<sheet><row><c t="s" r="A1"><v>0</v></c><c r="C1"><f>ignore()</f><v>42</v></c><c t="inlineStr"><is><t>合计</t></is></c></row></sheet>',
    })
    expect(await extract('a.DOCX', bytes)).toEqual({ text: 'A & B', truncated: false })
    expect((await extract('a.pptx', bytes))?.text).toMatch(/First[\s\S]*Last/)
    expect((await extract('a.xlsx', bytes))?.text).toContain('增速\t\t42\t合计')
  },
)
office('rejects DTDs, corrupt containers and oversized compressed Office parts', async () => {
  for (const bytes of [
    Buffer.from('not a zip'),
    zip({ 'word/document.xml': '<!DOCTYPE p [<!ENTITY x "entity">]><doc><p><t>&x;</t></p></doc>' }),
    zip({ 'word/document.xml': '<doc><p><t>' + 'x'.repeat(9 * 1024 * 1024) + '</t></p></doc>' }),
  ])
    expect(await extract('doc.docx', bytes)).toBeUndefined()
  expect(await extract('blank.pptx', zip({ 'ppt/slides/slide1.xml': '<root><p/></root>' }))).toBeUndefined()
})

function pdf(count: number) {
  const pages = Array.from({ length: count }, (_, i) => 4 + 2 * i)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + pages.map((id) => id + ' 0 R').join(' ') + '] /Count ' + count + ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [index, id] of pages.entries()) {
    const content = 'BT /F1 12 Tf 15 120 Td (Page ' + (index + 1) + ') Tj ET\n'
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
        (id + 1) +
        ' 0 R >>',
    )
    objects.push('<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream')
  }
  let body = '%PDF-1.4\n'
  const xref = ['0000000000 65535 f ']
  for (const [i, obj] of objects.entries()) {
    xref.push(String(body.length).padStart(10, '0') + ' 00000 n ')
    body += i + 1 + ' 0 obj\n' + obj + '\nendobj\n'
  }
  return Buffer.from(
    body +
      'xref\n0 ' +
      xref.length +
      '\n' +
      xref.join('\n') +
      '\ntrailer\n<< /Size ' +
      xref.length +
      ' /Root 1 0 R >>\nstartxref\n' +
      body.length +
      '\n%%EOF',
  )
}
it.skipIf(!existsSync('/usr/bin/pdftotext') || !existsSync('/usr/bin/prlimit'))(
  'uses only the first 20 text pages and handles PDF conversion failures',
  async () => {
    expect(await extract('a.pdf', pdf(1))).toEqual({ text: 'Page 1', truncated: false })
    const result = await extract('doc.pdf', pdf(21))
    expect(result?.truncated).toBe(true)
    expect(result?.text).toContain('Page 20')
    expect(result?.text).not.toContain('Page 21')
    expect(await extract('a.pdf', Buffer.from('broken'))).toBeUndefined()
  },
)
