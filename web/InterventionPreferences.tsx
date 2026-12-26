import { useState } from 'react'
import { Brain, ChevronDown, MessageSquareHeart, Undo2 } from 'lucide-react'
import type { Followup, InterventionPreference, PreferenceKind, PreferenceValue } from '../server/contracts'
import { date, useUI } from './common'

const labels: Record<PreferenceKind, string> = {
  merged: 'PR 合并',
  progress: '项目进展',
  integration: '验收后整合',
  conflict: '决策冲突',
  repair: '自主修复结果',
  discovery: '普通跟进',
}
const values: Record<PreferenceValue, string> = {
  today: '只放今日概览',
  normal: '正常提醒',
  later: '延后一小时提醒',
  night: '22 点到次日 8 点只放今日',
  brief: '只展示结论',
  tests: '展开测试结果',
  full: '展开详情',
}
const actions = { useful: '有用', noisy: '太频繁', later: '太早了', late: '来晚了', wrong: '判断错了' }
const feedbackLabels: Record<string, string> = {
  ...actions,
  dismiss: '忽略本次',
  snooze: '稍后提醒',
  explicit: '明确要求',
  brief: '希望简短',
  tests: '询问测试',
  full: '希望展开',
}

export function FeedbackButtons({ card }: { card: Followup }) {
  const { save } = useUI()
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  return (
    <div className="feedbackButtons" role="group" aria-label="评价本次跟进">
      <MessageSquareHeart size={15} />
      {Object.entries(actions).map(([action, label]) => (
        <button
          key={action}
          type="button"
          disabled={busy}
          aria-pressed={selected === action}
          onClick={async () => {
            setBusy(true)
            try {
              if (
                await save(
                  '/followups/feedback',
                  { id: card.id, version: card.version, action },
                  '已记下这次反馈',
                )
              )
                select(action)
            } finally {
              setBusy(false)
            }
          }}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

function Rule({ rule, local }: { rule: InterventionPreference; local: boolean }) {
  const { save, data } = useUI()
  const [editing, edit] = useState(false)
  const [busy, setBusy] = useState(false)
  const { id, projectId, updatedAt, value } = rule
  const choices: PreferenceValue[] = ['tests', 'brief', 'full'].includes(value)
    ? ['brief', 'tests', 'full']
    : ['normal', 'today', 'later', 'night']
  const [draft, setDraft] = useState(value)
  async function change(action: string) {
    if (action === 'forget' && !confirm('遗忘这条偏好及相关学习记录？原始对话将保留。')) return
    if (action === 'share' && !confirm('将此偏好用于所有项目？同类通用偏好将被替换，项目明确设置优先。'))
      return
    setBusy(true)
    try {
      if (
        await save(
          '/followups/preference',
          { id, projectId, updatedAt, action, ...(action === 'edit' && { value: draft }) },
          action === 'undo'
            ? '已撤销，之前的记录不会再次触发该偏好'
            : action === 'forget'
              ? '已遗忘偏好和相关学习记录'
              : '偏好已更新',
        )
      )
        edit(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="preferenceRule">
      <strong>
        {labels[rule.kind]} · {values[value]}
      </strong>
      <small>
        {rule.origin === 'learned'
          ? 'Dream 自动归纳'
          : rule.origin === 'manual'
            ? '手动设置'
            : '你明确要求'}{' '}
        · {rule.universal ? '所有项目' : '本项目'} · {date(updatedAt, true)}
      </small>
      {local ? (
        <>
          <details className="followupProof">
            <summary>
              <ChevronDown size={14} />
              查看依据
            </summary>
            {rule.evidence.map((e, i) => (
              <div key={i}>
                {date(e.at, true)} · {feedbackLabels[e.action] || e.action}{' '}
                {e.quote && '「' + e.quote + '」'}
              </div>
            ))}
          </details>
          {editing ? (
            <div className="followupActions">
              <select
                aria-label="调整偏好"
                value={draft}
                onChange={(e) => setDraft(e.target.value as PreferenceValue)}
              >
                {choices.map((v) => (
                  <option key={v} value={v}>
                    {values[v]}
                  </option>
                ))}
              </select>
              <button className="btn" disabled={busy} onClick={() => change('edit')}>
                保存
              </button>
              <button className="textBtn" onClick={() => edit(false)}>
                取消
              </button>
            </div>
          ) : (
            <div className="followupActions">
              <button className="textBtn" disabled={busy} onClick={() => edit(true)}>
                修改
              </button>
              <button
                className="textBtn"
                disabled={busy}
                onClick={() => change(rule.universal ? 'local' : 'share')}
              >
                {rule.universal ? '仅本项目' : '设为通用'}
              </button>
              <button className="textBtn" disabled={busy} onClick={() => change('undo')}>
                <Undo2 size={14} />
                撤销
              </button>
              <button className="textBtn" disabled={busy} onClick={() => change('forget')}>
                遗忘
              </button>
            </div>
          )}
        </>
      ) : (
        <small>在「{data.projects.find((p) => p.id === projectId)?.name}」中管理</small>
      )}
    </article>
  )
}

export function InterventionPreferences({ projectId }: { projectId: string }) {
  const { data } = useUI()
  const rules = data.preferences.filter((p) => p.projectId === projectId || p.universal)
  return (
    <section className="panel pad followupSettings">
      <h2>
        <Brain size={18} />
        白龙学到的偏好
      </h2>
      <p>
        在跟进卡上评价，或直接说「以后普通 PR 合并只放今日」。明确偏好立即生效，Dream
        每晚整理反复出现的反馈。未读和沉默不算负反馈。
      </p>
      <small>
        仅影响提醒和展示，不能改变执行权限。
        {data.settings.dream ? '已开启 AI 整理。' : '目前使用本地规则。'}
      </small>
      {rules.map((rule) => (
        <Rule key={rule.id + rule.updatedAt} rule={rule} local={rule.projectId === projectId} />
      ))}
      {!rules.length && <div className="followupStatus">还没有生效的偏好</div>}
    </section>
  )
}
