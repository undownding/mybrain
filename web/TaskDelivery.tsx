import { useId } from 'react'
import { localOnly } from '../server/task-delivery-policy'

export function deliveryOption(slug: string | undefined, selected: boolean, ...requirements: string[]) {
  const blocked = localOnly(requirements.join('\n'))
  const checked = !!slug && !blocked && selected
  const hint = !slug
    ? '此仓库未绑定 GitHub，仅保留本地改动。'
    : blocked
      ? '要求中已指定不发布，本次仅保留本地改动。'
      : checked
        ? '完成后自动提交任务工作树的全部改动，推送到 ' +
          slug +
          ' 的独立分支，创建或更新 PR 并关联原事项。无需再次确认，不合并、不部署。'
        : '仅在本地保留任务工作树，不推送、不创建 PR。'
  return { checked, disabled: !slug || blocked, hint }
}

export function TaskDelivery({
  option,
  choose,
  busy,
}: {
  option: ReturnType<typeof deliveryOption>
  choose: (selected: boolean) => void
  busy?: boolean
}) {
  const hint = useId()
  return (
    <div className="taskDelivery">
      <label className="checkbox">
        <input
          type="checkbox"
          name="delivery"
          value="pr"
          checked={option.checked}
          disabled={busy || option.disabled}
          aria-describedby={hint}
          onChange={(e) => choose(e.target.checked)}
        />
        交付 PR
      </label>
      <p id={hint} aria-live="polite">
        {option.hint}
      </p>
    </div>
  )
}
