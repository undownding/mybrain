// Only application-authored lifecycle events belong here. Model reasoning,
// request text, raw tool arguments and upstream events never enter this log.
export type Activity = {
  id: number
  kind: 'thinking' | 'tool'
  label: string
  tool?: string
  detail?: string
  status: 'running' | 'done' | 'error'
  startedAt: number
  endedAt?: number
}
export type ActivityListener = (activities: Activity[]) => void
export type FinishActivity = (status?: 'done' | 'error', detail?: string) => void
// Never promote arbitrary model, Git or extension errors into the activity log.
export const checkedActivityError = Symbol('checkedActivityError')
// Each of 25 sequential calls can have its own thinking step, plus local
// preparation, declined calls and a final summary.
const maxSteps = 64

export class ActivityLog {
  items: Activity[] = []
  private notify?: ActivityListener
  constructor(notify?: ActivityListener) {
    this.notify = notify
  }

  private publish(items: Activity[]) {
    this.items = items
    this.notify?.(items)
  }

  start(info: Pick<Activity, 'kind' | 'label' | 'tool' | 'detail'>): FinishActivity {
    // Bound both the streamed snapshots and their persisted size per reply.
    if (!this.notify || this.items.length >= maxSteps) return () => {}
    const index = this.items.length
    const item: Activity = { ...info, id: index + 1, status: 'running', startedAt: Date.now() }
    this.publish([...this.items, item])
    return (status = 'done', detail) => {
      if (this.items[index]?.status !== 'running') return
      const endedAt = Math.max(item.startedAt, Date.now())
      this.publish(this.items.with(index, { ...item, status, detail, endedAt }))
    }
  }

  // Keep the local briefing before the model's own activity snapshots.
  follow(): ActivityListener {
    const prefix = this.items
    return (steps) => {
      const next = steps.slice(0, maxSteps - prefix.length)
      this.publish([...prefix, ...next.map((step) => ({ ...step, id: prefix.length + step.id }))])
    }
  }

  interrupt() {
    if (!this.items.some((step) => step.status === 'running')) return
    this.publish(
      this.items.map((step) =>
        step.status === 'running'
          ? { ...step, status: 'error', endedAt: Math.max(step.startedAt, Date.now()), detail: '未完成' }
          : step,
      ),
    )
  }
}
