import { execFile } from 'node:child_process'
import { extname } from 'node:path'
import { maxAttachmentBytes } from './chat-limits.ts'

const maxChars = 24_000
const maxPages = 20

// The input is always stdin. Neither the supplied name nor the document
// content becomes a command argument, a filesystem path or a URL.
function convert(command: string[], bytes: Buffer) {
  return new Promise<Buffer | undefined>((resolve) => {
    const child = execFile(
      '/usr/bin/prlimit',
      ['--as=268435456', '--cpu=3', '--core=0', '--', ...command],
      {
        cwd: '/',
        env: { LANG: 'C.UTF-8', HOME: '/nonexistent' },
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'buffer',
      },
      (err, stdout) => resolve(err ? undefined : stdout),
    )
    // Invalid documents can cause an early exit before stdin is drained.
    child.stdin?.on('error', () => {}).end(bytes)
  })
}

// Only read the selected Office XML parts, in memory. Never extract paths,
// follow relationships, evaluate formulas, process DTDs or run macros.
// Python's isolated mode disables user site packages and the working directory.
const officeReader = String.raw`
import io, re, sys, zipfile
from xml.etree import ElementTree as ET

kind = sys.argv[1]
budget = 8 * 1024 * 1024
remaining = int(sys.argv[2])
archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
names = archive.namelist()
if len(names) > 4096 or len(set(names)) != len(names):
    raise ValueError()

def xml(name):
    global budget
    info = archive.getinfo(name)
    if info.flag_bits & 1 or info.compress_type not in (0, 8) or info.file_size > budget:
        raise ValueError()
    with archive.open(info) as stream:
        data = stream.read(budget + 1)
    budget -= len(data)
    if budget < 0 or len(data) != info.file_size:
        raise ValueError()
    text = data.decode('utf-8-sig')
    if '\x00' in text or '<!DOCTYPE' in text or '<!ENTITY' in text:
        raise ValueError()
    return ET.fromstring(text)

def emit(text):
    global remaining
    sys.stdout.write(text[:remaining])
    remaining -= len(text)
    if remaining <= 0:
        sys.exit(0)

def content(node):
    return ''.join(t.text or '' for t in node.iterfind('.//{*}t'))

def numbered(prefix):
    parts = []
    for name in names:
        match = re.fullmatch(prefix + r'([0-9]{1,6})\.xml', name)
        if match:
            parts.append((int(match[1]), name))
    return sorted(parts)

if kind == '.xlsx':
    shared = [content(s) for s in xml('xl/sharedStrings.xml').iterfind('{*}si')] if 'xl/sharedStrings.xml' in names else []
    for number, name in numbered('xl/worksheets/sheet'):
        emit('[工作表 %d]\n' % number)
        for row in xml(name).iterfind('.//{*}row'):
            previous = 0
            for cell in row.iterfind('{*}c'):
                # Blank columns are often omitted from the XML.
                column = previous + 1
                ref = re.fullmatch(r'([A-Z]{1,3})[0-9]+', cell.get('r', ''))
                if ref:
                    column = 0
                    for letter in ref[1]:
                        column = 26 * column + ord(letter) - 64
                    if not previous < column <= 16384:
                        raise ValueError()
                value = cell.findtext('{*}v', '')
                if cell.get('t') == 's':
                    index = int(value)
                    if not 0 <= index < len(shared):
                        raise ValueError()
                    value = shared[index]
                elif cell.get('t') == 'inlineStr':
                    value = content(cell)
                emit('\t' * (column - (previous or 1)) + value)
                previous = column
            emit('\n')
else:
    parts = numbered('ppt/slides/slide') if kind == '.pptx' else [(0, 'word/document.xml')]
    for number, name in parts:
        if number:
            emit('[幻灯片 %d]\n' % number)
        for paragraph in xml(name).iterfind('.//{*}p'):
            emit(content(paragraph) + '\n')
`

export async function extractAttachmentText(
  name: string,
  bytes: Buffer,
  budget = maxChars,
): Promise<{ text: string; truncated: boolean } | undefined> {
  if (!bytes.length || bytes.length > maxAttachmentBytes) return
  const limit = Math.min(maxChars, budget)
  const ext = extname(name).toLowerCase()
  const decode = new TextDecoder('utf-8', { fatal: true })
  let text: string
  let truncated = false
  try {
    if (ext === '.pdf' || bytes.subarray(0, 5).toString() === '%PDF-') {
      const result = await convert(
        ['/usr/bin/pdftotext', '-q', '-f', '1', '-l', String(maxPages + 1), '-enc', 'UTF-8', '-', '-'],
        bytes,
      )
      if (!result) return
      const pages = decode.decode(result).split('\f')
      if (pages.at(-1) === '') pages.pop()
      truncated = pages.length > maxPages
      text = pages.slice(0, maxPages).join('\n').trim()
    } else if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
      const result = await convert(
        ['/usr/bin/python3', '-I', '-S', '-c', officeReader, ext, String(limit + 1)],
        bytes,
      )
      if (!result) return
      text = decode.decode(result)
      if (!text.replace(/^\[(?:幻灯片|工作表) [0-9]+\]$/gm, '').trim()) return
      truncated = text.length > limit
      text = text.trimEnd()
    } else {
      // Validate the whole stream even after hitting the model limit. A binary
      // file with a text header must not be forwarded as a text document.
      text = ''
      const step = 65536
      for (let start = 0; start < bytes.length; start += step) {
        const end = start + step
        const chunk = decode.decode(bytes.subarray(start, end), { stream: end < bytes.length })
        if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(chunk)) return
        if (text.length <= limit) text += chunk
      }
    }
  } catch {
    return
  }
  if (!text.trim()) return
  // Do not send half a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(limit - 1)) ? limit - 1 : limit
  return { text: text.slice(0, end), truncated: truncated || text.length > limit }
}
