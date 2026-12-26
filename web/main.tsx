import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Bell,
  BookOpen,
  CalendarDays,
  FolderKanban,
  Image,
  LayoutList,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  ChevronRight,
  UserRound,
  PlaySquare,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  X,
} from 'lucide-react'
import { api } from './ui'
import { Context, go } from './common'
import type { Popup } from './common'
import type { AppData, Followup } from '../server/contracts'
import { AlbumPage, SettingsPage } from './Extensions'
import { Today, Projects, ProjectPage, Tasks, MemoryPage, Runs } from './pages'
import { Popups } from './popups'
import './style.css'
import { LoginPasskey } from './Passkeys'
import { ThemeToggle } from './theme'

const pages = [
  ['today', '今日', CalendarDays],
  ['projects', '项目', FolderKanban],
  ['issues', '事项', LayoutList],
  ['runs', '执行记录', PlaySquare],
  ['memory', '长期记忆', BookOpen],
  ['album', '相簿', Image],
  ['settings', '设置', Settings2],
] as const
function Logo() {
  return (
    <span className="logo">
      <img width="31" height="31" src="/mark.svg" alt="" />
      MyBrain
    </span>
  )
}
function Pair({ paired }: { paired: () => void }) {
  const [error, setError] = useState(''),
    [code, setCode] = useState(''),
    [busy, setBusy] = useState(false)
  return (
    <div className="login">
      <form
        className="panel"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setError('')
          try {
            const r = await fetch('/api/pair', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code }),
            })
            if (r.ok) paired()
            else setError((await r.json()).message)
          } catch {
            setError('无法连接工作台，请重试。')
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="split">
          <Logo />
          <ThemeToggle />
        </div>
        <h1>登录你的工作台</h1>
        <LoginPasskey busy={busy} setBusy={setBusy} paired={paired} onError={setError} />
        <p className="muted">
          在常开主机上运行 <code>pnpm pair</code>，输入 10 分钟内有效的一次性配对码。
        </p>
        <input
          className="field"
          disabled={busy}
          value={code}
          placeholder="12 位配对码"
          aria-label="配对码"
          required
          autoComplete="one-time-code"
          onChange={(e) => setCode(e.target.value)}
        />
        {error && (
          <p role="alert" className="danger">
            {error}
          </p>
        )}
        <button disabled={busy} className="btn">
          <ShieldCheck size={17} /> 配对此设备
        </button>
      </form>
    </div>
  )
}
function navPath() {
  return location.hash.substring(1) || 'today'
}
// The callback is on 127.0.0.1, which does not share localhost's cookie.
// Remove the single-use handoff before rendering and finalize on this origin.
const loginTicket = location.hash.match(/^#settings\/connection\/([\w-]{43})$/)?.[1]
if (loginTicket) history.replaceState(null, '', '/#settings/connection')
else if (location.search) history.replaceState(null, '', '/' + location.hash)
function App() {
  const finishing = useRef(loginTicket)
  const [route, routeTo] = useState(navPath)
  const [data, load] = useState<AppData | null>(null),
    [state, setState] = useState('loading')
  const [toast, say] = useState(''),
    [pet, expr] = useState('idle')
  const [modal, setModal] = useState<Popup | null>(null)
  const [mobile, show] = useState(false)
  const [overview, showOverview] = useState(false)
  const [focusedFollowup, focus] = useState<string>()
  function focusFollowup(card?: Followup) {
    focus(card?.id)
    if (card) {
      open(null)
      go(card.scope === 'today' ? 'today' : 'projects/' + card.projectId)
    }
  }
  function open(next: Popup | null) {
    showOverview(false)
    setModal(next)
  }
  const [collapsed, collapse] = useState(false)
  const toastTimer = useRef(0),
    petTimer = useRef(0),
    seq = useRef(0)
  function notify(message: string) {
    say(message)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => say(''), 3200)
  }
  function express(mood: string) {
    expr(mood)
    clearTimeout(petTimer.current)
    petTimer.current = window.setTimeout(() => expr('idle'), 5000)
  }
  async function refresh() {
    const n = ++seq.current
    const result = await api<AppData>('/today')
    if (n === seq.current) {
      result.followups ??= []
      result.followedRuns ??= []
      result.followupProjects ??= []
      result.followupMuted ??= []
      result.preferences ??= []
      result.repairPolicies ??= []
      result.repairs ??= []
      load(result)
      setState('ready')
    }
  }
  async function save(path: string, body: unknown, message?: string) {
    try {
      await api(path, body)
      await refresh()
      if (message) notify(message)
      return true
    } catch (e) {
      notify((e as Error).message)
      return false
    }
  }
  useEffect(() => {
    const logout = () => {
      seq.current++
      load(null)
      open(null)
      setState('pair')
    }
    const change = () => {
      routeTo(navPath())
      open(null)
      show(false)
      showOverview(false)
      window.scrollTo(0, 0)
    }
    const hotkey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        open({ type: 'search' })
      }
      if (e.key === 'Escape') {
        show(false)
        showOverview(false)
      }
    }
    window.addEventListener('expired', logout)
    window.addEventListener('hashchange', change)
    window.addEventListener('keydown', hotkey)
    return () => {
      window.removeEventListener('expired', logout)
      window.removeEventListener('hashchange', change)
      window.removeEventListener('keydown', hotkey)
    }
  }, [])
  useEffect(() => {
    async function initialize() {
      const ticket = finishing.current
      if (ticket) {
        finishing.current = undefined
        try {
          await api('/agent-auth/finish', { ticket })
          notify('已连接 ChatGPT 订阅')
        } catch (err) {
          notify((err as Error).message)
        }
      }
      await refresh()
    }
    void initialize().catch(() => setState((s) => (s === 'pair' ? s : 'offline')))
    const sync = () => {
      if (!document.hidden && state === 'ready') void refresh().catch(() => {})
    }
    const timer = setInterval(sync, 15000)
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [state === 'ready'])
  useEffect(() => {
    if (route.split('/')[0] !== 'today') return
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    function fit() {
      if (!viewport || viewport.scale !== 1) return
      root.style.setProperty('--screen-height', viewport.height + 'px')
      root.classList.toggle('compact-chat', viewport.height < 520)
    }
    fit()
    viewport.addEventListener('resize', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      root.style.removeProperty('--screen-height')
      root.classList.remove('compact-chat')
    }
  }, [route])
  if (state === 'pair') return <Pair paired={() => void refresh()} />
  if (!data)
    return (
      <div className="login">
        <div className="load">
          <Logo />
          {state === 'offline' ? (
            <>
              <p>工作台暂时离线，请检查私网连接。</p>
              <button className="btn" onClick={() => location.reload()}>
                重新连接
              </button>
            </>
          ) : loginTicket && state === 'loading' ? (
            '正在验证 ChatGPT 授权…'
          ) : (
            '正在连接…'
          )}
        </div>
      </div>
    )
  const [page, part] = route.split('/')
  const pid = page === 'projects' ? part : undefined
  const project = data.projects.find((p) => p.id === pid)
  const count = data.issues.filter((i) => i.status !== 'done').length
  const pending = data.runs.filter(
    (r) => ['review', 'approval', 'proposed'].includes(r.status) && !data.followedRuns.includes(r.id),
  ).length
  const titles: Record<string, string> = Object.fromEntries(pages.map(([key, name]) => [key, name]))
  const shared = { data, refresh, notify }
  const groups = Object.groupBy(data.projects, (p) => p.groupName || '未分组')
  const isToday = page === 'today'
  return (
    <Context.Provider value={{ ...shared, open, save, mood: pet, express, focusedFollowup, focusFollowup }}>
      <div className={'shell' + (collapsed ? ' collapsed' : '') + (mobile ? ' opened' : '')}>
        {mobile && <button className="veil" onClick={() => show(false)} aria-label="关闭导航" />}
        <aside>
          <div className="brand">
            <a href="#today">
              <Logo />
            </a>
            <button className="icon desktop" title="收起侧栏" onClick={() => collapse(true)}>
              <PanelLeftClose />
            </button>
            <button className="icon mobile" onClick={() => show(false)}>
              <X />
            </button>
          </div>
          <nav>
            {pages.slice(0, 6).map(([key, name, Icon]) => (
              <a
                key={key}
                href={'#' + key}
                onClick={() => show(false)}
                className={page === key ? 'active' : ''}
              >
                <Icon />
                {name}
                {key === 'issues' && count > 0 && <small>{count}</small>}
                {key === 'runs' && pending > 0 && <small>{pending}</small>}
              </a>
            ))}
          </nav>
          <div className="sideProjects">
            <div>
              项目分组
              <button
                className="icon"
                title="新建项目"
                onClick={() => {
                  show(false)
                  open({ type: 'project' })
                }}
              >
                <Plus />
              </button>
            </div>
            {Object.entries(groups).map(([name, projects]) => (
              <details key={name} open className="sideGroup">
                <summary>
                  <ChevronRight size={14} />
                  <span>{name}</span>
                  <small>{projects!.length}</small>
                </summary>
                {projects!.map((p) => (
                  <a className={p.id === pid ? 'active' : ''} href={'#projects/' + p.id} key={p.id}>
                    <i className="dot" style={{ background: p.color }} />
                    <span>{p.name}</span>
                  </a>
                ))}
              </details>
            ))}
            {!data.projects.length && (
              <button className="addSide" onClick={() => open({ type: 'project' })}>
                <Plus size={15} /> 添加项目
              </button>
            )}
          </div>
          <div className="bottom">
            <section className="sideSettings">
              <a className={page === 'settings' ? 'active' : ''} href="#settings">
                <Settings2 />
                设置
              </a>
              <ThemeToggle />
            </section>
            <div>
              <span className="avatar">
                <UserRound size={17} />
              </span>
              <span>
                <b>我的工作台</b>
                <small>
                  <i className="dot" />
                  {data.connected ? 'ChatGPT 已连接' : '本地模式'}
                </small>
              </span>
              <button
                aria-label="退出设备"
                title="退出设备"
                className="icon"
                onClick={async () => {
                  await fetch('/api/logout', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                  })
                  location.reload()
                }}
              >
                <LogOut />
              </button>
            </div>
          </div>
        </aside>
        <main className={isToday ? 'todayMain' : ''}>
          <header>
            <div className="crumb">
              {collapsed && (
                <button className="icon desktop" onClick={() => collapse(false)}>
                  <PanelLeftOpen />
                </button>
              )}
              <button className="icon mobile" aria-label="打开导航" onClick={() => show(true)}>
                <Menu />
              </button>
              <b>{titles[page] || '今日'}</b>
              {project && (
                <>
                  <em>/</em>
                  <b>{project.name}</b>
                </>
              )}
            </div>
            <div className="actions">
              <button className="search" onClick={() => open({ type: 'search' })} aria-label="搜索">
                <Search size={16} />
                <span className="desktop">搜索工作台</span>
                <kbd className="desktop">⌘ K</kbd>
              </button>
              <button className="icon bell" aria-label="提醒" onClick={() => open({ type: 'notices' })}>
                <Bell />
                {(pending > 0 ||
                  data.suggestions.length > 0 ||
                  data.followups.some((c) => c.delivery !== 'today')) && <i />}
              </button>
              {isToday ? (
                <button
                  className="btn openOverview"
                  aria-label="今日概览"
                  aria-expanded={overview}
                  onClick={() => showOverview(true)}
                >
                  <PanelRightOpen size={17} />
                  今日概览
                </button>
              ) : (
                <button className="btn primary" onClick={() => open({ type: 'new', pid })}>
                  <Plus size={17} />
                  新建
                </button>
              )}
            </div>
          </header>
          <div className="content">
            {!['today', 'projects'].includes(page) && <h1 className="pageTitle">{titles[page]}</h1>}
            {page === 'projects' ? (
              project ? (
                <ProjectPage key={project.id} p={project} />
              ) : (
                <Projects />
              )
            ) : page === 'issues' ? (
              <Tasks />
            ) : page === 'runs' ? (
              <Runs />
            ) : page === 'memory' ? (
              <MemoryPage />
            ) : page === 'settings' ? (
              <SettingsPage {...shared} />
            ) : page === 'album' ? (
              <AlbumPage {...shared} />
            ) : (
              <Today overview={overview} close={() => showOverview(false)} />
            )}
          </div>
        </main>
      </div>
      {modal && <Popups key={modal.type + (modal.id || '')} popup={modal} toast={toast} />}
      {toast && !modal && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </Context.Provider>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {})
