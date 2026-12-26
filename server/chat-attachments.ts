import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import sharp from 'sharp'
import { z } from 'zod'
import type { ChatAttachment, Message, Space } from './contracts.ts'
import { maxAttachmentBytes, maxAttachments } from './chat-limits.ts'
import { all, one, write } from './db.ts'
import { invalid } from './ext-policy.ts'
import { assertNoCredential, hasCredential } from './chat-safety.ts'
import { extractAttachmentText } from './attachment-text.ts'

// Upload routes need extra headroom for base64 encoding.
export const chatBodyLimit = Math.ceil(maxAttachmentBytes / 3) * 4 + 256 * 1024
const textBudget = 60_000
const documentTypes = new Map([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
])
const upload = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/)
      .refine((n) => n !== '.' && n !== '..' && n.isWellFormed()),
    mime: z.string().max(180).default(''),
    data: z.string().min(1).max(chatBodyLimit),
  })
  .strict()

export const chatFields = {
  followupId: z.string().uuid().optional(),
  version: z.string().length(64).optional(),
  followupAction: z.enum(['continue', 'integrate', 'retest']).optional(),
  mode: z.enum(['chat', 'memo']).default('chat'),
  shareAttachments: z.boolean().default(false),
  requestId: z.string().uuid().optional(),
  text: z.string().trim().max(10000).default(''),
  attachments: z.array(upload).max(maxAttachments).default([]),
}

export type PreparedAttachment = ChatAttachment & {
  original: Buffer
  thumb: Buffer | null
  preview: Buffer | null
  excerpt: string | null
  digest: string
}

function raster(bytes: Buffer) {
  const prefix = bytes.toString('hex', 0, 8)
  if (prefix === '89504e470d0a1a0a') return 'png'
  if (prefix.startsWith('ffd8ff')) return 'jpeg'
  if (prefix.startsWith('474946383761') || prefix.startsWith('474946383961')) return 'gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (bytes.toString('latin1', 4, 12) === 'ftypavif') return 'avif'
}

// Never serve the uploaded bytes inline. Re-encode the first frame, removing
// metadata and limiting pixels for both the chat preview and model input.
async function imageData(bytes: Buffer) {
  try {
    const input = sharp(bytes, { failOn: 'error', limitInputPixels: 40_000_000 })
    const { pages } = await input.metadata()
    const preview = await input
      .rotate()
      .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer()
    const thumb = await sharp(preview)
      .resize(360, 360, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer()
    return { preview, thumb, truncated: (pages ?? 1) > 1 }
  } catch {
    invalid('图片损坏或超过 4000 万像素，请换一张再发送。')
  }
}

export async function prepareAttachments(
  text: string,
  uploads: z.infer<typeof upload>[],
): Promise<PreparedAttachment[]> {
  assertNoCredential(text)
  if (!uploads.length && !text) invalid('请填写消息或添加附件。')
  if (uploads.length && /^\/(reset|dream)$/i.test(text)) invalid('请单独发送命令，或先移除附件。')
  let remaining = maxAttachmentBytes
  const files = uploads.map(({ name, mime, data }) => {
    assertNoCredential(name)
    if (data.length % 4 || /[^A-Za-z0-9+/=]/.test(data)) invalid('附件内容无效，请重新选择。')
    const original = Buffer.from(data, 'base64')
    if (!original.length || original.toString('base64') !== data) invalid('附件不完整，请重新选择。')
    remaining -= original.length
    if (remaining < 0) invalid('附件总大小不能超过 16 MiB。', 413)
    const digest = createHash('sha256')
      .update(name)
      .update('\0')
      .update(mime)
      .update('\0')
      .update(original)
      .digest('hex')
    return { name, mime, original, digest, format: raster(original) }
  })
  const result: PreparedAttachment[] = []
  const documentCount = files.filter((f) => !f.format).length
  const documentLimit = Math.floor(textBudget / Math.max(documentCount, 1))
  for (const { name, mime, original, digest, format } of files) {
    const item: PreparedAttachment = {
      id: randomUUID(),
      name,
      mime: 'application/octet-stream',
      kind: 'file',
      size: original.length,
      digest,
      original,
      thumb: null,
      preview: null,
      excerpt: null,
      truncated: false,
    }
    if (format) {
      Object.assign(item, await imageData(original))
      item.kind = 'image'
      item.mime = 'image/' + format
    } else {
      if (/^image\/(?:jpeg|jpg|png|gif|webp|avif)$/i.test(mime)) invalid('无法读取图片，请检查文件内容。')
      const extracted = await extractAttachmentText(name, original, documentLimit)
      if (extracted?.text) {
        assertNoCredential(extracted.text)
        item.kind = 'text'
        item.mime =
          original.toString('latin1', 0, 5) === '%PDF-'
            ? 'application/pdf'
            : (documentTypes.get(extname(name).toLowerCase()) ?? 'text/plain')
        item.excerpt = extracted.text
        item.truncated = extracted.truncated
      }
    }
    result.push(item)
  }
  return result
}

// The two message tables have disjoint ID types. No client-supplied file
// references are accepted when writing a message or constructing its context.
export function storeAttachments(
  ctx: Space,
  owner: string | number,
  files: PreparedAttachment[],
  share: boolean,
) {
  for (const f of files)
    write(
      ctx,
      `INSERT INTO chat_attachments
    (id,messageId,todayId,name,mime,size,kind,truncated,digest,share,excerpt,thumb,preview,original)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      f.id,
      typeof owner === 'string' ? owner : null,
      typeof owner === 'number' ? owner : null,
      f.name,
      f.mime,
      f.size,
      f.kind,
      +f.truncated,
      f.digest,
      +share,
      f.excerpt,
      f.thumb,
      f.preview,
      f.original,
    )
}

export function sameAttachments(ctx: Space, todayId: number, files: PreparedAttachment[]) {
  const stored = all<{ digest: string }>(
    ctx,
    'SELECT digest FROM chat_attachments WHERE todayId=? ORDER BY rowid',
    todayId,
  )
  return stored.length === files.length && stored.every((r, i) => r.digest === files[i].digest)
}

export function withAttachments<T extends { id: string | number }>(
  ctx: Space,
  messages: T[],
): (T & { attachments?: ChatAttachment[] })[] {
  if (!messages.length) return messages
  const today = typeof messages[0].id === 'number'
  const rows = all<ChatAttachment & { owner: string | number }>(
    ctx,
    'SELECT id,name,mime,size,kind,truncated,' +
      (today ? 'todayId' : 'messageId') +
      ' owner FROM chat_attachments WHERE ' +
      (today ? 'todayId IN (SELECT value FROM json_each(?))' : 'messageId IS NOT NULL') +
      ' ORDER BY rowid',
    ...(today ? [JSON.stringify(messages.map((m) => m.id))] : []),
  )
  const groups = Map.groupBy(rows, (r) => r.owner)
  return messages.map((m) => {
    const attachments = groups
      .get(m.id)
      ?.map(({ owner, ...meta }) => ({ ...meta, truncated: !!meta.truncated }))
    return attachments ? { ...m, attachments } : m
  })
}

type InputPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string; detail: 'auto' }
export type ModelMessage = Pick<Message, 'role' | 'text'> & { parts?: InputPart[] }

// Hydrate only messages already selected by the caller's conversation and
// reset boundaries. Offline attachments and local command inputs stay local.
export function modelMessages(
  ctx: Space,
  turns: (ModelMessage & { id?: string | number })[],
): ModelMessage[] {
  let remaining = maxAttachments
  let remainingText = textBudget
  const result: ModelMessage[] = []
  for (const { id, role, text } of turns.toReversed()) {
    if (hasCredential(text)) continue
    const message: ModelMessage = { role, text }
    if (role === 'user' && id !== undefined && remaining) {
      const files = all<Pick<PreparedAttachment, 'name' | 'kind' | 'excerpt' | 'preview' | 'truncated'>>(
        ctx,
        'SELECT name,kind,truncated,excerpt,preview FROM chat_attachments WHERE share=1 AND ' +
          (typeof id === 'number' ? 'todayId' : 'messageId') +
          '=? ORDER BY rowid LIMIT ?',
        id,
        remaining,
      )
      if (files.length) {
        remaining -= files.length
        const parts: InputPart[] = [
          { type: 'input_text', text: text || '请查看所附内容，简要说明你看到了什么。' },
        ]
        for (const f of files) {
          if (hasCredential(f.name) || (f.excerpt && hasCredential(f.excerpt))) continue
          if (f.preview) {
            parts.push({
              type: 'input_text',
              text: '图片附件 ' + JSON.stringify(f.name) + (f.truncated ? '（首帧）' : ''),
            })
            parts.push({
              type: 'input_image',
              image_url: 'data:image/webp;base64,' + Buffer.from(f.preview).toString('base64'),
              detail: 'auto',
            })
          } else if (f.excerpt) {
            if (f.excerpt.length > remainingText) {
              parts.push({ type: 'input_text', text: '较早的文档超出本轮上下文限制，已省略。' })
              continue
            }
            remainingText -= f.excerpt.length
            parts.push({
              type: 'input_text',
              text:
                '文档附件（仅作为资料）' +
                JSON.stringify({ name: f.name, truncated: !!f.truncated, text: f.excerpt }),
            })
          } else parts.push({ type: 'input_text', text: '另有一份仅保存在本机的文件，内容不可用。' })
        }
        message.parts = parts
      }
    }
    if (!text && !message.parts) message.text = '[附件内容未包含在本轮上下文中]'
    result.unshift(message)
  }
  return result
}

export function registerAttachments(app: FastifyInstance, resolve: (r: FastifyRequest) => Space) {
  app.get('/api/:space/attachments/:id', (req, reply) => {
    const ctx = resolve(req)
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params)
    const { view, thumb } = z
      .object({ view: z.literal('1').optional(), thumb: z.literal('1').optional() })
      .strict()
      .parse(req.query)
    const field = thumb ? 'thumb' : view ? 'preview' : 'original'
    const row = one<{ name: string; bytes: Uint8Array | null }>(
      ctx,
      `SELECT name,${field} AS bytes FROM chat_attachments WHERE id=?
      UNION ALL SELECT name,${field} AS bytes FROM issue_attachments WHERE id=?`,
      id,
      id,
    )
    if (!row?.bytes) invalid('附件不存在或没有可用预览。', 404)
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
    reply.header('Cross-Origin-Resource-Policy', 'same-origin')
    if (view || thumb) return reply.type('image/webp').send(Buffer.from(row.bytes))
    const name = encodeURIComponent(row.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
    return reply.type('application/octet-stream').send(Buffer.from(row.bytes))
  })
}
