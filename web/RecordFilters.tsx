import { Search } from 'lucide-react'
import { useUI } from './common'

export function RecordSearch({
  label,
  query,
  change,
}: {
  label: string
  query: string
  change: (value: string) => void
}) {
  return (
    <label className="recordSearch">
      <Search size={16} />
      <input
        type="search"
        className="field"
        placeholder={label + '…'}
        aria-label={label}
        value={query}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  )
}

export function ProjectFilter({ value, select }: { value: string; select: (value: string) => void }) {
  const { data } = useUI()
  return (
    <select className="field" value={value} aria-label="筛选项目" onChange={(e) => select(e.target.value)}>
      <option value="">所有项目</option>
      {data.projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  )
}
