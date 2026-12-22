/** Aviso do sistema, para quando a aba está aberta mas escondida. Sem suporte, o som e a tela bastam. */
export async function askNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission()
}

export function notify(title: string, body: string) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return
  try {
    new Notification(title, { body, icon: '/icons/icon-192.png' })
  } catch {
    // O Chrome do Android só aceita avisos vindos de service worker, que ficou fora do MVP.
  }
}
