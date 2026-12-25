import { useEffect, useState, type ReactNode } from 'react'
import { Fingerprint, KeyRound, Pencil, Trash2 } from 'lucide-react'
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import './passkeys.css'

type Key = {
  id: string
  name: string
  rpID: string
  createdAt: number
  lastUsedAt: number | null
  current: number
}
type Mode = { id: string; action: 'rename' | 'delete' }
const ipAddress = location.hostname === '127.0.0.1'
const supported = !ipAddress && window.isSecureContext && browserSupportsWebAuthn()

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    '/api/passkeys' + path,
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  if (res.status === 401 && !path.startsWith('/login')) window.dispatchEvent(new Event('expired'))
  const result = await res.json()
  if (!res.ok) throw Error(result.message || '验证失败，请重试。')
  return result
}

function describe(e: unknown) {
  if (!(e instanceof Error)) return '验证未完成，请重试。'
  if (e.name === 'InvalidStateError')
    return '此验证器上已有 MyBrain 通行密钥。可以使用其他设备或密码管理器。'
  if (e.name === 'NotAllowedError' || e.name === 'AbortError')
    return '验证已取消、超时或未找到可用的通行密钥。'
  if (e.name === 'SecurityError') return '当前地址不支持创建通行密钥，请使用 localhost 或 HTTPS 域名。'
  if (e.name === 'NotSupportedError') return '当前设备无法创建通行密钥，请检查系统锁屏或选择其他验证器。'
  if (e.name === 'TypeError') return '无法连接工作台，请检查网络后重试。'
  return e.message
}

function PasskeyAccess({ children }: { children: ReactNode }) {
  // Only loopback can be an alternate entry point. Keep the HTTPS path
  // ready for a user gesture without an extra configuration request.
  const local = location.protocol === 'http:'
  const [config, setConfig] = useState<{ origin: string | null } | null>()
  useEffect(() => {
    if (local) void request<{ origin: string | null }>('/config').then(setConfig, () => setConfig(null))
  }, [local])
  if (local && config === undefined) return null
  if (config === null) return <p className="keyHint">无法读取 Passkey 设置，请刷新重试。</p>
  if (config?.origin)
    return (
      <p className="keyHint">
        请前往 <a href={config.origin + '/#settings/security'}>{new URL(config.origin).host}</a> 创建或使用
        Passkey。首次访问该域名请用配对码登录。
      </p>
    )
  if (ipAddress)
    return (
      <p className="keyHint">
        使用 Passkey 请前往{' '}
        <a href={'http://localhost:' + location.port + location.hash}>localhost 工作台</a>
        。两个地址登录状态独立，首次访问请使用配对码。
      </p>
    )
  if (!supported) return <p className="keyHint">此浏览器或当前地址不支持 Passkey，请使用配对码。</p>
  return children
}

export function LoginPasskey({
  paired,
  busy,
  setBusy,
  onError,
}: {
  paired: () => void
  busy: boolean
  setBusy: (busy: boolean) => void
  onError: (error: string) => void
}) {
  const [verifying, setVerifying] = useState(false)
  async function login() {
    setBusy(true)
    setVerifying(true)
    onError('')
    try {
      const optionsJSON = await request<PublicKeyCredentialRequestOptionsJSON>('/login/options', {})
      const result = await startAuthentication({ optionsJSON })
      await request('/login/verify', result)
      paired()
    } catch (e) {
      onError(describe(e))
    } finally {
      setBusy(false)
      setVerifying(false)
    }
  }
  return (
    <PasskeyAccess>
      <button type="button" className="btn primary" disabled={busy} onClick={login}>
        <Fingerprint size={18} />
        {verifying ? '正在验证…' : '使用 Passkey 登录'}
      </button>
      <div className="pairDivider">或使用配对码</div>
    </PasskeyAccess>
  )
}

const date = (at: number) =>
  new Date(at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
export function Passkeys({ notify }: { notify: (text: string) => void }) {
  const [keys, load] = useState<Key[]>()
  const [name, setName] = useState('')
  const [mode, edit] = useState<Mode>()
  const [rename, type] = useState('')
  const [busy, working] = useState(false)
  const [error, setError] = useState('')
  async function refresh() {
    load((await request<{ keys: Key[] }>('')).keys)
  }
  useEffect(() => {
    void refresh().catch((e) => setError(describe(e)))
  }, [])
  async function perform(action: () => Promise<string | undefined>) {
    if (busy) return
    working(true)
    setError('')
    try {
      const message = await action()
      if (message) {
        edit(undefined)
        notify(message)
        await refresh()
      }
    } catch (e) {
      setError(describe(e))
    } finally {
      working(false)
    }
  }
  async function create() {
    const optionsJSON = await request<PublicKeyCredentialCreationOptionsJSON>('/register/options', {
      name: name.trim(),
    })
    const result = await startRegistration({ optionsJSON })
    await request('/register/verify', result)
    setName('')
    return '已添加通行密钥'
  }
  async function remove(id: string) {
    const result = await request<{ signedOut: boolean }>('/delete', { id, confirmed: true })
    if (result.signedOut) {
      location.reload()
      return
    }
    return '已撤销通行密钥及关联登录'
  }
  return (
    <>
      <section className="panel keyPanel">
        <h3>
          <Fingerprint />
          通行密钥 · Passkey
        </h3>
        <p>用指纹、面容或设备 PIN 登录整个工作台。所有项目共用登录方式。</p>
        <PasskeyAccess>
          <form
            className="keyForm"
            onSubmit={(e) => {
              e.preventDefault()
              void perform(create)
            }}
          >
            <label>
              通行密钥名称
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                required
                placeholder="例如，个人笔记本"
                autoComplete="off"
              />
            </label>
            <button className="btn primary" disabled={busy || !name.trim()}>
              <Fingerprint size={16} />
              创建 Passkey
            </button>
          </form>
          <p>
            当前域名为 <code>{location.hostname}</code>。请用创建时的域名登录。
          </p>
        </PasskeyAccess>
        <p>
          需要恢复访问时可在主机上运行 <code>pnpm pair</code>。
        </p>
        {error && (
          <p className="danger" role="alert">
            {error}
          </p>
        )}
      </section>
      <section className="panel keyPanel">
        <h3>
          <KeyRound />
          已登记的通行密钥 {keys && <small>{keys.length}</small>}
        </h3>
        {!keys ? (
          <p>正在读取…</p>
        ) : !keys.length ? (
          <p>尚未登记。创建后，下次可以直接使用 Passkey 登录。</p>
        ) : (
          keys.map((k) => (
            <div className="keyEntry" key={k.id}>
              <div className="keyInfo">
                <div>
                  <b>{k.name}</b>
                  {!!k.current && <span>本次登录</span>}
                  <p>
                    {k.rpID} · 创建于 {date(k.createdAt)}
                  </p>
                  <p>{k.lastUsedAt ? '上次使用 ' + date(k.lastUsedAt) : '尚未用于登录'}</p>
                </div>
                {mode?.id !== k.id && (
                  <div className="keyControls">
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() => {
                        edit({ action: 'rename', id: k.id })
                        type(k.name)
                      }}
                    >
                      <Pencil size={14} />
                      重命名
                    </button>
                    <button
                      className="btn ext-danger"
                      disabled={busy}
                      onClick={() => edit({ action: 'delete', id: k.id })}
                    >
                      <Trash2 size={14} />
                      删除
                    </button>
                  </div>
                )}
              </div>
              {mode?.id === k.id &&
                (mode.action === 'rename' ? (
                  <form
                    className="keyForm"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void perform(async () => {
                        await request('/rename', { id: k.id, name: rename.trim() })
                        return '名称已更新'
                      })
                    }}
                  >
                    <label>
                      新名称
                      <input
                        autoFocus
                        value={rename}
                        onChange={(e) => type(e.target.value)}
                        maxLength={64}
                        required
                        autoComplete="off"
                      />
                    </label>
                    <div className="keyControls">
                      <button type="button" className="btn" disabled={busy} onClick={() => edit(undefined)}>
                        取消
                      </button>
                      <button
                        className="btn primary"
                        disabled={busy || !rename.trim() || rename.trim() === k.name}
                      >
                        保存名称
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="revokeKey">
                    <p>
                      删除后，使用这把密钥的登录会话将立即失效。{k.current ? '当前设备也会退出。' : ''}
                      {keys.length === 1 ? '这是最后一把密钥，之后可通过配对码登录。' : ''}
                      设备密码管理器中的记录需另行删除。
                    </p>
                    <div className="keyControls">
                      <button className="btn" disabled={busy} onClick={() => edit(undefined)}>
                        取消
                      </button>
                      <button
                        className="btn ext-danger"
                        disabled={busy}
                        onClick={() => void perform(() => remove(k.id))}
                      >
                        确认删除
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          ))
        )}
      </section>
    </>
  )
}
