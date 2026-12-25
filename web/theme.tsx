import { useSyncExternalStore } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import './theme.css'

const options = [
  ['system', '跟随系统', Monitor],
  ['light', '浅色', Sun],
  ['dark', '深色', Moon],
] as const
type Preference = (typeof options)[number][0]
const storageKey = 'mybrain.theme'
const system = window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()

function read(): Preference {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // Private browsing can block storage. Keep the choice for this page.
  }
  return 'system'
}

let preference = read()
const current = () => (preference === 'system' ? (system.matches ? 'dark' : 'light') : preference)
function apply() {
  const theme = current()
  document.documentElement.dataset.theme = theme
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'dark' ? '#10141e' : '#f7f9fc')
  for (const listener of listeners) listener()
}
function choose(next: Preference) {
  preference = next
  try {
    localStorage.setItem(storageKey, next)
  } catch {
    // The selector still works for the active session.
  }
  apply()
}
function subscribe(callback: () => void) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}
system.addEventListener('change', apply)
window.addEventListener('storage', (event) => {
  if (event.key === storageKey || event.key === null) {
    preference = read()
    apply()
  }
})
apply()

export function ThemeToggle() {
  const dark = useSyncExternalStore(subscribe, current) === 'dark'
  const label = dark ? '切换到浅色模式' : '切换到深色模式'
  return (
    <button
      type="button"
      className="icon"
      title={label}
      aria-label={label}
      onClick={() => choose(dark ? 'light' : 'dark')}
    >
      {dark ? <Sun /> : <Moon />}
    </button>
  )
}

export function ThemePicker() {
  const selected = useSyncExternalStore(subscribe, () => preference)
  return (
    <section className="panel themePicker">
      <div>
        <h3>外观</h3>
        <p>仅在此设备的浏览器中保存。</p>
      </div>
      <div className="seg" role="group" aria-label="外观模式">
        {options.map(([id, label, Icon]) => (
          <button
            type="button"
            key={id}
            className={id === selected ? 'on' : ''}
            aria-pressed={id === selected}
            onClick={() => choose(id)}
          >
            <Icon />
            {label}
          </button>
        ))}
      </div>
    </section>
  )
}
