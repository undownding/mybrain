import { useEffect, useId, useRef, useState } from 'react'
import { FolderGit2, GitBranch, LoaderCircle, RotateCw, ScanSearch, X } from 'lucide-react'
import type { DiscoveryCandidate, DiscoveryPreview, DiscoveryResult } from '../server/discovery'
import { ago, date, useUI } from './common'
import { api } from './ui'
type Row = DiscoveryCandidate & { selected: boolean }
const recommended = (row: DiscoveryCandidate) =>
  row.status === 'new' || (row.status === 'bind' && !row.manualOnly)

function Repository({ row }: { row: Row }) {
  return (
    <div className="discoveryRepo">
      <span>
        <FolderGit2 size={14} />
        {row.path}
      </span>
      {row.slug && (
        <span>
          <GitBranch size={14} />
          {row.slug}
        </span>
      )}
    </div>
  )
}

export default function DiscoveryDialog({ close }: { close: () => void }) {
  const { data, refresh, notify } = useUI()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const groupsId = useId()
  const [attempt, setAttempt] = useState(0)
  const [preview, setPreview] = useState<DiscoveryPreview>()
  const [rows, setRows] = useState<Row[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  useEffect(() => {
    let current = true
    setError('')
    setPreview(undefined)
    setRows([])
    api<DiscoveryPreview>('/discovery/preview', {})
      .then((result) => {
        if (!current) return
        setPreview(result)
        setRows(result.candidates.map((row) => ({ ...row, selected: recommended(row) })))
      })
      .catch((e: Error) => {
        if (current) setError(e.message)
      })
    return () => {
      current = false
    }
  }, [attempt])

  const choices = rows.filter((r) => recommended(r) || r.manualOnly || r.status === 'ignored')
  const linked = rows.filter((r) => r.status === 'linked')
  const conflicts = rows.filter((r) => r.status === 'conflict')
  const selected = choices.filter((r) => r.selected)
  const canSelectMore = choices.some((r) => recommended(r) && !r.selected)
  const groups = new Set([
    '工作',
    '个人',
    ...data.projects.map((p) => p.groupName),
    ...choices.map((r) => r.groupName.trim()),
  ])
  const names = new Set(data.projects.map((p) => p.name))
  const invalid = new Map<string, string>()
  for (const row of selected) {
    if (row.projectId) continue
    const name = row.name.trim()
    if (!name || !row.groupName.trim()) invalid.set(row.id, '请填写项目名称和分组')
    else if (names.has(name)) invalid.set(row.id, '项目重名，请换个名称')
    names.add(name)
  }

  function edit(row: Row, patch: Partial<Pick<Row, 'name' | 'groupName' | 'selected'>>) {
    setRows(rows.map((r) => (r.id === row.id ? { ...r, ...patch } : r)))
  }
  async function submit() {
    setSaving(true)
    setError('')
    try {
      const { created, bound, skipped } = await api<DiscoveryResult>('/discovery/import', {
        confirmed: true,
        items: selected.map(({ id, name, groupName }) => ({
          id,
          name: name.trim(),
          groupName: groupName.trim(),
        })),
      })
      close()
      const message = [
        `新增 ${created} 个项目`,
        `绑定 ${bound} 个仓库`,
        skipped ? `跳过 ${skipped} 项` : '',
      ]
        .filter(Boolean)
        .join('，')
      await refresh().then(
        () => notify(message),
        () => notify('已导入，请刷新页面查看结果'),
      )
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="discoveryDialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault()
        if (!saving) close()
      }}
      onClick={(e) => {
        if (!saving && e.target === e.currentTarget) close()
      }}
    >
      <div className="discoveryTop">
        <div className="heading">
          <h2 id={titleId}>
            <ScanSearch />从 Codex 发现项目
          </h2>
          <button className="icon" aria-label="关闭" disabled={saving} onClick={close}>
            <X />
          </button>
        </div>
        {preview && !preview.unavailable && (
          <div className="discoveryStats">
            近 {preview.days} 天 · 扫描 {preview.scanned} 个会话 · 发现 {rows.length} 个仓库
            {!!preview.skipped && <span> · {preview.skipped} 个会话没有可用仓库</span>}
            {preview.truncated && <div>已达到扫描上限，仅展示部分结果。</div>}
            <div>
              {data.settings.codexDiscovery
                ? '已开启每晚自动导入。取消勾选只影响本次导入。'
                : '在设置中开启「Codex 自动发现项目」，可每晚自动导入。'}
            </div>
          </div>
        )}
      </div>
      <div className="discoveryList">
        {!preview && !error && (
          <div className="discoveryEmpty" role="status">
            <LoaderCircle size={19} />
            正在检查近期 Codex 会话…
          </div>
        )}
        {preview && !rows.length && (
          <div className="discoveryEmpty">
            {preview.unavailable
              ? '无法读取本机的 Codex 会话，请检查会话目录和访问权限。'
              : '近期会话中没有找到可绑定的本地 Git 仓库。'}
          </div>
        )}
        <datalist id={groupsId}>
          {[...groups].filter(Boolean).map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        {choices.map((row) => (
          <div key={row.id} className="discoveryRow">
            <label className="discoveryChoice">
              <input
                type="checkbox"
                checked={row.selected}
                disabled={saving}
                aria-label={'选择 ' + row.name}
                onChange={(e) => edit(row, { selected: e.target.checked })}
              />
              <strong>
                {row.status === 'ignored'
                  ? '曾手动解绑'
                  : row.manualOnly
                    ? '同名项目，待核对'
                    : row.projectId
                      ? '补充绑定'
                      : '新建项目'}
              </strong>
              <span title={date(row.lastActive, true)}>
                {row.sessions} 个会话 · {ago(row.lastActive)}
              </span>
            </label>
            {row.projectId ? (
              <b>
                {row.name} · {row.groupName || '未分组'}
              </b>
            ) : (
              <div className="discoveryFields">
                <label>
                  项目名称
                  <input
                    className="field"
                    maxLength={100}
                    value={row.name}
                    disabled={!row.selected || saving}
                    onChange={(e) => edit(row, { name: e.target.value })}
                  />
                </label>
                <label>
                  项目分组
                  <input
                    className="field"
                    list={groupsId}
                    maxLength={100}
                    placeholder="输入或选择分组"
                    value={row.groupName}
                    disabled={!row.selected || saving}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => edit(row, { groupName: e.target.value })}
                  />
                </label>
              </div>
            )}
            {invalid.has(row.id) && <small className="danger">{invalid.get(row.id)}</small>}
            <Repository row={row} />
            <small>{row.reason}</small>
          </div>
        ))}
        {!!conflicts.length && (
          <details open>
            <summary>绑定冲突 · {conflicts.length} 个仓库已跳过</summary>
            {conflicts.map((row) => (
              <div key={row.id} className="discoveryRow">
                <b>{row.name}</b>
                <Repository row={row} />
                <small>{row.reason}</small>
              </div>
            ))}
          </details>
        )}
        {!!linked.length && (
          <details>
            <summary>已绑定 {linked.length} 个仓库，无需重复导入</summary>
            {linked.map((row) => (
              <div key={row.id} className="discoveryRow">
                <b>
                  {row.name} · {row.groupName || '未分组'}
                </b>
                <Repository row={row} />
                <small>{row.reason}</small>
              </div>
            ))}
          </details>
        )}
      </div>
      {(preview || error) && (
        <div className="discoveryBottom">
          {error && (
            <p className="danger" role="alert">
              {error}
            </p>
          )}
          {!!invalid.size && (
            <p className="danger" role="alert">
              请检查 {invalid.size} 个项目的名称或分组。
            </p>
          )}
          {!!choices.length && (
            <p>
              发现项目只使用会话元数据。绑定后可只读核查 GitHub PR，开启「整理 Codex
              会话」后会提取进度。派活需另行确认。
            </p>
          )}
          <div className="split">
            {error || !choices.length ? (
              <button className="textBtn" onClick={() => setAttempt(attempt + 1)}>
                <RotateCw />
                重新扫描
              </button>
            ) : canSelectMore || selected.length ? (
              <button
                className="textBtn"
                disabled={saving}
                onClick={() =>
                  setRows(
                    rows.map((row) => ({
                      ...row,
                      selected: canSelectMore && (row.selected || recommended(row)),
                    })),
                  )
                }
              >
                {canSelectMore ? '全选推荐项' : '取消全选'}
              </button>
            ) : (
              <small>勾选后可绑定</small>
            )}
            {choices.length ? (
              <button
                className="btn primary"
                disabled={saving || !selected.length || !!invalid.size}
                onClick={submit}
              >
                {saving ? '正在导入…' : `导入所选（${selected.length}）`}
              </button>
            ) : (
              <button className="btn" onClick={close}>
                完成
              </button>
            )}
          </div>
        </div>
      )}
    </dialog>
  )
}
