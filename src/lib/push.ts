import { useEffect, useState } from 'react'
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

/** Ligar e desligar, um de cada vez: juntos, criam duas inscrições ou cancelam a da conta que acabou de entrar. */
let queue = Promise.resolve()
function next(action: () => Promise<void>) {
  const done = queue.then(action)
  queue = done.catch(() => {})
  return done
}

/** Quantas vezes já se mandou desligar: quem começou a ligar antes disso para no meio. */
let stops = 0

async function link(before: number, late: () => boolean) {
  const stopIfOff = () => {
    if (late() || stops !== before) throw new Error('A notificação foi desligada enquanto ligava.')
  }
  const key = await api.pushKey()
  await navigator.serviceWorker.register('/sw.js')
  const { pushManager } = await navigator.serviceWorker.ready
  let subscription = await pushManager.getSubscription()
  // Banco recriado tem outra chave: a inscrição antiga nunca mais receberia nada.
  if (subscription && keyOf(subscription) !== key) {
    await subscription.unsubscribe()
    subscription = null
  }
  stopIfOff()
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((error) => {
    console.error(error)
    throw new Error('O navegador não conseguiu. Confira a internet e tente de novo.')
  })
  stopIfOff()
  const { endpoint, keys } = subscription.toJSON()
  await api.savePush({ endpoint: endpoint!, p256dh: keys!.p256dh, auth: keys!.auth })
  // Desligada com a gravação em trânsito: quem desligou já não acha a inscrição para apagar.
  if (stops !== before) await api.removePush(endpoint!).catch(console.error)
  stopIfOff()
}

/** O navegador pode nunca responder, e o botão e a fila ficariam presos. */
const tooLong = () =>
  new Promise<never>((_, fail) => setTimeout(() => fail(new Error('O navegador demorou demais. Recarregue a página e tente de novo.')), 60_000))

async function cancel() {
  if (!('serviceWorker' in navigator)) return
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration) return
  // Os avisos que já chegaram mostram pedidos desta conta. Sem esperar: falhar aqui não pode impedir o cancelamento.
  void (async () => (await registration.getNotifications?.())?.forEach((notice) => notice.close()))().catch(console.error)
  const subscription = await registration.pushManager?.getSubscription()
  if (!subscription) return
  // No servidor também: se o app fechar antes de o navegador terminar, os avisos param do mesmo jeito.
  const results = await Promise.allSettled([subscription.unsubscribe(), api.removePush(subscription.endpoint)])
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
  failures.forEach((error) => console.error(error))
  // Um dos dois já basta para os avisos pararem.
  if (failures.length === 2) throw failures[0]
}

/** Sem conta aberta, este aparelho para de receber os avisos dela. */
export function disconnectPush() {
  stops++
  // Já, fora da fila: um ligar preso na rede ruim não pode segurar o Sair.
  const now = cancel()
  // De novo na fila: o ligar em andamento pode ter acabado de criar uma inscrição. A conta seguinte só liga depois disto.
  let late = false
  const again = () => now.catch(() => {}).then(() => (late ? undefined : cancel()))
  next(() => Promise.race([again(), tooLong()]).finally(() => (late = true))).catch(console.error)
  return now
}

export function usePush() {
  const [state, setState] = useState(check)
  const [busy, setBusy] = useState(false)

  async function run(action: () => Promise<PushState>) {
    setBusy(true)
    try {
      const next = await action()
      setState(next)
      return next
    } finally {
      setBusy(false)
    }
  }
  const turnOn = async () => {
    const before = stops
    let late = false
    // O limite fica dentro da fila: a próxima tentativa não espera por um navegador que travou.
    await next(() => Promise.race([link(before, () => late), tooLong()]).finally(() => (late = true)))
    return 'ligada' as const
  }

  useEffect(() => {
    const ready = () => check() === 'desligada' && Notification.permission === 'granted' && !localStorage.getItem(OFF)
    // Já permitido antes: religa sozinho, e na conta que está aberta agora.
    // Confirma de novo toda vez: o navegador ou o servidor pode ter perdido a inscrição, e o topo só diz ligada com a resposta do servidor.
    let checking = false
    let again = false
    let closed = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      clearTimeout(retry)
      if (!ready()) return setState(check())
      // Uma conferência por vez.
      if (checking) return void (again = true)
      checking = true
      again = false
      let failed = false
      try {
        await turnOn()
      } catch (error) {
        console.error(error)
        failed = true
      }
      checking = false
      // Pode ter sido desligada ou bloqueada enquanto o servidor respondia.
      setState(!failed && ready() ? 'ligada' : check())
      // A internet pode ter voltado no meio da conferência que falhou.
      if (closed || !failed) return
      if (again) await refresh()
      // A gravação pode ter chegado e só a resposta se perdido: não fica "desligada" até alguém voltar para a tela.
      else retry = setTimeout(() => void refresh(), 30_000)
    }
    setBusy(true)
    // Só a abertura mostra "aguarde": na volta, o botão continua livre para desligar.
    void refresh().finally(() => setBusy(false))
    // Na volta: a abertura pode ter falhado sem internet, e a permissão pode ter mudado nas configurações.
    const onVisible = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', onVisible)
    addEventListener('online', onVisible)
    return () => {
      closed = true
      clearTimeout(retry)
      document.removeEventListener('visibilitychange', onVisible)
      removeEventListener('online', onVisible)
    }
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
