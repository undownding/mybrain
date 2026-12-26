export function GitFields({ resume = false }: { resume?: boolean }) {
  return (
    <details>
      <summary>{resume ? '调整任务基线或对照' : '指定 Git 基线和对照（可选）'}</summary>
      <div className="form">
        <label>
          任务基线
          <input
            className="field"
            name="baseRef"
            maxLength={200}
            placeholder={resume ? '留空保留任务基线' : '留空使用首次执行时的 HEAD'}
          />
        </label>
        <label>
          只读对照
          <input
            className="field"
            name="compareRef"
            maxLength={200}
            placeholder={resume ? '留空保留已有对照' : '例如 origin/feature'}
          />
        </label>
        <small>
          可填本地分支、完整提交号、pr/编号或 origin/分支名。后两种通过 gh 核验
          GitHub，确认后按需获取提交，不切换主仓库分支。
          {resume && '更换基线需要干净的任务工作树。'}
        </small>
      </div>
    </details>
  )
}
export function gitSelection(values: FormData) {
  return {
    baseRef: String(values.get('baseRef') || '').trim() || undefined,
    compareRef: String(values.get('compareRef') || '').trim() || undefined,
  }
}
