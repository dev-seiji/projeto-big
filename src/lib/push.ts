import { useEffect, useRef, useState } from 'react'
import { api } from './api'

export type PushState = 'ligada' | 'desligada' | 'bloqueada' | 'instalar' | 'sem-suporte'

/** Quem desligou de propósito não é religado ao abrir o app. */
const OFF = 'notificacao-desligada'

function check(): PushState {
  const iphone = /iPhone|iPad/.test(navigator.userAgent)
  // No iPhone só existe pelo ícone da Tela de Início.
  if (iphone && !(navigator as { standalone?: boolean }).standalone) return 'instalar'
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    return iphone ? 'instalar' : 'sem-suporte'
  }
  return Notification.permission === 'denied' ? 'bloqueada' : 'desligada'
}

const keyOf = ({ options }: PushSubscription) =>
  btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey!))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager?.getSubscription()

/** Ligar e desligar, um de cada vez: juntos, criam duas inscrições ou cancelam a da conta que acabou de entrar. */
let queue = Promise.resolve()
function next(action: () => Promise<void>) {
  const done = queue.then(action)
  queue = done.catch(() => {})
  return done
}

async function link() {
  const key = await api.pushKey()
  await navigator.serviceWorker.register('/sw.js')
  const { pushManager } = await navigator.serviceWorker.ready
  let subscription = await pushManager.getSubscription()
  // Banco recriado tem outra chave: a inscrição antiga nunca mais receberia nada.
  if (subscription && keyOf(subscription) !== key) {
    await subscription.unsubscribe()
    subscription = null
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((error) => {
    console.error(error)
    throw new Error('O navegador não conseguiu. Confira a internet e tente de novo.')
  })
  const { endpoint, keys } = subscription.toJSON()
  await api.savePush({ endpoint: endpoint!, p256dh: keys!.p256dh, auth: keys!.auth })
}

/** O navegador pode nunca responder, e o botão ficaria preso. */
const tooLong = () =>
  new Promise<never>((_, fail) => setTimeout(() => fail(new Error('O navegador demorou demais. Recarregue a página e tente de novo.')), 60_000))

/** Sem conta aberta, este aparelho para de receber os avisos dela. */
export const disconnectPush = () =>
  next(async () => {
    if (!('serviceWorker' in navigator)) return
    const subscription = await current()
    if (!subscription) return
    // No servidor também: se o app fechar antes de o navegador terminar, os avisos param do mesmo jeito.
    await Promise.all([subscription.unsubscribe(), api.removePush(subscription.endpoint).catch(console.error)])
  })

export function usePush() {
  const [state, setState] = useState(check)
  const [busy, setBusy] = useState(false)
  const on = useRef(false)

  async function run(action: () => Promise<PushState>) {
    setBusy(true)
    try {
      const next = await action()
      on.current = next === 'ligada'
      setState(next)
      return next
    } finally {
      setBusy(false)
    }
  }
  const turnOn = async () => (await Promise.race([next(link), tooLong()]), 'ligada' as const)

  useEffect(() => {
    const ready = () => check() === 'desligada' && Notification.permission === 'granted' && !localStorage.getItem(OFF)
    // Já permitido antes: religa sozinho, e na conta que está aberta agora.
    const refresh = async () => {
      if (!ready()) return void run(async () => check())
      // O navegador pode cancelar a inscrição sozinho: o topo não pode continuar dizendo que está ligada.
      if (on.current && (await current())) return
      // Pode ter sido desligada enquanto o navegador respondia.
      if (!ready()) return
      on.current = false
      setState('desligada')
      await run(turnOn)
    }
    refresh().catch(console.error)
    // Na volta: a abertura pode ter falhado sem internet, e a permissão pode ter mudado nas configurações.
    const onVisible = () => document.visibilityState === 'visible' && refresh().catch(console.error)
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  /** Devolve como ficou. Só pode ser chamada por um toque: o iPhone recusa o pedido de permissão fora dele. */
  const toggle = () =>
    run(async () => {
      if (state === 'ligada') {
        localStorage.setItem(OFF, '1')
        await Promise.race([disconnectPush(), tooLong()])
        return 'desligada'
      }
      if (state !== 'desligada') return check()
      if ((await Notification.requestPermission()) !== 'granted') return check()
      localStorage.removeItem(OFF)
      return turnOn()
    })

  return { state, busy, toggle }
}
