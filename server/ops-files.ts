import { lstatSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { invalid } from './ext-policy.ts'
import { editDiff, publishFiles, type FileEdit } from './file-batch.ts'
import { key, unchanged, version } from './ops-guard.ts'
import type { OpContext, OpTool } from './ops-types.ts'
import {
  isIgnored,
  checkText,
  maxBytes,
  readRepoText,
  repoDirectory,
  repoTarget,
  repoWrite,
  safeRepoPath,
  targetFields,
  visibleFiles,
} from './repo-target.ts'

const path = z.string().min(1).max(1024)
const offset = z.number().int().min(0).max(maxBytes).optional()
const fileSchema = z.strictObject({
  path,
  oldText: z.string().min(1).max(10000).optional(),
  content: z.string().max(10000),
})

const writeSchema = z.object({ repoId: key, ...fileSchema.shape })
const batchSchema = z.object({ repoId: key, files: z.array(fileSchema).min(1).max(30) })
type Write = z.infer<typeof writeSchema> | z.infer<typeof batchSchema>

function checkPath(name: string) {
  if (!safeRepoPath(name)) invalid('请使用仓库内非隐藏、非敏感的相对路径。')
}

async function edit(root: string, a: z.infer<typeof fileSchema>, visible: Set<string>): Promise<FileEdit> {
  checkPath(a.path)
  const dir = repoDirectory(root, dirname(a.path))
  if (await isIgnored(root, a.path)) invalid('不能写入 Git 忽略的路径。')
  const file = join(dir, basename(a.path))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  let content = a.content
  let before: string | undefined
  if (a.oldText === undefined) {
    if (stat) invalid('文件已存在。请先读取，再用 oldText 精确替换。')
  } else {
    if (!stat || !visible.has(a.path)) invalid('未找到可编辑的文件。')
    before = await readRepoText(root, a.path)
    const start = before.indexOf(a.oldText)
    if (start < 0 || start !== before.lastIndexOf(a.oldText)) invalid('oldText 必须恰好匹配一处原文。')
    if (a.oldText === a.content) invalid('文件内容没有变化。')
    content = before.slice(0, start) + a.content + before.slice(start + a.oldText.length)
  }
  if (Buffer.byteLength(content) > maxBytes) invalid('文件不能超过 512 KiB。')
  checkText(content, a.path)
  const { dev, ino } = lstatSync(dir)
  const original = stat && {
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    ctimeMs: stat.ctimeMs,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  }
  return { path: a.path, dir, parent: { dev, ino }, original, before, content }
}

async function preview(c: OpContext, a: Write) {
  const files = 'files' in a ? a.files : [a]
  if (new Set(files.map((f) => f.path)).size !== files.length) invalid('同一文件请合并为一次修改。')
  const target = await repoTarget(c, { repoId: a.repoId })
  const visible = new Set(files.some((file) => file.oldText) ? await visibleFiles(target.root) : [])
  const edits: FileEdit[] = []
  for (const file of files) edits.push(await edit(target.root, file, visible))
  return { target, edits }
}

async function prepareWrite(c: OpContext, a: Write) {
  const change = await preview(c, a)
  const { target, edits } = change
  return {
    title:
      'files' in a
        ? '修改工作区 · ' + edits.length + ' 个文件'
        : (a.oldText ? '修改文件 · ' : '新建文件 · ') + basename(a.path),
    detail: [
      target.root + ' · ' + (target.branch || '分离 HEAD') + ' · ' + target.revision,
      ...edits.map(editDiff),
      '仅修改本地工作区，不会暂存、提交、推送或部署。',
    ].join('\n\n'),
    payload: { a, baseline: version(change), target },
  }
}

export async function verifyWritten(
  c: OpContext,
  { repoId, paths, contentsDigest }: { repoId: string; paths: string[]; contentsDigest: string },
) {
  const target = await repoTarget(c, { repoId })
  const files = []
  for (const path of paths) files.push({ path, content: await readRepoText(target.root, path) })
  unchanged({ target, files }, contentsDigest)
}

const applyWrite = repoWrite(async (c, { a, baseline }: { a: Write; baseline: string }) => {
  const change = await preview(c, a)
  unchanged(change, baseline)
  const { target, edits } = change
  const files = edits.map(({ path, content }) => ({ path, content }))
  const receipt = {
    repoId: a.repoId,
    ...('path' in a && { path: a.path }),
    paths: files.map((file) => file.path),
    branch: target.branch,
    revision: target.revision,
    contentsDigest: version({ target, files }),
    message: '已写入本地工作区，未提交。',
  }
  await publishFiles(edits, () => verifyWritten(c, receipt))
  return receipt
})

export const fileTools: OpTool[] = [
  {
    name: 'list_files',
    description:
      '按目录列出本地仓库可见文件，目录名以 / 结尾。path 省略时列根目录，指定 runId 查任务工作树。用 next 续查。',
    schema: z.object({ ...targetFields, path: path.optional(), offset }),
    async prepare(c, a) {
      const { root, branch, revision } = await repoTarget(c, a)
      const name = a.path?.replace(/\/$/, '') ?? '.'
      const dir = repoDirectory(root, name)
      const prefix = name === '.' ? '' : name + '/'
      const names = new Set(
        (await visibleFiles(root))
          .filter((f) => f.startsWith(prefix))
          .map((f) => f.slice(prefix.length).split('/')[0]),
      )
      const entries = (await readdir(dir, { withFileTypes: true }))
        .filter((f) => names.has(f.name) && (f.isDirectory() || f.isFile()))
        .map((f) => f.name + (f.isDirectory() ? '/' : ''))
        .sort()
      const n = a.offset ?? 0
      return {
        data: {
          ...a,
          branch,
          revision,
          entries: entries.slice(n, n + 60),
          next: n + 60 < entries.length ? n + 60 : null,
        },
      }
    },
  },
  {
    name: 'read_file',
    description:
      '按相对路径读取本地仓库的 UTF-8 文本，最多 512 KiB。用 next 作为下一页的 offset，指定 runId 查任务工作树。',
    schema: z.object({ ...targetFields, path, offset }),
    async prepare(c, a) {
      checkPath(a.path)
      const { root, branch, revision } = await repoTarget(c, a)
      if (!(await visibleFiles(root)).includes(a.path)) invalid('未找到可读取的文件。')
      const text = await readRepoText(root, a.path)
      const n = a.offset ?? 0
      let end = n + 8000
      if (/[\udc00-\udfff]/.test(text.charAt(end))) end--
      return {
        data: { ...a, branch, revision, text: text.slice(n, end), next: end < text.length ? end : null },
      }
    },
  },
  {
    name: 'write_file',
    description:
      '仅改一个文件时使用。提议在绑定仓库已有目录中新建 UTF-8 文件，或将唯一匹配的 oldText 替换成 content。省略 oldText 只允许新建。多文件请用 write_files。',
    schema: writeSchema,
    prepare: prepareWrite,
    apply: applyWrite,
  },
  {
    name: 'write_files',
    description:
      '同一意图的多个文件请一次列入 files，每个路径仅一次。已有文件用唯一匹配的 oldText 替换成 content，省略 oldText 仅允许在已有目录新建。整组展示差异，确认后写入工作区，不会提交。',
    schema: batchSchema,
    prepare: prepareWrite,
    apply: applyWrite,
  },
]
