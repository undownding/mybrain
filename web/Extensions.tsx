import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ArrowRight,
  Bell,
  Bot,
  Check,
  Clock3,
  Download,
  History,
  ImagePlus,
  Images,
  KeyRound,
  Plug,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import type { AppData, Settings } from '../server/contracts.ts'
import type { AuthStatus } from '../server/agent-web'
import type { Asset } from '../server/ext-images.ts'
import { api, url as apiUrl } from './ui.tsx'
import './extensions.css'
import { Passkeys } from './Passkeys'
import { ThemePicker } from './theme'

type Props = { data: AppData; refresh: () => Promise<void>; notify: (text: string) => void }
type Revision = {
  id: string
  state: string
  before: Settings
  after: Settings
  createdAt: number
  appliedAt: number | null
}
type Catalog = {
  skills: { name: string; path: string; description: string }[]
  mcp: { name: string; tools: string[]; transport: string }[]
  warnings: string[]
  revisions: Revision[]
  githubKey: boolean
  githubCli: 'ready' | 'missing' | 'unavailable'
  imagesKey: boolean
}
type Collection = { assets: Asset[]; key: boolean; used: number; model: string }
const labels: Record<keyof Settings, string> = {
  timezone: '时区',
  digestTime: '晨报时间',
  weekends: '周末提醒',
  dream: 'AI 夜间整理',
  codexSessions: '整理 Codex 会话',
  codexDiscovery: 'Codex 自动发现项目',
  model: '对话模型',
  images: '付费生图',
  imageBudget: '每月请求上限',
  skills: 'Skills',
  mcp: 'MCP',
}
const stamp = (time: number) =>
  new Date(time).toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
const message = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请稍后重试。')

function Row({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="ext-row">
      <div>
        <b>{title}</b>
        {note && <p>{note}</p>}
      </div>
      {children}
    </div>
  )
}

const authLabels = {
  idle: '尚未连接',
  pending: '等待浏览器授权',
  verifying: '正在验证授权',
  failed: '授权未完成',
  connected: '已连接 ChatGPT',
}
const authHints = {
  idle: '授权白龙对话和 AI 夜间整理使用 ChatGPT 订阅额度。Passkey 仅用于登录 MyBrain。',
  pending: '请在浏览器中完成授权。如果已关闭授权页面，可以重新开始。',
  verifying: '已收到回调，正在核对并保存凭据。完成后会自动更新。',
  failed: '工作台尚未获得授权，请重新连接 ChatGPT。',
  connected: '白龙对话和 AI 夜间整理使用 ChatGPT 订阅，额度不足时暂停。',
}
const localBrowser = location.hostname === 'localhost' || location.hostname === '127.0.0.1'

function openChatGPT(url: string) {
  try {
    const target = new URL(url)
    if (
      target.origin === 'https://auth.openai.com' &&
      target.pathname === '/api/accounts/authorize' &&
      !target.username &&
      !target.password &&
      !target.hash
    ) {
      location.assign(target.href)
      return
    }
  } catch {
    // Never surface a URL containing OAuth parameters in the error text.
  }
  throw Error('无法打开 ChatGPT 授权页面，请重试。')
}

function ChatGPTConnection({ data, refresh, notify }: Props) {
  const [status, setStatus] = useState<AuthStatus | null>()
  const [error, showError] = useState('')
  const [busy, setBusy] = useState(false)
  const [attempt, retry] = useState(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // This component only mounts on the connections tab. Keep polling separate
  // from the slower workspace refresh, especially when returning from OAuth.
  useEffect(() => {
    if (busy) return
    let active = true,
      reading = false,
      timer = 0
    async function check() {
      if (!active || reading || document.hidden) return
      window.clearTimeout(timer)
      reading = true
      let delay = 5000
      try {
        const next = await api<AuthStatus>('/agent-auth/status')
        if (!active) return
        setStatus(next)
        if (next.state === 'pending' || next.state === 'verifying') delay = 1500
        if (next.state === 'connected') delay = 15000
        if ((next.state === 'connected') !== data.connected) await refresh().catch(() => {})
      } catch {
        if (active) setStatus(null)
      } finally {
        reading = false
        if (active) timer = window.setTimeout(check, delay)
      }
    }
    void check()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('pageshow', check)
    return () => {
      active = false
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('pageshow', check)
    }
  }, [attempt, data.connected, busy])

  const connected = status ? status.state === 'connected' : data.connected
  async function change() {
    if (busy || (!connected && !localBrowser)) return
    if (
      connected &&
      !window.confirm('确定断开 ChatGPT 订阅？白龙在线对话和 AI 夜间整理将暂停。Codex 任务不受影响。')
    )
      return
    setBusy(true)
    showError('')
    try {
      if (connected) {
        const { revoked } = await api<{ revoked: boolean }>('/agent-auth/logout', { confirmed: true })
        if (!mounted.current) return
        setStatus({ state: 'idle' })
        if (revoked) notify('已断开 ChatGPT 订阅')
        else showError('已清除本机授权。远端撤销尚未确认，请在 ChatGPT 设置中检查。')
        return
      }
      const { url } = await api<{ url: string }>('/agent-auth/start', {})
      if (!mounted.current) return
      openChatGPT(url)
    } catch (e) {
      if (mounted.current) showError(message(e))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <div className="ext-row ext-auth">
      <div role="status">
        <b>ChatGPT 订阅</b>
        <span className={'ext-status ' + (status?.state === 'connected' ? 'on' : status?.state || '')}>
          {status ? authLabels[status.state] : status === null ? '暂时无法读取连接状态' : '正在检查连接'}
        </span>
        {status && <p>{status.message || authHints[status.state]}</p>}
        {!connected && (
          <p>
            请在运行 MyBrain 的电脑上通过本机浏览器授权。
            {!localBrowser && '请先使用 localhost 打开工作台。'}
          </p>
        )}
        {error && <p className="danger">{error}</p>}
      </div>
      <div className="ext-auth-actions">
        <button
          type="button"
          className={'btn ' + (connected ? 'ext-danger' : 'ext-continue')}
          disabled={busy || !status || status.state === 'verifying' || (!connected && !localBrowser)}
          onClick={change}
        >
          {connected ? '断开连接' : 'Continue with ChatGPT'}
        </button>
        <button
          className="textBtn"
          disabled={busy}
          onClick={() => {
            showError('')
            retry((n) => n + 1)
          }}
        >
          <RotateCcw size={14} />
          刷新状态
        </button>
      </div>
    </div>
  )
}

function Toggle({
  label,
  value,
  change,
}: {
  label: string
  value: boolean
  change: (value: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={value}
      className="ext-switch"
      onClick={() => change(!value)}
    >
      <span />
    </button>
  )
}

function ConfigDiff({ revision: r, data }: { revision: Revision; data: AppData }) {
  function display(s: Settings, key: keyof Settings) {
    const value = s[key]
    if (typeof value === 'boolean') return value ? '开启' : '关闭'
    if (Array.isArray(value)) {
      return (
        value
          .filter((x) => x.enabled)
          .map((x) => {
            const project = data.projects.find((p) => p.id === x.projectId)?.name || '已移除项目'
            return (
              project +
              ' / ' +
              ('path' in x ? x.path.split('/').at(-2) : x.name + ' (' + x.tools.join(', ') + ')')
            )
          })
          .join('、') || '无'
      )
    }
    return value === '' ? '自动' : value
  }
  return (
    <div className="ext-diff">
      {(Object.keys(labels) as (keyof Settings)[])
        .filter((k) => JSON.stringify(r.before[k]) !== JSON.stringify(r.after[k]))
        .map((k) => (
          <div key={k}>
            <span>{labels[k]}</span>
            <del>{display(r.before, k)}</del>
            <ArrowRight size={14} />
            <strong>{display(r.after, k)}</strong>
          </div>
        ))}
    </div>
  )
}

function Device({ notify }: Pick<Props, 'notify'>) {
  const [on, setOn] = useState(false)
  const [working, setWorking] = useState(false)
  const hasPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    if (hasPush)
      navigator.serviceWorker
        .getRegistration()
        .then((reg) => reg?.pushManager.getSubscription())
        .then(async (sub) => {
          if (sub && live.current) {
            const response = await api<{ subscribed: boolean }>('/settings/push-state', {
              endpoint: sub.endpoint,
            })
            if (live.current) setOn(response.subscribed)
          }
        })
        .catch(() => {})
    return () => {
      live.current = false
    }
  }, [hasPush])
  async function change() {
    setWorking(true)
    try {
      if (!on && (await Notification.requestPermission()) !== 'granted')
        throw new Error('请在浏览器设置中允许通知。')
      const reg = await navigator.serviceWorker.getRegistration()
      if (!reg?.active) throw new Error('推送服务尚未就绪，请稍后重试。')
      let sub = await reg.pushManager.getSubscription()
      if (!sub && !on && live.current) {
        const { key } = await api<{ key: string }>('/push-key')
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      }
      if (!live.current) return
      if (sub) await api('/subscribe', { subscription: sub.toJSON(), remove: on })
      setOn(!on)
      notify(on ? '此设备已关闭晨报' : '此设备已订阅晨报')
    } catch (e) {
      notify(message(e))
    } finally {
      setWorking(false)
    }
  }
  return (
    <Row
      title="设备推送"
      note={hasPush ? '仅显示待确认提示，打开后查看详情。' : '请使用 HTTPS。iOS 请先将工作台添加到主屏幕。'}
    >
      <button type="button" className="btn" disabled={!hasPush || working} onClick={change}>
        {on ? '取消本机订阅' : '订阅晨报'}
      </button>
    </Row>
  )
}

type Action = (route: string, body: object, text: string) => Promise<boolean>
function Credential({
  name,
  exists,
  action,
}: {
  name: 'github' | 'images'
  exists: boolean
  action: Action
}) {
  const [value, setValue] = useState(''),
    [open, setOpen] = useState(false)
  const title = name === 'github' ? 'GitHub 备用令牌' : 'Image API 密钥'
  async function submit(next: string) {
    if (!window.confirm((next ? '保存并使用新的' : '移除') + title + '？此操作仅影响工作台，无法回滚。'))
      return
    if (
      await action(
        '/credentials',
        { name, value: next, confirmed: true },
        next ? '凭据已保存' : '凭据已移除',
      )
    ) {
      setValue('')
      setOpen(false)
    }
  }
  return (
    <>
      <Row
        title={title}
        note={
          name === 'github'
            ? '请使用限定仓库、仅可读取 PR 的细粒度令牌。'
            : '请使用单独计费的 OpenAI API 密钥。'
        }
      >
        <button
          className="btn"
          onClick={() => {
            setOpen(!open)
            setValue('')
          }}
        >
          {open ? '收起' : exists ? '更新凭据' : '添加凭据'}
        </button>
      </Row>
      {open && (
        <form
          className="ext-line"
          onSubmit={(e) => {
            e.preventDefault()
            void submit(value.trim())
          }}
        >
          <input
            type="password"
            aria-label={title}
            placeholder={'输入新的' + title}
            autoComplete="new-password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button className="btn primary" disabled={!value.trim()}>
            保存
          </button>
          {exists && (
            <button type="button" className="btn ext-danger" onClick={() => submit('')}>
              移除
            </button>
          )}
        </form>
      )}
    </>
  )
}

function Grants({
  projectId,
  config,
  catalog,
  propose,
}: {
  projectId: string
  config: Settings
  catalog: Catalog
  propose: (patch: object) => void
}) {
  const [skills, setSkills] = useState(() =>
    config.skills.filter((x) => x.projectId === projectId && x.enabled).map((x) => x.path),
  )
  const [servers, setServers] = useState(
    () =>
      new Map(
        config.mcp.filter((x) => x.projectId === projectId && x.enabled).map((x) => [x.name, x.tools]),
      ),
  )
  function toggle(items: string[], item: string) {
    return items.includes(item) ? items.filter((x) => x !== item) : [...items, item]
  }
  function save() {
    const available = catalog.mcp
      .map((s) => ({ name: s.name, tools: s.tools.filter((t) => servers.get(s.name)?.includes(t)) }))
      .filter((s) => s.tools.length)
    propose({
      access: {
        projectId,
        skills: skills.filter((path) => catalog.skills.some((s) => s.path === path)),
        mcp: available,
      },
    })
  }
  const active = skills.length > 0 || servers.size > 0
  return (
    <>
      {!!catalog.skills.length && (
        <div className="ext-grants">
          <strong>Skills</strong>
          <div>
            {catalog.skills.map((s) => (
              <label key={s.path}>
                <input
                  type="checkbox"
                  checked={skills.includes(s.path)}
                  onChange={() => setSkills(toggle(skills, s.path))}
                />
                <span>
                  {s.name}
                  {s.description && <small>{s.description}</small>}
                </span>
              </label>
            ))}
          </div>
        </div>
      )}
      {catalog.mcp.map((s) => (
        <div className="ext-grants" key={s.name}>
          <strong>
            {s.name} <small>· {s.transport}</small>
          </strong>
          <div>
            {s.tools.map((tool) => (
              <label key={tool}>
                <input
                  type="checkbox"
                  checked={!!servers.get(s.name)?.includes(tool)}
                  onChange={() =>
                    setServers(new Map(servers).set(s.name, toggle(servers.get(s.name) ?? [], tool)))
                  }
                />
                {tool}
              </label>
            ))}
          </div>
        </div>
      ))}
      {(active || catalog.skills.length + catalog.mcp.length > 0) && (
        <div className="ext-actions">
          <button className="btn primary" onClick={save}>
            预览权限变更
          </button>
          {active && (
            <button className="btn" onClick={() => propose({ access: { projectId, skills: [], mcp: [] } })}>
              撤销此项目权限
            </button>
          )}
        </div>
      )}
    </>
  )
}

export function SettingsPage(props: Props) {
  return <Preferences {...props} />
}

function Preferences({ data, refresh, notify }: Props) {
  const [scanResult, showScanResult] = useState('')
  const [scanning, scan] = useState(false)
  async function importProgress() {
    scan(true)
    showScanResult('')
    try {
      const result = await api<{
        repositories: number
        scanned: number
        imported: number
        unavailable: boolean
      }>('/settings/codex-progress', {})
      showScanResult(
        !result.repositories
          ? '请先在项目里绑定本地 Git 仓库。'
          : '已检查 ' +
              result.repositories +
              ' 个仓库，新增或更新 ' +
              result.imported +
              ' 条进展。' +
              (result.unavailable ? '部分本地会话不可读取。' : ''),
      )
      await refresh()
    } catch (e) {
      showScanResult(message(e))
    } finally {
      scan(false)
    }
  }
  const tabs = ['#settings', '#settings/connection', '#settings/history', '#settings/security']
  const tab = Math.max(0, tabs.indexOf(location.hash))
  function setTab(index: number) {
    location.hash = tabs[index]
  }
  const [profile, setProfile] = useState<Catalog>()
  const [draft, setDraft] = useState(data.settings)
  const [project, setProject] = useState(data.projects[0]?.id || '')
  const [working, setWorking] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [nonce, reload] = useState(0)
  const settingsKey = JSON.stringify(data.settings)
  const area = useRef<HTMLDivElement>(null)
  useEffect(() => setDraft(data.settings), [settingsKey])
  useEffect(() => {
    let active = true
    api<Catalog>('/settings')
      .then((value) => {
        if (active) {
          setProfile(value)
          setLoadError('')
        }
      })
      .catch((e) => {
        if (active) setLoadError(message(e))
      })
    return () => {
      active = false
    }
  }, [nonce, settingsKey])
  const action: Action = async (route, body, text) => {
    if (working) return false
    setWorking(true)
    try {
      await api('/settings' + route, body)
      reload((n) => n + 1)
      await refresh()
      notify(text)
      if (route === '/propose' || route === '/revert')
        area.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return true
    } catch (e) {
      notify(message(e))
      return false
    } finally {
      setWorking(false)
    }
  }
  const propose = (patch: object) => void action('/propose', patch, '请核对变更，再确认应用')
  function applyChanges() {
    const {
      timezone,
      digestTime,
      weekends,
      dream,
      codexSessions,
      codexDiscovery,
      model,
      images,
      imageBudget,
    } = draft
    propose({
      timezone,
      digestTime,
      weekends,
      dream,
      codexSessions,
      codexDiscovery,
      model: model.trim(),
      images,
      imageBudget,
    })
  }
  const pending = profile?.revisions.filter((r) => r.state === 'pending') || []
  const history = profile?.revisions.filter((r) => r.state === 'applied') || []
  return (
    <div className="extensions" ref={area}>
      {!!loadError && (
        <div role="alert" className="panel ext-line">
          {loadError}
          <button className="btn" onClick={() => reload((n) => n + 1)}>
            重试
          </button>
        </div>
      )}
      {pending.map((r) => (
        <section className="panel ext-pending" key={r.id}>
          <h3>
            <Clock3 />
            待确认变更<small>{stamp(r.createdAt)}</small>
          </h3>
          <ConfigDiff revision={r} data={data} />
          {!r.before.codexDiscovery && r.after.codexDiscovery && (
            <p>
              每晚读取本机近期 Codex
              会话的工作目录，自动建项目、分组并绑定仓库。项目名称可用于今日对话，GitHub 仓库会参与只读 PR
              核查。若已开启「整理 Codex
              会话」，新仓库也会纳入进度整理。关闭后保留已导入的项目，派工仍需确认。
            </p>
          )}
          {!r.before.codexSessions && r.after.codexSessions && (
            <p>
              将读取已绑定仓库近 7 天的 Codex 完成回复和执行摘要，写入长期记忆。连接 ChatGPT
              后，相关摘要可用于对话。关闭后停止导入，已保存的摘要可在「长期记忆」中遗忘。
            </p>
          )}
          {!r.before.dream && r.after.dream && (
            <p>开启 AI 夜间整理会将项目消息、待办、决策与 PR 摘要发送给 OpenAI，并消耗订阅额度。</p>
          )}
          <div className="ext-actions">
            <button
              className="btn primary"
              disabled={working}
              onClick={() => action('/review', { id: r.id, confirm: true }, '设置已更新')}
            >
              <Check size={15} />
              确认应用
            </button>
            <button
              className="btn"
              disabled={working}
              onClick={() => action('/review', { id: r.id, confirm: false }, '已忽略变更')}
            >
              忽略
            </button>
          </div>
        </section>
      ))}
      <nav className="ext-tabs">
        {['基本设置', '连接与权限', '变更记录', '登录与安全'].map((title, i) => (
          <button key={i} aria-current={tab === i ? 'page' : undefined} onClick={() => setTab(i)}>
            {title}
          </button>
        ))}
      </nav>
      {tab === 3 && <Passkeys notify={notify} />}
      {tab === 0 && (
        <>
          <ThemePicker />
          <section className="panel">
            <h3>
              <Bell />
              晨间提醒
            </h3>
            <Row title="晨报时间" note="所有项目每天汇总为一份，发送前会再次核对进展。">
              <input
                aria-label="晨报时间"
                type="time"
                value={draft.digestTime}
                onChange={(e) => setDraft({ ...draft, digestTime: e.target.value })}
              />
            </Row>
            <Row title="所在时区" note="仅影响工作台的计划与预算。">
              <input
                aria-label="所在时区"
                value={draft.timezone}
                list="ext-tz"
                onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
              />
              <datalist id="ext-tz">
                {['UTC', ...Intl.supportedValuesOf('timeZone')].map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Row>
            <Row title="周末提醒">
              <Toggle
                label="周末提醒"
                value={draft.weekends}
                change={(weekends) => setDraft({ ...draft, weekends })}
              />
            </Row>
            <Row
              title="AI 夜间整理"
              note="开启后会将近期对话、待办和 PR 摘要发送给 OpenAI，并消耗订阅额度。关闭时仍按本地规则核对。"
            >
              <Toggle
                label="AI 夜间整理"
                value={draft.dream}
                change={(dream) => setDraft({ ...draft, dream })}
              />
            </Row>
            <Row
              title="Codex 自动发现项目"
              note="每晚从近 7 天的会话目录识别 Git 仓库，自动建项目、分组并绑定。保留已有分组，跳过已解绑和有冲突的仓库。也可以在「项目」中随时批量导入。"
            >
              <Toggle
                label="Codex 自动发现项目"
                value={draft.codexDiscovery}
                change={(codexDiscovery) => setDraft({ ...draft, codexDiscovery })}
              />
            </Row>
            <Row
              title="整理 Codex 会话"
              note="每晚在本机提取已绑定仓库近 7 天的完成回复和执行摘要，沉淀到长期记忆。已授权的 ChatGPT 对话可以引用这些摘要。"
            >
              <Toggle
                label="整理 Codex 会话"
                value={draft.codexSessions}
                change={(codexSessions) => setDraft({ ...draft, codexSessions })}
              />
            </Row>
            {data.settings.codexSessions && (
              <Row
                title="近期项目进展"
                note={scanResult || '随时整理最近的 Codex 进展，已整理的会话不会重复创建记忆。'}
              >
                <button
                  className="btn"
                  disabled={scanning || !draft.codexSessions}
                  onClick={importProgress}
                >
                  <RotateCcw size={15} />
                  {scanning ? '正在整理…' : '立即整理'}
                </button>
              </Row>
            )}
            <Device notify={notify} />
          </section>
          <section className="panel">
            <h3>
              <Bot />
              模型与预算
            </h3>
            <Row
              title="ChatGPT 订阅"
              note={
                <>
                  白龙对话和 AI 夜间整理会将相关项目内容发给 OpenAI。
                  <a href="https://chatgpt.com/settings/usage" rel="noopener noreferrer" target="_blank">
                    管理用量
                  </a>
                </>
              }
            >
              <span className={'ext-status' + (data.connected ? ' on' : '')}>
                {data.connected ? '已授权' : '未连接'}
              </span>
            </Row>
            <Row
              title="模型 ID"
              note="仅用于白龙对话和 AI 夜间整理。留空自动选择。Codex 任务使用主机上的模型配置。"
            >
              <input
                aria-label="模型 ID"
                value={draft.model}
                placeholder="自动"
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              />
            </Row>
            <Row title="付费生图" note="使用独立 API 密钥。每次请求前再次确认。">
              <Toggle
                label="付费生图"
                value={draft.images}
                change={(images) => setDraft({ ...draft, images })}
              />
            </Row>
            <Row title="每月请求上限" note="按次数计，实际费用以 API 账单为准。">
              <input
                aria-label="每月请求上限"
                min="0"
                max="10000"
                type="number"
                value={draft.imageBudget}
                onChange={(e) => setDraft({ ...draft, imageBudget: Number(e.target.value) })}
              />
            </Row>
            <div className="ext-actions">
              <button
                className="btn primary"
                disabled={working || JSON.stringify(draft) === settingsKey}
                onClick={applyChanges}
              >
                预览变更
              </button>
              <button className="btn" onClick={() => setTab(1)}>
                管理连接
              </button>
            </div>
          </section>
        </>
      )}
      {tab === 1 && profile && (
        <>
          <section className="panel">
            <h3>
              <KeyRound />
              账号与凭据
            </h3>
            <ChatGPTConnection data={data} refresh={refresh} notify={notify} />
            <Row
              title="GitHub CLI"
              note="优先使用运行服务的本机 gh 账号只读核查 PR。gh 未登录或不可用时使用备用令牌。"
            >
              <span className={'ext-status' + (profile.githubCli === 'ready' ? ' on' : '')}>
                {profile.githubCli === 'ready'
                  ? 'gh 已登录'
                  : profile.githubCli === 'missing'
                    ? '未安装 gh'
                    : 'gh 未登录或不可用'}
              </span>
            </Row>
            <Credential action={action} name="github" exists={profile.githubKey} />
            <Credential action={action} name="images" exists={profile.imagesKey} />
          </section>
          <section className="panel">
            <h3>
              <Plug />
              Skills 与 MCP
            </h3>
            <p>这里的项目授权仅供白龙在今日和项目对话中使用。派给 Codex 的任务沿用主机上的 Codex 配置。</p>
            <p>
              在数据目录的 <code>work/</code> 下添加 <code>skills/名称/SKILL.md</code> 或{' '}
              <code>mcp.json</code>，重新扫描后仅勾选信任的能力。
            </p>
            {profile.warnings.map((w) => (
              <p role="alert" key={w}>
                {w}
              </p>
            ))}
            {data.projects.length > 0 ? (
              <Row title="选择项目">
                <select
                  aria-label="选择授权项目"
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                >
                  {data.projects.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Row>
            ) : (
              <p>创建项目后即可分配权限。</p>
            )}
            {project && (
              <Grants
                key={project + settingsKey}
                projectId={project}
                config={data.settings}
                catalog={profile}
                propose={propose}
              />
            )}
            <div className="ext-actions">
              <button className="btn" onClick={() => reload((n) => n + 1)}>
                重新扫描
              </button>
            </div>
          </section>
        </>
      )}
      {tab === 2 && (
        <section className="panel">
          <h3>
            <History />
            最近变更
          </h3>
          {!history.length && <p>工作台还没有已应用的变更。</p>}
          {history.map((r) => (
            <div key={r.id} className="ext-history">
              <small>{stamp(r.appliedAt || r.createdAt)}</small>
              <ConfigDiff revision={r} data={data} />
              <button className="btn" onClick={() => action('/revert', { id: r.id }, '回退提议已生成')}>
                <RotateCcw size={14} />
                预览回退
              </button>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

function fileAsText(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error('读取文件失败。'))
    reader.readAsDataURL(file)
  })
}

export function AlbumPage(props: Props) {
  return <Album {...props} />
}

function Album({ data, notify }: Props) {
  const [collection, setCollection] = useState<Collection>()
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState('')
  const [active, setActive] = useState<Asset | null>(null)
  const [reference, setReference] = useState<Asset | null>(null)
  const [compose, setCompose] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [fail, setFail] = useState('')
  const [nonce, reload] = useState(0)
  const select = useRef<HTMLInputElement>(null),
    modal = useRef<HTMLDialogElement>(null)
  const mounted = useRef(true)
  const projectName = (id: string | null) => data.projects.find((p) => p.id === id)?.name || '未关联项目'
  const url = (item: Asset) => apiUrl('/assets/' + item.id + '/file')
  const items = collection?.assets.filter((a) => filter === '' || filter === (a.projectId || 'none')) || []
  const unavailable = !data.settings.images
    ? '付费生图已关闭。在设置中启用后可生成或编辑图片。'
    : !collection?.key
      ? '请先在连接与权限中设置独立的 Image API 密钥。'
      : collection.used >= data.settings.imageBudget
        ? '已达到本月生图上限。'
        : ''
  useEffect(() => {
    let active = true
    mounted.current = true
    api<Collection>('/assets')
      .then((value) => {
        if (active) {
          setCollection(value)
          setFail('')
        }
      })
      .catch((e) => {
        if (active) setFail(message(e))
      })
    return () => {
      active = false
      mounted.current = false
    }
  }, [nonce])
  useEffect(() => {
    if (active) modal.current?.showModal()
    else modal.current?.close()
  }, [active])
  const destination = filter && filter !== 'none' ? filter : null
  async function upload(file: File) {
    if (file.size > 16 * 1024 * 1024) {
      notify('单张图片不能超过 16 MiB')
      return
    }
    setBusy('正在上传')
    try {
      const content = await fileAsText(file)
      if (!mounted.current) return
      await api('/assets', { name: file.name, data: content, projectId: destination })
      notify('图片已保存到工作台')
      reload((n) => n + 1)
    } catch (e) {
      notify(message(e))
    } finally {
      setBusy('')
    }
  }
  async function generate() {
    if (!prompt.trim() || busy || unavailable) return
    if (
      !window.confirm(
        '本次将向 OpenAI 发送提示词' +
          (reference ? '和所选原图（含原文件元数据）' : '') +
          '，并使用单独计费的 Image API。确认使用 1 次生图额度？',
      )
    )
      return
    setBusy('正在生成，请稍候')
    try {
      const row = await api<Asset>('/assets/generate', {
        prompt,
        requestId: crypto.randomUUID(),
        confirmed: true,
        projectId: reference ? reference.projectId : destination,
        parentId: reference?.id || null,
      })
      setActive(row)
      setCompose(false)
      setReference(null)
      setPrompt('')
    } catch (e) {
      notify(message(e))
    } finally {
      setBusy('')
      reload((n) => n + 1)
    }
  }
  async function remove(row: Asset) {
    if (!window.confirm('删除「' + row.name + '」及其缩略图？其他版本将保留。')) return
    try {
      await api('/assets/' + row.id + '/delete', { confirmed: true })
      if (reference?.id === row.id) setReference(null)
      setActive(null)
      reload((n) => n + 1)
    } catch (e) {
      notify(message(e))
    }
  }
  function edit(row: Asset | null) {
    setReference(row)
    setPrompt('')
    setCompose(true)
    setActive(null)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  return (
    <div className="extensions ext-gallery">
      <div className="ext-toolbar">
        <select
          aria-label="筛选项目并指定上传位置"
          value={filter}
          disabled={!!busy}
          onChange={(e) => {
            setFilter(e.target.value)
            setReference(null)
          }}
        >
          <option value="">全部项目</option>
          <option value="none">未关联项目</option>
          {data.projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span>{items.length} 张</span>
        <input
          ref={select}
          type="file"
          hidden
          aria-label="图片文件"
          accept="image/png,image/jpeg,image/webp"
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) void upload(f)
          }}
        />
        <button
          className="btn"
          disabled={!!busy}
          onClick={() => (compose ? setCompose(false) : edit(null))}
        >
          <Sparkles size={16} />
          {compose ? '收起' : '生图'}
        </button>
        <button className="btn primary" disabled={!!busy} onClick={() => select.current?.click()}>
          <Upload size={16} />
          上传图片
        </button>
      </div>
      {fail && (
        <div className="panel ext-line" role="alert">
          {fail}
          <button className="btn" onClick={() => reload((n) => n + 1)}>
            重试
          </button>
        </div>
      )}
      {compose && (
        <section className="panel">
          <h3>
            <ImagePlus />
            {reference ? '以图编辑' : '文字生图'}
          </h3>
          {reference && (
            <div className="ext-reference">
              <img src={url(reference) + '?thumb=1'} alt="参考图" />
              <span>{reference.name}</span>
              <button className="btn" disabled={!!busy} onClick={() => setReference(null)}>
                移除参考
              </button>
            </div>
          )}
          {unavailable ? (
            <p>
              {unavailable} <a href="#settings">打开设置</a>
            </p>
          ) : (
            <>
              <textarea
                rows={4}
                value={prompt}
                maxLength={4000}
                aria-label="提示词"
                placeholder={reference ? '描述希望修改的部分…' : '描述想要的图片…'}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className="ext-actions">
                <p>
                  {collection?.model} · 本月已用 {collection?.used} / {data.settings.imageBudget} 次
                </p>
                <button className="btn primary" disabled={!!busy || !prompt.trim()} onClick={generate}>
                  <Sparkles size={15} />
                  确认付费生成
                </button>
              </div>
            </>
          )}
        </section>
      )}
      {busy && <div role="status">{busy}…</div>}
      {collection && items.length === 0 ? (
        <section className="panel ext-empty">
          <Images size={34} strokeWidth={1.5} />
          <h3>这里还没有图片</h3>
          <p>
            先选择项目，再上传灵感、原图或设计稿。
            <br />
            支持 PNG、JPEG 和 WebP，单张上限 16 MiB。
          </p>
          <button className="btn" disabled={!!busy} onClick={() => select.current?.click()}>
            <ImagePlus size={16} />
            选择图片
          </button>
        </section>
      ) : (
        <div className="ext-grid">
          {items.map((row) => (
            <button key={row.id} onClick={() => setActive(row)}>
              <img loading="lazy" src={url(row) + '?thumb=1'} alt={row.name} />
              <strong>{row.name}</strong>
              <small>
                {projectName(row.projectId)} · {stamp(row.createdAt)}
              </small>
            </button>
          ))}
        </div>
      )}
      <dialog ref={modal} className="ext-preview" aria-label="图片详情" onClose={() => setActive(null)}>
        {active && (
          <>
            <div className="ext-toolbar">
              <b>{active.name}</b>
              <button className="btn" aria-label="关闭" onClick={() => setActive(null)}>
                <X size={16} />
              </button>
            </div>
            <img src={url(active)} alt={active.name} />
            <p>
              {projectName(active.projectId)} · {active.width} × {active.height} · {stamp(active.createdAt)}{' '}
              {active.model && ' · ' + active.model}
            </p>
            {active.prompt && <div className="ext-prompt">{active.prompt}</div>}
            <div className="ext-actions">
              {active.parentId && (
                <button
                  className="btn"
                  onClick={() =>
                    setActive(collection?.assets.find((a) => a.id === active.parentId) || null)
                  }
                >
                  查看上版
                </button>
              )}
              <button className="btn" disabled={!!busy} onClick={() => edit(active)}>
                <Sparkles size={15} />
                编辑新版本
              </button>
              <a className="btn primary" href={url(active) + '?download=1'} download={active.name}>
                <Download size={15} />
                下载原图
              </a>
              <button className="btn ext-danger" disabled={!!busy} onClick={() => remove(active)}>
                <Trash2 size={15} />
                删除
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  )
}
