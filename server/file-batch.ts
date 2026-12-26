import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { basename, join } from 'node:path'

export type FileEdit = {
  path: string
  dir: string
  parent: Pick<Stats, 'dev' | 'ino'>
  original?: Pick<Stats, 'dev' | 'ino' | 'ctimeMs' | 'mtimeMs' | 'mode' | 'size'>
  before?: string
  content: string
}

// Each edit replaces a single span. Keep complete affected lines, including
// the distinction between a final newline and an unterminated last line.
export function editDiff({ path, before, content }: FileEdit) {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const old = lines(before ?? '')
  const next = lines(content)
  let start = 0
  while (start < old.length && old[start] === next[start]) start++
  while (old.length > start && next.length > start && old.at(-1) === next.at(-1)) {
    old.pop()
    next.pop()
  }
  const range = (count: number) => (count ? start + 1 : start) + ',' + count
  const show = (sign: string, line: string) =>
    sign + (line.endsWith('\n') ? line.slice(0, -1) : line + '\n\\ No newline at end of file')
  return [
    '--- ' + (before === undefined ? '/dev/null' : 'a/' + path),
    '+++ b/' + path,
    '@@ -' + range(old.length - start) + ' +' + range(next.length - start) + ' @@',
    ...old.slice(start).map((line) => show('-', line)),
    ...next.slice(start).map((line) => show('+', line)),
  ].join('\n')
}

type Entry = {
  edit: FileEdit
  fd: number
  temp: string
  dest: string
  backup: string
  ownsTemp?: boolean
  hasBackup?: boolean
  staged?: Stats
  published?: Stats
}

function sameFile(a: NonNullable<FileEdit['original']>, b: Stats) {
  return (
    a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.size === b.size
  )
}

function checkParent({ edit, fd }: Entry) {
  const current = fstatSync(fd)
  if (
    realpathSync('/proc/self/fd/' + fd) !== edit.dir ||
    edit.parent.dev !== current.dev ||
    edit.parent.ino !== current.ino
  )
    throw new Error('目录已变化')
}

function checkPublished({ published, staged, dest, backup, hasBackup, edit }: Entry) {
  const current = lstatSync(dest)
  if (
    !published ||
    !sameFile(published, current) ||
    (published !== staged && published.ctimeMs !== current.ctimeMs)
  )
    throw new Error('目标文件已变化')
  if (hasBackup && !sameFile(edit.original!, lstatSync(backup))) throw new Error('备份已变化')
}

class BatchError extends Error {
  statusCode = 409
}

// Pin every parent directory and finish all writes before publishing any
// names. Keep the original inodes until verification so a later failure can
// undo earlier replacements without recreating files or losing permissions.
export async function publishFiles(edits: FileEdit[], verify: () => Promise<void>) {
  const entries: Entry[] = []
  let failed = false
  let incomplete = false
  try {
    for (const edit of edits) {
      const fd = openSync(edit.dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const parent = '/proc/self/fd/' + fd
      const temp = join(parent, '.mybrain-' + randomUUID())
      const entry: Entry = {
        edit,
        fd,
        temp,
        dest: join(parent, basename(edit.path)),
        backup: temp + '.original',
      }
      entries.push(entry)
      checkParent(entry)
      const output = openSync(temp, 'wx', 0o600)
      entry.ownsTemp = true
      try {
        writeFileSync(output, edit.content)
        if (edit.original) fchmodSync(output, edit.original.mode & 0o777)
        entry.staged = fstatSync(output)
      } finally {
        closeSync(output)
      }
    }

    for (const entry of entries) {
      const { edit, dest, temp, backup } = entry
      checkParent(entry)
      if (!sameFile(entry.staged!, lstatSync(temp))) throw new Error('临时文件已变化')
      if (edit.original) {
        const current = lstatSync(dest)
        if (!sameFile(edit.original, current) || edit.original.ctimeMs !== current.ctimeMs)
          throw new Error('文件已变化')
        linkSync(dest, backup)
        entry.hasBackup = true
        if (!sameFile(edit.original, lstatSync(backup))) throw new Error('文件已变化')
        renameSync(temp, dest)
      } else {
        linkSync(temp, dest) // Never clobber a file that appeared after the preview.
      }
      entry.published = entry.staged
      if (!edit.original) unlinkSync(temp)
      entry.ownsTemp = false
      const written = lstatSync(dest)
      if (!sameFile(entry.staged!, written)) throw new Error('目标文件已变化')
      entry.published = written
    }
    await verify()
    // The asynchronous readback may have yielded to another writer.
    for (const entry of entries) {
      checkParent(entry)
      checkPublished(entry)
    }
  } catch {
    failed = true
    for (const entry of entries.reverse()) {
      if (!entry.published) continue
      try {
        // Do not roll back over another writer's work.
        checkPublished(entry)
        if (entry.hasBackup) renameSync(entry.backup, entry.dest)
        else unlinkSync(entry.dest)
      } catch {
        incomplete = true
      }
      entry.hasBackup = false // Consumed by rename or retained for manual recovery.
    }
  } finally {
    for (const { temp, backup, fd, hasBackup, ownsTemp } of entries) {
      try {
        if (ownsTemp) unlinkSync(temp)
        if (hasBackup) unlinkSync(backup)
      } catch {
        incomplete = true
      } finally {
        closeSync(fd)
      }
    }
  }
  if (incomplete)
    throw new BatchError('无法安全回滚或清理全部文件，请逐一核对工作区和各目录的 .mybrain-* 备份。')
  if (failed) throw new BatchError('文件状态变化或写入失败，已撤销本次写入。请重新核对文件和分支。')
}
