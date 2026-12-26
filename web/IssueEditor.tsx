import { useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Check, ListChecks, Pencil, Plus, X } from 'lucide-react'
import type { Issue, IssueTodo, Status } from '../server/contracts'
import { encodeAttachments, MessageAttachments, requestId, useChatAttachments } from './ChatAttachments'
import { statuses, useUI } from './common'
import { api } from './ui'
import { activeRun, IssueHistory } from './IssueReview'

const localDate = (time?: number | null) =>
  time ? new Date(time - new Date(time).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''

export function IssueEditor({
  issue: initial,
  project,
  projectId,
  children,
}: {
  issue?: Issue
  project: ReactNode
  projectId: string
  children: ReactNode
}) {
  const { data, open, notify, refresh, express } = useUI()
  // Keep the revision the user actually started editing, even if another
  // part of the page refreshes the workbench while the dialog is open.
  const [issue] = useState(initial)
  const active = issue && activeRun(data.runs, issue)
  const [busy, setBusy] = useState(false)
  const [todos, setTodos] = useState<IssueTodo[]>(issue?.todos ?? [])
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const [removed, remove] = useState<string[]>([])
  const kept = (issue?.attachments ?? []).filter((file) => !removed.includes(file.id))
  const files = useChatAttachments(busy, false, '', { issueFiles: kept })
  const left = todos.filter((t) => !t.done).length

  function append() {
    return [...todos, { id: requestId(), title: draft.trim(), done: false }]
  }
  function add() {
    if (!draft.trim() || todos.length >= 100) return
    setTodos(append())
    setDraft('')
    input.current?.focus()
  }
  function change(id: string, patch: Partial<IssueTodo>) {
    setTodos((old) => old.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    const field = (key: string) => String(values.get(key) || '').trim()
    if (!field('title')) return notify('请填写事项标题')
    if (todos.some((t) => !t.title.trim())) {
      setEditing(true)
      return notify('请补全待办标题，或移除空白的待办')
    }
    setBusy(true)
    try {
      await api(issue ? '/issues/update' : '/issues', {
        projectId,
        title: field('title'),
        body: field('body'),
        prUrl: field('prUrl') || null,
        status: field('status'),
        dueAt: field('dueAt') ? new Date(field('dueAt')).getTime() : null,
        todos: draft.trim() ? append() : todos,
        attachments: await encodeAttachments(files.files),
        ...(issue && {
          id: issue.id,
          expectedUpdatedAt: issue.updatedAt,
          removeAttachmentIds: removed,
        }),
      })
      open(null)
      if (field('status') === 'done' && issue?.status !== 'done') express('celebrate')
      notify('已保存')
      await refresh()
    } catch (e) {
      notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className={'form issueEditor' + (files.dragging ? ' fileOver' : '')}
      inert={busy}
      onSubmit={submit}
      {...files.events}
    >
      <div className="issueTextFields">
        <label>
          事项标题
          <textarea
            name="title"
            className="field issueTitle"
            placeholder="需要跟进什么？"
            rows={1}
            defaultValue={issue?.title}
            maxLength={2000}
            required
          />
        </label>
        <label>
          正文
          <textarea
            name="body"
            className="field issueBody"
            placeholder="补充说明、链接或验收标准…"
            rows={3}
            defaultValue={issue?.body}
            maxLength={10000}
          />
        </label>
        <div className="todoEditor">
          <div className="split">
            <h3>
              <ListChecks size={17} /> 待办清单
              {!!todos.length && (
                <small>
                  {left} 项待办 · 已完成 {todos.length - left}/{todos.length}
                </small>
              )}
            </h3>
            {!!todos.length && (
              <button
                type="button"
                className="textBtn"
                aria-label={editing ? '结束编辑待办' : '编辑待办'}
                onClick={() => setEditing(!editing)}
              >
                {editing ? (
                  <>
                    <Check size={14} />
                    完成
                  </>
                ) : (
                  <>
                    <Pencil size={14} />
                    编辑
                  </>
                )}
              </button>
            )}
          </div>
          {todos.map((todo, index) => (
            <div className={'todoLine' + (editing ? ' editing' : '')} key={todo.id}>
              <label className="todoCheck">
                <input
                  type="checkbox"
                  aria-label={todo.title}
                  checked={todo.done}
                  onChange={(e) => change(todo.id, { done: e.currentTarget.checked })}
                />
                {!editing && <span>{todo.title}</span>}
              </label>
              {editing && (
                <>
                  <input
                    className="field"
                    aria-label={'待办标题 ' + (index + 1)}
                    value={todo.title}
                    maxLength={200}
                    required
                    onChange={(e) => change(todo.id, { title: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        setEditing(false)
                      }
                    }}
                  />
                  <button
                    type="button"
                    aria-label={'删除待办 ' + todo.title}
                    className="icon"
                    onClick={() => {
                      setTodos(todos.filter((t) => t.id !== todo.id))
                      if (todos.length === 1) setEditing(false)
                    }}
                  >
                    <X />
                  </button>
                </>
              )}
            </div>
          ))}
          {todos.length < 100 && (
            <div className="newTodo">
              <Plus size={16} />
              <input
                aria-label="新待办"
                placeholder="添加一条待办…"
                ref={input}
                value={draft}
                maxLength={200}
                enterKeyHint="next"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    add()
                  }
                }}
              />
              <button
                type="button"
                className="textBtn"
                aria-label="添加待办"
                disabled={!draft.trim()}
                onClick={add}
              >
                添加
              </button>
            </div>
          )}
        </div>
        <div className="issueFiles">
          <div className="split">
            {files.picker}
            <small>{files.dragging ? '松开添加附件' : '可粘贴或拖入 · 仅保存在本机'}</small>
          </div>
          <MessageAttachments files={kept} remove={(id) => remove([...removed, id])} />
          {files.preview}
        </div>
      </div>
      <div className="issueSide">
        {issue && <IssueHistory issue={issue} />}
        <div className="fields issueFields">
          {project}
          <label>
            状态
            <select name="status" className="field" defaultValue={issue?.status || 'inbox'}>
              {(Object.keys(statuses) as Status[]).map((s) => (
                <option key={s} value={s} disabled={s === 'done' && !!active}>
                  {statuses[s]}
                </option>
              ))}
            </select>
          </label>
          <label>
            截止时间
            <input
              name="dueAt"
              type="datetime-local"
              className="field"
              defaultValue={localDate(issue?.dueAt)}
            />
          </label>
        </div>
        <label>
          关联 PR
          <input
            name="prUrl"
            type="url"
            className="field"
            placeholder="https://github.com/owner/repo/pull/123"
            defaultValue={issue?.prUrl || ''}
          />
        </label>
        {children}
      </div>
      <div className="formActions">
        <button type="button" className="btn" onClick={() => open(null)} disabled={busy}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? '保存中…' : issue ? '保存' : '添加'}
        </button>
      </div>
    </form>
  )
}
