const cacheName = 'mybrain-shell-1'
self.addEventListener('install', (e) =>
  e.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(['/', '/mark.svg', '/icon-192.png']))
      .then(() => self.skipWaiting()),
  ),
)
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (
    e.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    !(/^\/assets\/[\w.-]+\.(js|css)$/.test(url.pathname) || url.pathname === '/')
  )
    return
  e.respondWith(
    (async () => {
      const cache = await caches.open(cacheName)
      try {
        const res = await fetch(e.request)
        if (res.ok) await cache.put(url.pathname, res.clone())
        return res
      } catch {
        return (await cache.match(url.pathname)) || Response.error()
      }
    })(),
  )
})
self.addEventListener('push', (e) => {
  let data = {}
  try {
    data = e.data.json()
  } catch {}
  e.waitUntil(
    self.registration.showNotification('MyBrain', {
      icon: '/icon-192.png',
      body:
        data?.kind === 'reminder'
          ? '有一条提醒到时间了，打开工作台查看。'
          : '今日有待确认事项，打开工作台查看。',
      tag: data?.tag || 'mybrain',
      data: '/#today',
    }),
  )
})
self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(self.clients.openWindow('/#today'))
})
