import { randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import sharp from 'sharp'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Space } from './contracts.ts'
import { all, one, settings, secret, tx, write } from './db.ts'
import { invalid } from './ext-policy.ts'

const maxBytes = 16 * 1024 * 1024
const model = 'gpt-image-2.5-flare'
const pid = z.string().min(1).max(100).nullable().default(null)
const generation = z
  .object({
    requestId: z.string().uuid(),
    confirmed: z.literal(true),
    projectId: pid,
    parentId: z.string().uuid().nullable().default(null),
    prompt: z.string().trim().min(1).max(4000),
  })
  .strict()
const upload = z
  .object({
    name: z.string().trim().min(1).max(255),
    projectId: pid,
    data: z
      .string()
      .min(4)
      .max(Math.ceil(maxBytes / 3) * 4),
  })
  .strict()

type Generate = z.infer<typeof generation>
export type Asset = {
  id: string
  name: string
  mime: string
  width: number
  height: number
  size: number
  createdAt: number
  projectId: string | null
  parentId: string | null
  prompt: string
  model: string
}
type Meta = Pick<Asset, 'projectId' | 'name' | 'parentId' | 'prompt' | 'model'>
const ext = (mime: string) => (mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png')

export function initializeImages(ctx: Space) {
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,name TEXT NOT NULL,mime TEXT NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,
    size INTEGER NOT NULL,createdAt INTEGER NOT NULL,projectId TEXT REFERENCES projects(id) ON DELETE SET NULL,
    parentId TEXT REFERENCES assets(id) ON DELETE SET NULL,prompt TEXT NOT NULL,model TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS imageRequests (
    requestId TEXT PRIMARY KEY,month TEXT NOT NULL,createdAt INTEGER NOT NULL,assetId TEXT
  );`)
}

function pathFor(ctx: Space, id: string, thumb = false) {
  return join(ctx.dir, 'assets', id + (thumb ? '.thumb.webp' : '.original'))
}

function monthNow(ctx: Space) {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    timeZone: settings(ctx).timezone,
  }).format(Date.now())
}

function usage(ctx: Space, month: string) {
  return one<{ n: number }>(ctx, 'SELECT COUNT(*) n FROM imageRequests WHERE month=?', month)!.n
}

export function imageStats(ctx: Space) {
  initializeImages(ctx)
  const config = settings(ctx)
  return {
    enabled: config.images,
    budget: config.imageBudget,
    used: usage(ctx, monthNow(ctx)),
    key: !!secret(ctx, 'images'),
    model,
  }
}

export function asset(ctx: Space, id: string) {
  const row = one<Asset>(ctx, 'SELECT * FROM assets WHERE id=?', id)
  if (!row) invalid('图片不存在。', 404)
  return row
}

function checkProject(ctx: Space, id: string | null) {
  if (id !== null && !one(ctx, 'SELECT id FROM projects WHERE id=?', id)) invalid('项目不存在。')
}

function decode(data: string) {
  if (data.length % 4 || /[^A-Za-z0-9+/=]/.test(data)) invalid('图片内容无效。')
  const bytes = Buffer.from(data, 'base64')
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== data)
    invalid('图片不完整或超过 16 MiB。')
  return bytes
}

export async function storeAsset(ctx: Space, meta: Meta, bytes: Buffer): Promise<Asset> {
  checkProject(ctx, meta.projectId)
  if (!bytes.length || bytes.length > maxBytes) invalid('图片不完整或超过 16 MiB。')
  // Reject SVG, PDFs and non-raster inputs before asking an image decoder to inspect the file.
  const magic = bytes.toString('hex', 0, 8)
  const format =
    magic === '89504e470d0a1a0a'
      ? 'png'
      : magic.startsWith('ffd8ff')
        ? 'jpeg'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
          ? 'webp'
          : null
  if (!format) invalid('仅支持 JPEG、PNG 和 WebP 图片。')
  const image = sharp(bytes, { failOn: 'error', limitInputPixels: 36_000_000 })
  const {
    width,
    height,
    format: actual,
  } = await image.metadata().catch(() => invalid('图片无法读取或超过 3600 万像素。'))
  if (format !== actual || !width || !height) invalid('图片格式不正确。')
  const thumbnail = await image
    .rotate()
    .resize(560, 560, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer()
    .catch(() => invalid('图片损坏，无法创建缩略图。'))
  const id = randomUUID(),
    createdAt = Date.now(),
    mime = 'image/' + format
  const name =
    (meta.name
      .replace(/[\x00-\x1F\x7F/\\]/g, '_')
      .replace(/\.[^.]+$/, '')
      .slice(0, 110) || 'image') +
    '.' +
    ext(mime)
  mkdirSync(join(ctx.dir, 'assets'), { recursive: true, mode: 0o700 })
  await writeFile(pathFor(ctx, id), bytes, { flag: 'wx', mode: 0o600 })
  try {
    await writeFile(pathFor(ctx, id, true), thumbnail, { flag: 'wx', mode: 0o600 })
    write(
      ctx,
      'INSERT INTO assets(id,name,mime,width,height,size,createdAt,projectId,parentId,prompt,model) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id,
      name,
      mime,
      width,
      height,
      bytes.length,
      createdAt,
      meta.projectId,
      meta.parentId,
      meta.prompt,
      meta.model,
    )
  } catch (e) {
    await Promise.allSettled([unlink(pathFor(ctx, id)), unlink(pathFor(ctx, id, true))])
    throw e
  }
  return asset(ctx, id)
}

type Reference = { name: string; mime: string; bytes: Buffer }
interface ImageProvider {
  generate: (request: Generate, source: Asset | Reference | null) => Promise<Buffer>
}
function openai(ctx: Space, apiKey: string): ImageProvider {
  return {
    async generate({ prompt }, source) {
      const headers: Record<string, string> = { Authorization: 'Bearer ' + apiKey }
      const inputs = { model, prompt, quality: 'medium', size: '1024x1024', output_format: 'png' }
      let body: string | FormData
      if (source) {
        const bytes = 'bytes' in source ? source.bytes : await readFile(pathFor(ctx, source.id))
        body = new FormData()
        for (const [key, value] of Object.entries(inputs)) body.set(key, value)
        body.set(
          'image[]',
          new Blob([new Uint8Array(bytes)], { type: source.mime }),
          'reference.' + ext(source.mime),
        )
      } else {
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(inputs)
      }
      const response = await fetch(
        'https://api.openai.com/v1/images/' + (source ? 'edits' : 'generations'),
        {
          method: 'POST',
          body,
          headers,
          signal: AbortSignal.timeout(240_000),
          redirect: 'error',
        },
      ).catch(() => invalid('生图请求中断，已保留本次预算。请先核对账单再重试。', 502))
      if (!response.ok)
        invalid('生图服务返回 HTTP ' + response.status + '，请检查密钥、模型权限及额度。', 502)
      const result = z
        .object({ data: z.array(z.object({ b64_json: z.string() })).length(1) })
        .safeParse(await response.json())
      if (!result.success) invalid('服务没有返回图片。', 502)
      return decode(result.data.data[0].b64_json)
    },
  }
}

export async function generateImage(ctx: Space, input: Generate, reference?: Reference) {
  input = generation.parse(input)
  checkProject(ctx, input.projectId)
  const source = input.parentId ? asset(ctx, input.parentId) : (reference ?? null)
  if (source && 'projectId' in source && source.projectId !== input.projectId)
    invalid('图片编辑需保留原项目。')
  const apiKey = secret(ctx, 'images')
  if (!apiKey) invalid('请先设置独立的生图 API 密钥。', 403)
  // Reserve an entire paid request before sending anything. An unknown result is not safe to retry.
  tx(ctx, () => {
    const config = settings(ctx),
      month = monthNow(ctx)
    if (!config.images) invalid('此空间未启用付费生图。', 403)
    if (one(ctx, 'SELECT 1 FROM imageRequests WHERE requestId=?', input.requestId))
      invalid('本次请求已提交，请先查看相簿。', 409)
    if (usage(ctx, month) >= config.imageBudget) invalid('已达到本月生图请求上限。', 429)
    write(
      ctx,
      'INSERT INTO imageRequests(requestId,month,createdAt) VALUES(?,?,?)',
      input.requestId,
      month,
      Date.now(),
    )
  })
  const bytes = await openai(ctx, apiKey).generate(input, source)
  const row = await storeAsset(
    ctx,
    {
      name: source ? '编辑-' + source.name : '生成-' + Date.now(),
      parentId: input.parentId,
      projectId: input.projectId,
      prompt: input.prompt,
      model,
    },
    bytes,
  )
  write(ctx, 'UPDATE imageRequests SET assetId=? WHERE requestId=?', row.id, input.requestId)
  return row
}

export async function deleteAsset(ctx: Space, id: string) {
  const row = asset(ctx, id)
  write(ctx, 'DELETE FROM assets WHERE id=?', row.id)
  await Promise.all([unlink(pathFor(ctx, row.id)), unlink(pathFor(ctx, row.id, true))])
}

export function registerImages(app: FastifyInstance, resolve: (request: FastifyRequest) => Space) {
  const get = (request: FastifyRequest) => {
    const ctx = resolve(request)
    initializeImages(ctx)
    return ctx
  }
  const base = '/api/:space/assets'
  app.get(base, (req) => {
    const ctx = get(req)
    return {
      assets: all<Asset>(ctx, 'SELECT * FROM assets ORDER BY createdAt DESC'),
      used: usage(ctx, monthNow(ctx)),
      key: !!secret(ctx, 'images'),
      model,
    }
  })
  app.post(base, { bodyLimit: 23 * 1024 * 1024 }, async (req) => {
    const ctx = get(req),
      input = upload.safeParse(req.body)
    if (!input.success) invalid('上传数据无效。')
    const { name, projectId, data } = input.data
    return storeAsset(ctx, { name, projectId, parentId: null, prompt: '', model: '' }, decode(data))
  })
  app.post(base + '/generate', async (req) => {
    const ctx = get(req),
      input = generation.safeParse(req.body)
    if (!input.success) invalid('请先确认本次付费请求及提示词。')
    return generateImage(ctx, input.data)
  })
  app.get(base + '/:id/file', (req, reply) => {
    const ctx = get(req),
      row = asset(ctx, (req.params as { id: string }).id)
    const { thumb, download } = req.query as Record<string, string>
    reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
    if (download === '1')
      reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(row.name))
    return reply
      .type(thumb === '1' ? 'image/webp' : row.mime)
      .send(createReadStream(pathFor(ctx, row.id, thumb === '1')))
  })
  app.post(base + '/:id/delete', async (req) => {
    const ctx = get(req)
    if (!z.object({ confirmed: z.literal(true) }).safeParse(req.body).success) invalid('请确认删除图片。')
    await deleteAsset(ctx, (req.params as { id: string }).id)
    return { ok: true }
  })
}
