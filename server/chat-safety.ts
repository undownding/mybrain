import { createHash } from 'node:crypto'
import type { Space, FollowupRef } from './contracts.ts'
import { one, write } from './db.ts'
import { invalid } from './ext-policy.ts'

// Detect token formats and credential assignments, never use these patterns
// to decide what operation the user wants to perform.
const credentialFormat =
  /(?:\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{12,}|-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\bBearer\s+[a-zA-Z0-9._~+/-]{12,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/i
const credentialAssignment =
  /(?:api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|client[\s_-]*secret|password|token|密码|密钥|令牌)["']?\s*(?:[:=]|改为|设为|设置为|为|是)\s*["']?[^\s"'，。；,]{4,}/i

export function credentialFinding(normalized: string) {
  const format = credentialFormat.exec(normalized)
  if (format) return { index: format.index, reason: '疑似凭据格式' }
  const assignment = credentialAssignment.exec(normalized)
  if (assignment) return { index: assignment.index, reason: '疑似凭据赋值' }
}

export function hasCredential(text: string): boolean {
  return !!credentialFinding(text.normalize('NFKC'))
}

// Also shield legacy messages and data entered outside chat (e.g. PR titles).
export function promptData(value: unknown) {
  return JSON.stringify(value, (_key, v) =>
    typeof v === 'string' && hasCredential(v) ? '（已隐藏凭据）' : v,
  )
}
export function assertNoCredential(text: string) {
  if (hasCredential(text))
    throw Object.assign(Error('请勿在对话中粘贴凭据。请在设置的「连接与权限」中填写。'), {
      statusCode: 400,
      code: 'credential',
    })
}

export type SendOptions = {
  followup?: FollowupRef
  mode: 'chat' | 'memo'
  shareAttachments: boolean
  requestId?: string
  memoDraft?: number
}
export function messageText(text: string) {
  return text === '/memo' ? '' : text.startsWith('/memo ') ? text.slice(6).trim() : text
}
export function options(v: SendOptions & { text: string } & Partial<FollowupRef>): SendOptions {
  const mode = v.mode === 'memo' || v.text === '/memo' || v.text.startsWith('/memo ') ? 'memo' : 'chat'
  const { followupId, version, followupAction } = v
  if (followupId || version || followupAction) {
    if (!followupId || !version || mode !== 'chat' || !v.text.trim() || /^\/(dream|reset)$/i.test(v.text))
      invalid('请在聊天模式回复有效的跟进。')
  }
  return {
    ...(followupId && version && { followup: { followupId, version, followupAction } }),
    mode,
    memoDraft: v.memoDraft,
    requestId: v.requestId,
    shareAttachments: mode === 'chat' && v.shareAttachments,
  }
}

// Claim a key in the message transaction. A retry must describe exactly the
// same user action, including the local-only flag and all attachment digests.
export function claim(
  ctx: Space,
  scope: string,
  opt: SendOptions,
  text: string,
  files: { digest: string }[],
) {
  if (!opt.requestId) return true
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        scope,
        opt.memoDraft ?? null,
        opt.mode,
        opt.shareAttachments,
        text,
        files.map((f) => f.digest),
        ...(opt.followup
          ? [opt.followup.followupId, opt.followup.version, opt.followup.followupAction ?? null]
          : []),
      ]),
    )
    .digest('hex')
  const previous = one<{ digest: string }>(
    ctx,
    'SELECT digest FROM chat_requests WHERE id=?',
    opt.requestId,
  )
  if (previous && previous.digest !== hash) invalid('请求编号已使用，不能更换内容、项目或共享方式。', 409)
  if (previous) return false
  write(ctx, 'INSERT INTO chat_requests VALUES(?,?,?)', opt.requestId, hash, Date.now())
  return true
}
