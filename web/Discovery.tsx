import { lazy, Suspense, useState } from 'react'
import { createPortal } from 'react-dom'
import { ScanSearch } from 'lucide-react'
import './discovery.css'

const DiscoveryDialog = lazy(() => import('./DiscoveryDialog'))

export function DiscoveryButton({ prominent = false }: { prominent?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={'btn discoveryTrigger' + (prominent ? ' primary' : '')}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <ScanSearch size={16} />从 Codex 发现
      </button>
      {open &&
        createPortal(
          <Suspense
            fallback={
              <div className="toast" role="status">
                正在打开项目预览…
              </div>
            }
          >
            <DiscoveryDialog close={() => setOpen(false)} />
          </Suspense>,
          document.body,
        )}
    </>
  )
}
