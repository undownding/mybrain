import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, Download, FileText, NotebookPen, Paperclip, X } from 'lucide-react'
import { maxAttachmentBytes, maxAttachments } from '../server/chat-limits'
import type { ChatAttachment, FollowupRef } from '../server/contracts'
import { url } from './ui'
import './attachments.css'

function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return Math.ceil(bytes / 1024) + ' KB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MB'
}

function fileName(file: File) {
  return file.name || (file.type.startsWith('image/') ? '粘贴的图片' : '附件')
}

// Keep only File handles in the composer. Encoding and upload start on send.
export async function encodeAttachments(files: File[]) {
  if (!files.length) return undefined
  return Promise.all(
    files.map(async (file) => {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(Error('无法读取附件，请重新选择。'))
        reader.onload = () => resolve((reader.result as string).split(',')[1])
        reader.readAsDataURL(file.slice(0, file.size, 'application/octet-stream'))
      })
      return { name: fileName(file), mime: file.type || 'application/octet-stream', data }
    }),
  )
}

function transferredFiles(transfer: DataTransfer) {
  if (transfer.files.length) return Array.from(transfer.files)
  return Array.from(transfer.items ?? []).flatMap((item) => {
    const file = item.kind === 'file' && item.getAsFile()
    return file ? [file] : []
  })
}

// An operation ID lives only as long as the draft. Retrying a lost response
// must replay the same operation, but a new identical message is a new action.
export function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(
    bytes,
    (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0'),
  ).join('')
}

type DraftRequest = Partial<FollowupRef> & {
  requestId: string
  mode: 'chat' | 'memo'
  shareAttachments: boolean
  text: string
  files: File[]
}

export function useChatAttachments(
  busy: boolean,
  connected: boolean,
  draft: string,
  {
    memo: initialMemo = false,
    initialFiles = [],
    locked = false,
    issueFiles,
  }: { memo?: boolean; initialFiles?: File[]; locked?: boolean; issueFiles?: ChatAttachment[] } = {},
) {
  const [files, setFiles] = useState(initialFiles)
  const [isNote, setNote] = useState(initialMemo)
  // Consent is per selection. A newly pasted or dropped file must never
  // inherit permission from another file or the previous message.
  const [share, setShare] = useState(false)
  const text = draft.trim()
  const savingNote = isNote || text === '/memo' || text.startsWith('/memo ')
  const canShare =
    !issueFiles && connected && !savingNote && !['/reset', '/dream'].includes(text.toLowerCase())
  const shareAttachments = canShare && share && !!files.length
  useEffect(() => {
    if (!canShare) setShare(false)
  }, [canShare])
  const retry = useRef<DraftRequest | null>(null)
  const edited = useRef(false)
  function markEdited() {
    edited.current = true
  }
  const [error, report] = useState('')
  const [dragging, drag] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const limit =
    (issueFiles ? '每个事项' : '每条消息') +
    '最多 ' +
    maxAttachments +
    ' 个附件，合计不超过 ' +
    maxAttachmentBytes / 1024 ** 2 +
    ' MB。'

  function add(next: File[]) {
    if (!next.length) return
    if (locked) return report('核对备忘时仅可编辑正文，附件沿用原消息。')
    if (busy) return report(issueFiles ? '请等待事项保存完成。' : '请等当前消息发送完成后再添加附件。')
    if (next.some((file) => !file.size)) return report('无法添加空文件，请重新选择。')
    const merged = files.concat(next)
    const total = [...(issueFiles ?? []), ...merged]
    if (total.length > maxAttachments || total.reduce((sum, f) => sum + f.size, 0) > maxAttachmentBytes)
      return report(limit)
    markEdited()
    report('')
    setShare(false)
    setFiles(merged)
    input.current?.focus({ preventScroll: true })
  }
  const events = {
    onPaste(e: ClipboardEvent) {
      const next = transferredFiles(e.clipboardData)
      if (!next.length) return
      e.preventDefault()
      add(next)
    },
    onDragOver(e: DragEvent) {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = busy || locked ? 'none' : 'copy'
      drag(!busy && !locked)
    },
    onDragLeave(e: DragEvent) {
      if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) drag(false)
    },
    onDrop(e: DragEvent) {
      drag(false)
      const next = transferredFiles(e.dataTransfer)
      if (!next.length && !e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      if (!next.length) return report('请拖入可读取的文件。')
      add(next)
    },
  }
  function memo(value: boolean) {
    markEdited()
    setNote(value)
    if (value) setShare(false)
    input.current?.focus({ preventScroll: true })
  }
  return {
    files,
    input,
    events,
    dragging,
    isNote,
    memo,
    textarea(type: (value: string) => void, submit: () => void) {
      return {
        ref: input,
        value: draft,
        onCompositionStart: markEdited,
        onChange(e: ChangeEvent<HTMLTextAreaElement>) {
          markEdited()
          type(e.target.value)
        },
        onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
          e.preventDefault()
          if (!e.repeat) submit()
        },
      }
    },
    take(text: string, reset = false, reply?: FollowupRef): DraftRequest {
      // A context reset never carries a draft or its attachments.
      if (reset) {
        retry.current = null
        return { text, files: [], requestId: requestId(), mode: 'chat', shareAttachments: false }
      }
      const previous = retry.current
      const mode = savingNote ? 'memo' : 'chat'
      const same =
        previous?.text === text &&
        previous.mode === mode &&
        previous.followupId === reply?.followupId &&
        previous.version === reply?.version &&
        previous.followupAction === reply?.followupAction &&
        previous.shareAttachments === shareAttachments &&
        previous.files.length === files.length &&
        previous.files.every((f, i) => f === files[i])
      const request: DraftRequest = same
        ? previous
        : { text, files, requestId: requestId(), mode, shareAttachments, ...reply }
      retry.current = request
      report('')
      // A new draft must never inherit a previous write or share.
      edited.current = false
      setFiles([])
      if (!locked) setNote(false)
      setShare(false)
      return request
    },
    sent() {
      retry.current = null
    },
    restore(type: (value: string) => void) {
      // Restore the submitted snapshot only if the new draft was untouched.
      // Even typing and deleting everything is a deliberate edit.
      if (edited.current) return false
      type(draft)
      setFiles(files)
      setNote(isNote)
      setShare(shareAttachments)
      return true
    },
    memoButton: (
      <button
        type="button"
        className={'textBtn memoButton' + (isNote ? ' selected' : '')}
        title="直接保存备忘，附件仅存本机"
        aria-pressed={isNote}
        aria-label="存为备忘"
        disabled={busy || locked}
        onClick={() => memo(!isNote)}
      >
        <NotebookPen />
        存为备忘 {isNote && <Check />}
      </button>
    ),
    picker: !locked && (
      <>
        <input
          ref={picker}
          hidden
          type="file"
          multiple
          disabled={busy}
          onChange={(e) => {
            add(Array.from(e.currentTarget.files ?? []))
            e.currentTarget.value = ''
          }}
        />
        <button
          type="button"
          className={issueFiles ? 'btn attachButton' : 'icon attachButton'}
          aria-label="添加附件"
          title={'添加图片或文件，也可粘贴或拖入。' + limit}
          disabled={busy}
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={issueFiles ? 15 : undefined} />
          {issueFiles && '添加附件'}
        </button>
      </>
    ),
    preview: (
      <>
        {error && (
          <div className="attachmentError" role="alert">
            {error}
            <button type="button" aria-label="关闭附件提示" onClick={() => report('')}>
              <X size={14} />
            </button>
          </div>
        )}
        <LocalAttachments
          files={files}
          readOnly={locked}
          label={issueFiles ? '待添加附件' : undefined}
          remove={(index) => {
            markEdited()
            setFiles(files.filter((_, i) => i !== index))
            report('')
          }}
        />
        {!!files.length && !issueFiles && (
          <div className="attachmentHint">
            {canShare ? (
              <label>
                <input
                  type="checkbox"
                  aria-label="允许 ChatGPT 读取附件"
                  checked={shareAttachments}
                  onChange={(e) => {
                    markEdited()
                    setShare(e.currentTarget.checked)
                  }}
                  disabled={busy}
                />
                {shareAttachments ? '将可读附件内容发给 ChatGPT' : '附件仅保存在本机，勾选后可发给 ChatGPT'}
              </label>
            ) : (
              '附件仅保存在本机'
            )}
          </div>
        )}
        {savingNote && !busy && (
          <div className="attachmentHint" role="status">
            本条备忘会写入项目记忆和收件箱，下一条恢复对话。
          </div>
        )}
      </>
    ),
  }
}

function Picture({
  name,
  src,
  thumb,
  download,
  onError,
}: {
  name: string
  src: string
  thumb: string
  download?: string
  onError?: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, show] = useState(false)
  useEffect(() => {
    if (!open) return
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [open])
  return (
    <>
      <button
        type="button"
        aria-label={'查看 ' + name}
        title={name}
        className="attachmentPicture"
        onClick={() => show(true)}
      >
        <img src={thumb} alt={name} loading={download ? 'lazy' : 'eager'} onError={onError} />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialog}
            aria-label={name}
            className="attachmentDialog"
            onClose={() => show(false)}
            onCancel={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              if (e.target === e.currentTarget) show(false)
            }}
          >
            <div className="attachmentDialogBar">
              <b>{name}</b>
              {download && <DownloadLink name={name} href={download} />}
              <button type="button" className="icon" aria-label="关闭预览" onClick={() => show(false)}>
                <X />
              </button>
            </div>
            <img src={src} alt={name} />
          </dialog>,
          document.body,
        )}
    </>
  )
}

function FileLabel({ name, details }: { name: string; details: string }) {
  return (
    <>
      <span className="attachmentIcon">
        <FileText size={18} />
      </span>
      <span className="attachmentInfo">
        <b>{name}</b>
        <small>{details}</small>
      </span>
    </>
  )
}

function LocalFile({ file }: { file: File }) {
  const [src, setSrc] = useState('')
  useLayoutEffect(() => {
    setSrc('')
    if (!/^image\/(png|jpeg|webp|gif|avif)$/i.test(file.type)) return
    const object = URL.createObjectURL(file)
    setSrc(object)
    return () => URL.revokeObjectURL(object)
  }, [file])
  const name = fileName(file)
  return src ? (
    <Picture name={name} src={src} thumb={src} onError={() => setSrc('')} />
  ) : (
    <FileLabel name={name} details={size(file.size)} />
  )
}

export function LocalAttachments({
  files,
  remove,
  readOnly,
  label,
}: {
  files: File[]
  remove?: (index: number) => void
  readOnly?: boolean
  label?: string
}) {
  if (!files.length) return null
  // Removing a sibling must not recreate another file's preview URL.
  const keys = new Map<string, number>()
  function key(file: File) {
    const id = [file.name, file.size, file.lastModified].join('-')
    const count = keys.get(id) ?? 0
    keys.set(id, count + 1)
    return id + '-' + count
  }
  return (
    <div
      className={remove ? 'attachmentStrip' : 'messageAttachments'}
      role="group"
      aria-label={label || (remove ? '待发送附件' : '发送中的附件')}
    >
      {files.map((file, i) => (
        <div className="localFile" key={key(file)} title={fileName(file)}>
          <LocalFile file={file} />
          {remove && !readOnly && (
            <button
              type="button"
              className="removeFile"
              aria-label={'移除 ' + fileName(file)}
              onClick={() => remove(i)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

function DownloadLink({ name, href }: { name: string; href: string }) {
  return (
    <a
      className="icon attachmentDownload"
      aria-label={'下载 ' + name}
      title="下载原图"
      href={href}
      download={name}
    >
      <Download />
    </a>
  )
}

export function MessageAttachments({
  files,
  remove,
}: {
  files?: ChatAttachment[]
  remove?: (id: string) => void
}) {
  if (!files?.length) return null
  return (
    <div className="messageAttachments" role="group" aria-label={remove ? '事项附件' : '消息附件'}>
      {files.map((file) => {
        const href = url('/attachments/' + file.id)
        const details =
          size(file.size) + (file.kind === 'file' ? ' · 仅下载' : file.truncated ? ' · 内容已截取' : '')
        const item =
          file.kind === 'image' ? (
            <div className="sentPicture" key={file.id}>
              <Picture name={file.name} src={href + '?view=1'} thumb={href + '?thumb=1'} download={href} />
              <DownloadLink name={file.name} href={href} />
              {file.truncated && <small className="attachmentFrame">首帧</small>}
            </div>
          ) : (
            <a
              key={file.id}
              className="savedFile"
              aria-label={'下载 ' + file.name}
              title={file.name}
              href={href}
              download={file.name}
            >
              <FileLabel name={file.name} details={details} />
              <Download size={15} />
            </a>
          )
        return remove ? (
          <div className="issueFile" key={file.id}>
            {item}
            <button
              type="button"
              className="removeFile"
              aria-label={'移除 ' + file.name}
              onClick={() => remove(file.id)}
            >
              <X size={14} />
            </button>
          </div>
        ) : (
          item
        )
      })}
    </div>
  )
}
