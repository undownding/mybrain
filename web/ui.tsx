export function url(path: string) {
  return '/api/work' + path
}
export async function api<T = unknown>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url(path), {
    signal,
    ...(body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (res.status === 401) window.dispatchEvent(new Event('expired'))
  const result = await res.json()
  if (!res.ok) throw Error(result.message || result.error || '操作失败')
  return result
}
