// Só notificações. Não guarda páginas: o app sempre vem da internet, na versão mais nova.
// Sem isto, quem já usa o app só receberia a versão nova na segunda vez que o abrisse.
self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('push', (event) => {
  const { title, body, url, tag } = event.data.json()
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const open = windows.some((w) => w.visibilityState === 'visible')
      // Com o app na tela, o som e a lista já avisam. O Safari exige mostrar sempre, senão corta as notificações.
      const safari = /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent)
      if (open && !safari) return
      // Desligada ou fora da conta com o aviso a caminho.
      if (!safari && !(await self.registration.pushManager.getSubscription())) return
      // renotify: o segundo "Acabou" do mesmo pedido troca o primeiro e avisa de novo.
      await self.registration.showNotification(title, { body, tag, renotify: true, icon: '/icons/icon-192.png', data: { url } })
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      await (open ? open.focus() : self.clients.openWindow(event.notification.data.url))
    })(),
  )
})
