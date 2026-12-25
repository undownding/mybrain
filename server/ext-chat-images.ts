import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { all, one } from './db.ts'
import {
  asset,
  deleteAsset,
  generateImage,
  imageStats,
  initializeImages,
  storeAsset,
  type Asset,
} from './ext-images.ts'
import { invalid } from './ext-policy.ts'
import { assertNoCredential, hasCredential } from './chat-safety.ts'
import type { OpContext, OpTool } from './ops-types.ts'

const id = z.string().uuid()
const projectId = z.string().min(1).max(100).nullish()
const generation = z.strictObject({
  projectId,
  prompt: z.string().trim().min(1).max(4000),
  parentId: id.nullish(),
  attachmentId: id.nullish(),
})
type Photo = { id: string; name: string; mime: string; size: number; digest: string }

function destination(c: OpContext, id: string | null | undefined) {
  if (c.scope !== 'today') {
    if (id != null && id !== c.scope) invalid('只能操作当前项目的图片。', 403)
    id = c.scope
  }
  if (id == null) return { id: null, label: '未关联项目' }
  const row = one<{ name: string }>(c.ctx, 'SELECT name FROM projects WHERE id=?', id)
  if (!row) invalid('项目不存在。', 404)
  return { id, label: '项目「' + row.name + '」' }
}

function photo(c: OpContext, id: string) {
  initializeImages(c.ctx)
  const item = asset(c.ctx, id)
  if (c.scope !== 'today' && c.scope !== item.projectId) invalid('只能操作当前项目的图片。', 403)
  return item
}

// Listing and resolving sources use the same project, reset and sharing
// boundaries. No filenames or IDs for local-only attachments enter a tool result.
function recent(c: OpContext) {
  const today = c.scope === 'today'
  const where = today
    ? `todayId IN (SELECT id FROM today_messages WHERE role='user' AND id<=?
     AND id>coalesce((SELECT max(id) FROM today_messages WHERE role='system'),0)
     ORDER BY id DESC LIMIT 12)`
    : `messageId IN (SELECT id FROM messages WHERE role='user' AND projectId=?
     AND createdAt>=coalesce((SELECT at FROM context_reset WHERE projectId=?),0)
     AND rowid<=(SELECT rowid FROM messages WHERE id=? AND projectId=?)
     ORDER BY rowid DESC LIMIT 12)`
  return all<Photo>(
    c.ctx,
    `SELECT id,name,mime,size,digest FROM chat_attachments
    WHERE kind='image' AND share=1 AND ${where} ORDER BY rowid DESC LIMIT 12`,
    ...(today ? [c.userId] : [c.scope, c.scope, c.userId, c.scope]),
  ).filter((f) => !hasCredential(f.name))
}
function source(c: OpContext, id: string) {
  const item = recent(c).find((f) => f.id === id)
  if (!item) invalid('找不到同一对话近期分享的图片，请先重新发送。', 404)
  return item
}
function bytes(c: OpContext, file: Photo, preview: boolean) {
  const row = one<{ image: Uint8Array }>(
    c.ctx,
    'SELECT ' +
      (preview ? 'preview' : 'original') +
      ' image FROM chat_attachments WHERE id=? AND share=1 AND digest=?',
    file.id,
    file.digest,
  )
  if (!row?.image) invalid('附件已发生变化。', 409)
  return Buffer.from(row.image)
}

function generationPlan(c: OpContext, args: z.infer<typeof generation>) {
  assertNoCredential(args.prompt)
  if (args.attachmentId && args.parentId) invalid('请只选择一张参考图。')
  const stats = imageStats(c.ctx)
  if (!stats.enabled) invalid('工作台尚未启用付费生图。请先预览并确认设置和月度上限。', 403)
  if (!stats.key) invalid('请在「设置 → 连接与权限」添加独立的生图密钥。', 403)
  if (stats.used >= stats.budget) invalid('本月生图额度已用完。', 429)
  const parent = args.parentId ? photo(c, args.parentId) : null
  const file = args.attachmentId ? source(c, args.attachmentId) : null
  const target = destination(c, args.projectId ?? parent?.projectId)
  if (parent && parent.projectId !== target.id) invalid('编辑时不能变更所属项目。')
  const edit = parent
    ? '会将相簿原图「' + parent.name + '」及其元数据发送至 Image API。'
    : file
      ? '会将对话图片「' + file.name + '」的去元数据预览发送至 Image API。'
      : '将向 Image API 发送提示词。'
  const detail = [
    target.label + ' · ' + stats.model + ' · 1024 × 1024',
    '单独计费，本次使用 1 次。本月已用 ' + stats.used + ' / ' + stats.budget + ' 次。超时也会保留预算。',
    edit,
    '提示词\n' + args.prompt,
  ].join('\n')
  return { detail, file, target }
}
const receipt = (action: string, asset: Asset) =>
  action + '「' + asset.name + '」 · ' + asset.width + ' × ' + asset.height + ' · 相簿 ID ' + asset.id

export const albumTools: OpTool[] = [
  {
    name: 'list_album',
    description: '列出相簿元数据、同一对话近期分享的图片附件 ID，以及独立计费的生图设置和月用量。',
    schema: z.strictObject({ projectId, offset: z.number().int().min(0).max(10000).nullish() }),
    prepare(c, args) {
      const stats = imageStats(c.ctx)
      const target = destination(c, args.projectId)
      const offset = args.offset ?? 0
      const rows = all<
        Pick<Asset, 'id' | 'name' | 'projectId' | 'parentId' | 'width' | 'height' | 'createdAt'>
      >(
        c.ctx,
        `SELECT id,name,projectId,parentId,width,height,createdAt FROM assets
         WHERE (? IS NULL OR projectId=?) ORDER BY createdAt DESC,rowid DESC LIMIT 21 OFFSET ?`,
        target.id,
        target.id,
        offset,
      )
      return {
        data: {
          ...stats,
          assets: rows.slice(0, 20).map((a) => ({ ...a, name: hasCredential(a.name) ? '已隐藏' : a.name })),
          next: rows.length > 20 ? offset + 20 : null,
          attachments: recent(c).map(({ digest, ...meta }) => meta),
        },
      }
    },
  },
  {
    name: 'save_image',
    description: '将同一对话近期分享的图片保存到本地相簿。先用 list_album 获得 attachmentId。',
    schema: z.strictObject({ projectId, attachmentId: id }),
    prepare(c, args) {
      const target = destination(c, args.projectId),
        file = source(c, args.attachmentId)
      const preview = !['image/jpeg', 'image/webp', 'image/png'].includes(file.mime)
      return {
        title: '保存图片到本地相簿',
        detail:
          target.label +
          ' · ' +
          file.name +
          '\n' +
          (preview ? '此格式保存为首帧 WebP。' : '保存原图及原始元数据。'),
        payload: { target, id: file.id, digest: file.digest, preview },
      }
    },
    async apply(c, p) {
      const file = source(c, p.id),
        target = destination(c, p.target.id)
      if (file.digest !== p.digest || target.label !== p.target.label) invalid('项目或图片已变化。', 409)
      initializeImages(c.ctx)
      const saved = await storeAsset(
        c.ctx,
        { name: file.name, projectId: target.id, parentId: null, prompt: '', model: '' },
        bytes(c, file, p.preview),
      )
      return receipt('已保存', saved)
    },
  },
  {
    name: 'generate_image',
    description:
      '拟定一次单独计费的生图或编辑。parentId 是相簿图片，attachmentId 是已分享的对话图片。不指定参考图则生成新图，每次需确认。',
    schema: generation,
    prepare(c, args) {
      const { detail } = generationPlan(c, args)
      return {
        title: args.attachmentId || args.parentId ? '付费编辑图片' : '付费生成图片',
        detail,
        payload: { requestId: randomUUID(), args, detail },
      }
    },
    async apply(c, p) {
      const args = generation.parse(p.args)
      const { file, target, detail } = generationPlan(c, args)
      if (detail !== p.detail) invalid('生图用量、项目或源图片发生变化，请重新确认。', 409)
      const result = await generateImage(
        c.ctx,
        {
          requestId: p.requestId,
          parentId: args.parentId ?? null,
          projectId: target.id,
          prompt: args.prompt,
          confirmed: true,
        },
        file ? { name: file.name, mime: 'image/webp', bytes: bytes(c, file, true) } : undefined,
      )
      return receipt('已生成并保存', result)
    },
  },
  {
    name: 'delete_image',
    description: '从本地相簿删除指定版本的图片，保留其他版本。不可撤销，需确认。',
    schema: z.strictObject({ assetId: id }),
    prepare(c, args) {
      const item = photo(c, args.assetId)
      const target = destination(c, item.projectId)
      return {
        title: '删除相簿图片',
        detail: target.label + ' · ' + item.name + ' · ' + item.id + '\n将删除原图及缩略图，不可撤销。',
        payload: { id: item.id, target },
      }
    },
    async apply(c, p) {
      const item = photo(c, p.id)
      const target = destination(c, item.projectId)
      if (target.id !== p.target.id || target.label !== p.target.label)
        invalid('所属项目已变化，请重新核对。', 409)
      await deleteAsset(c.ctx, item.id)
      return '已删除图片「' + item.name + '」。'
    },
  },
]
