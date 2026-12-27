import { credentialFinding, hasCredential } from './chat-safety.ts'
import { invalid } from './ext-policy.ts'

export function safeRepoPath(path: string) {
  return (
    path.isWellFormed() &&
    path.length <= 1024 &&
    !/[:\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path
      .split('/')
      .every(
        (part) =>
          !!part &&
          !part.startsWith('.') &&
          !/^(?:(?:auth|tokens?|oauth|client[_-]?secret)\.json|known_hosts|authorized_keys)$/i.test(part) &&
          part === part.trim() &&
          !/^(?:node_modules|credentials?|secrets?|id_(?:rsa|ed25519|dsa|ecdsa)|service[-_]?account)(?:$|[._-])/i.test(
            part,
          ) &&
          !/\.(?:env(?:\..*)?|pem|key|p12|pfx|crt|keystore|sqlite\d*|db|log|mbkp|bak|local|jsonl)(?:$|-)/i.test(
            part,
          ),
      )
  )
}

// Only errors constructed from application-owned reasons and checked locations
// may be kept in a chat activity. Never include matched values or source lines.
export class RepoCheckError extends Error {
  statusCode = 400
}

function location(path: string, line: number) {
  const visible = safeRepoPath(path) && path.length <= 160 && !hasCredential(path)
  return (visible ? path : '受保护文件') + ' 第 ' + line + ' 行'
}

// Repository source has a grammar that ordinary messages, attachments, shell
// output and MCP arguments do not. Mask only syntax for simple lookups and
// recognizable test fixtures. Preserve offsets, other assignments and token
// signatures, even on a line containing more than one assignment.
function sourceLine(path: string, line: string) {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return line
  const mask = (match: string) => match.replace('=', ' ')
  let code = line.replace(
    /^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:await\s+)?(?:[\w$]+\.)*[a-zA-Z_$][\w$]*\(\s*(?:[a-zA-Z_$][\w$]*)?\s*\)\s*;?\s*$/,
    mask,
  )
  if (/(?:^|\/)(?:tests?|__tests__)\//.test(path) || /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(path)) {
    code = code.replace(
      /(["'])(?:\\n)?(?:access_token|api_key)\s*=\s*(?:sensitive|(?:example|dummy|mock|test)(?:[-_](?:test|only|value|key|token))?)\1/g,
      mask,
    )
    // A quoted WWW-Authenticate parameter isn't a bearer token. Also
    // recognize test values derived entirely from the field's own name.
    code = code
      .replace(/\bBearer(?=\s+error_description\s*=\s*["'])/gi, '      ')
      .replace(
        /\b([a-z][a-z0-9]*)_api_key\s*:\s*(["'])(?:test|mock|dummy|private|public)-\1-key\2/gi,
        (match) => match.replace(':', ' '),
      )
  }
  return code
}

function finding(text: string) {
  const url = /https?:\/\/[^\s/@]+@/i.exec(text)
  return url ? { index: url.index, reason: '地址含登录信息' } : credentialFinding(text)
}

export function checkText(value: string, path = '') {
  if (!value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    invalid('只支持 UTF-8 文本文件。')
  const normalized = value.normalize('NFKC')
  if (!finding(normalized)) return
  const checked = normalized
    .split('\n')
    .map((line) => sourceLine(path, line))
    .join('\n')
  const hit = finding(checked)
  if (hit) {
    const line = checked.slice(0, hit.index).split('\n').length
    throw new RepoCheckError(location(path, line) + ' 存在' + hit.reason + '，已阻止访问。请在本机核对。')
  }
}

// Scan old lines and context as well as additions. Only actual hunk lines
// receive source treatment. Commit messages, paths, headers and card text
// are still subject to the ordinary rules.
export function checkRepoPatch(raw: string, origin = '提交差异') {
  const text = raw.normalize('NFKC')
  if (!finding(text) && !/[:=][ \t]*\r?\n[+ -]/.test(text)) return
  let path = ''
  let old = 0,
    next = 0,
    remaining = 0
  const lines = text.split('\n')
  const positions = new Map<number, string>()
  const checked = lines
    .map((line, index) => {
      if (line.startsWith('diff --git ')) {
        path = ''
        remaining = 0
      } else if (!remaining && line.startsWith('--- a/')) {
        path = line.slice(6).replace(/\t$/, '')
      } else if (!remaining && line.startsWith('+++ b/')) {
        path = line.slice(6).replace(/\t$/, '')
      } else if (line.startsWith('@@ ')) {
        const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
        if (range) {
          old = Number(range[1])
          next = Number(range[3])
          remaining = Number(range[2] ?? 1) + Number(range[4] ?? 1)
        }
      } else if (remaining > 0 && /^[ +-]/.test(line)) {
        const number = line[0] === '-' ? old : next
        if (line[0] !== '+') old++
        if (line[0] !== '-') next++
        remaining -= line[0] === ' ' ? 2 : 1
        const body = line.slice(1)
        if (finding(body) || /[:=]\s*$/.test(body)) {
          positions.set(index, (line[0] === '-' ? '原文 ' : '') + location(path, number))
          return ' ' + sourceLine(path, body)
        }
        // An assignment can span lines. Keep the diff marker out of its value.
        return ' ' + body
      }
      return line
    })
    .join('\n')
  const hit = finding(checked)
  if (hit) {
    const at = checked.slice(0, hit.index).split('\n').length - 1
    const where = positions.get(at) ?? '第 ' + (at + 1) + ' 行'
    throw new RepoCheckError(origin + '的' + where + ' 存在' + hit.reason + '，请在本机核对后重试。')
  }
}
