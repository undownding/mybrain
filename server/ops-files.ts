import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { invalid } from './ext-policy.ts'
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
const writeSchema = z.object({
  repoId: key,
  path,
  oldText: z.string().min(1).max(10000).optional(),
  content: z.string().max(10000),
})

function checkPath(name: string) {
  if (!safeRepoPath(name)) invalid('请使用仓库内非隐藏、非敏感的相对路径。')
}

async function edit(c: OpContext, a: z.infer<typeof writeSchema>) {
  checkPath(a.path)
  const target = await repoTarget(c, a)
  const dir = repoDirectory(target.root, dirname(a.path))
  if (await isIgnored(target.root, a.path)) invalid('不能写入 Git 忽略的路径。')
  const file = join(dir, basename(a.path))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  let content = a.content
  let before: string | undefined
  if (a.oldText === undefined) {
    if (stat) invalid('文件已存在。请先读取，再用 oldText 精确替换。')
  } else {
    if (!stat || !(await visibleFiles(target.root)).includes(a.path)) invalid('未找到可编辑的文件。')
    before = await readRepoText(target.root, a.path)
    const start = before.indexOf(a.oldText)
    if (start < 0 || start !== before.lastIndexOf(a.oldText)) invalid('oldText 必须恰好匹配一处原文。')
    if (a.oldText === a.content) invalid('文件内容没有变化。')
    content = before.slice(0, start) + a.content + before.slice(start + a.oldText.length)
  }
  if (Buffer.byteLength(content) > maxBytes) invalid('文件不能超过 512 KiB。')
  checkText(content)
  const parent = lstatSync(dir)
  const identity = stat && [stat.dev, stat.ino, stat.ctimeMs, stat.mode]
  const snapshot = { target, parent: [parent.dev, parent.ino], identity, before }
  return { target, dir, stat, content, snapshot }
}

// Keep the destination directory pinned through publication. New files must
// never overwrite a file that appeared while the card was pending.
function publish(name: string, { dir, content, stat }: Awaited<ReturnType<typeof edit>>) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const parent = '/proc/self/fd/' + fd
    if (realpathSync(parent) !== dir) invalid('目录已变化，请重新确认。')
    const temp = join(parent, '.' + randomUUID())
    const dest = join(parent, basename(name))
    const output = openSync(temp, 'wx', 0o600)
    try {
      writeFileSync(output, content)
      if (stat) fchmodSync(output, stat.mode & 0o777)
      if (!stat) linkSync(temp, dest)
      else {
        const current = lstatSync(dest)
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs)
          invalid('文件已变化，请重新确认。')
        renameSync(temp, dest)
      }
    } finally {
      closeSync(output)
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
    }
  } finally {
    closeSync(fd)
  }
}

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
      '提议在绑定仓库已有目录中新建 UTF-8 文件，或将唯一匹配的 oldText 替换成 content。省略 oldText 只允许新建。确认后写入，不提交。',
    schema: writeSchema,
    async prepare(c, a) {
      const { target, snapshot } = await edit(c, a)
      return {
        title: (a.oldText ? '修改文件 · ' : '新建文件 · ') + basename(a.path),
        detail: [
          target.root + ' · ' + (target.branch || '分离 HEAD') + ' · ' + target.revision,
          '文件 ' + a.path,
          ...(a.oldText ? ['替换以下原文\n' + a.oldText] : []),
          '写入内容\n' + a.content,
          '仅修改本地工作区，不会暂存、提交或部署。',
        ].join('\n\n'),
        payload: { a, baseline: version(snapshot) },
      }
    },
    apply: repoWrite(async (c, { a, baseline }) => {
      const next = await edit(c, a)
      unchanged(next.snapshot, baseline)
      publish(a.path, next)
      return { repoId: a.repoId, path: a.path, message: '已写入本地工作区，未提交。' }
    }),
  },
]
