// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from './api'
import { disconnectPush, usePush } from './push'

vi.mock('./api', () => ({ api: { pushKey: vi.fn(async () => 'Y2hhdmU'), savePush: vi.fn(async () => {}), removePush: vi.fn(async () => {}) } }))

let push: ReturnType<typeof usePush>
let root: Root
let subscription: object | null
const pushManager = { getSubscription: vi.fn(async () => subscription), subscribe: vi.fn(async () => (subscription = device)) }
const back = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')))
const getNotifications = vi.fn(async () => [] as { close: () => void }[])
const device = {
  endpoint: 'https://fcm.googleapis.com/x',
  options: { applicationServerKey: new TextEncoder().encode('chave').buffer },
  toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } }),
  unsubscribe: async () => ((subscription = null), true),
}
const permission = { permission: 'default', requestPermission: vi.fn(async () => (permission.permission = 'granted')) }

async function open() {
  await act(async () => root.render(createElement(() => ((push = usePush()), null))))
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  subscription = null
  permission.permission = 'default'
  const registration = { pushManager, getNotifications }
  vi.stubGlobal('Notification', permission)
  vi.stubGlobal('PushManager', class {})
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register: vi.fn(), ready: Promise.resolve(registration), getRegistration: async () => registration },
  })
  root = createRoot(document.createElement('div'))
})
afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

test('liga só depois do toque e da permissão, e grava o aparelho', async () => {
  await open()
  expect(push.state).toBe('desligada')
  expect(permission.requestPermission).not.toHaveBeenCalled()
  await act(() => push.toggle())
  expect(push.state).toBe('ligada')
  expect(pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: 'Y2hhdmU' })
  expect(api.savePush).toHaveBeenCalledWith({ endpoint: 'https://fcm.googleapis.com/x', p256dh: 'p', auth: 'a' })
})

test('já permitida: religa ao abrir; desligada de propósito: continua desligada', async () => {
  permission.permission = 'granted'
  await open()
  expect(push.state).toBe('ligada')
  await act(() => push.toggle())
  expect(push.state).toBe('desligada')
  expect(subscription).toBeNull()

  act(() => root.unmount())
  root = createRoot(document.createElement('div'))
  await open()
  expect(push.state).toBe('desligada')
})

test('permissão negada, ou falha ao gravar, nunca aparece como ligada', async () => {
  await open()
  permission.requestPermission.mockImplementationOnce(async () => (permission.permission = 'denied'))
  await act(() => push.toggle())
  expect(push.state).toBe('bloqueada')

  act(() => root.unmount())
  root = createRoot(document.createElement('div'))
  permission.permission = 'default'
  await open()
  vi.mocked(api.savePush).mockRejectedValueOnce(new Error('Sem conexão'))
  let failure = ''
  await act(() => push.toggle().catch((e: Error) => void (failure = e.message)))
  expect(failure).toBe('Sem conexão')
  expect(push.state).toBe('desligada')
  expect(push.busy).toBe(false)
})

test('abriu sem internet: religa ao voltar para o app; permissão tirada nas configurações: mostra', async () => {
  permission.permission = 'granted'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.pushKey).mockRejectedValueOnce(new Error('Sem conexão'))
  await open()
  expect(push.state).toBe('desligada')
  await back()
  expect(push.state).toBe('ligada')
  permission.permission = 'denied'
  await back()
  expect(push.state).toBe('bloqueada')
})

test('o navegador cancelou a inscrição com o app aberto: ao voltar, liga de novo', async () => {
  permission.permission = 'granted'
  await open()
  subscription = null
  // Sem internet para religar, o topo não pode continuar dizendo que está ligada.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.pushKey).mockRejectedValueOnce(new Error('Sem conexão'))
  await back()
  expect(push.state).toBe('desligada')
  await back()
  expect(pushManager.subscribe).toHaveBeenCalledTimes(2)
  expect(push.state).toBe('ligada')
})

test('ao voltar, grava a mesma inscrição de novo, e só diz ligada se o servidor confirmar', async () => {
  permission.permission = 'granted'
  await open()
  await back()
  expect(api.savePush).toHaveBeenCalledTimes(2)
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
  expect(push.state).toBe('ligada')

  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.savePush).mockRejectedValueOnce(new Error('Sem conexão'))
  await back()
  expect(push.state).toBe('desligada')
  await act(async () => void dispatchEvent(new Event('online')))
  expect(push.state).toBe('ligada')
  expect(api.removePush).not.toHaveBeenCalled()
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
})

test('voltas seguidas: uma conferência por vez; se ela falhar, tenta mais uma', async () => {
  permission.permission = 'granted'
  await open()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let fail = () => {}
  vi.mocked(api.savePush).mockReturnValueOnce(new Promise((_, no) => (fail = () => no(new Error('Sem conexão')))))
  for (let i = 0; i < 4; i++) await back()
  // Conferindo na volta, o botão continua livre para desligar.
  expect(push.busy).toBe(false)
  expect(api.savePush).toHaveBeenCalledTimes(2)
  await act(async () => fail())
  expect(api.savePush).toHaveBeenCalledTimes(3)
  expect(push.state).toBe('ligada')
})

test('conferência que falhou se repete sozinha após 30 s, e para quando a tela fecha', async () => {
  permission.permission = 'granted'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers()
  try {
    vi.mocked(api.savePush).mockRejectedValueOnce(new Error('Sem conexão'))
    await open()
    expect(push.state).toBe('desligada')
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(push.state).toBe('ligada')
    await act(() => vi.advanceTimersByTimeAsync(90_000))
    expect(api.savePush).toHaveBeenCalledTimes(2)

    // Falha antes de sair, e outra que só chega depois.
    let fail = () => {}
    vi.mocked(api.savePush).mockRejectedValueOnce(new Error('Sem conexão'))
    await back()
    vi.mocked(api.savePush).mockReturnValueOnce(new Promise((_, no) => (fail = () => no(new Error('Sem conexão')))))
    await back()
    act(() => root.unmount())
    fail()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(api.savePush).toHaveBeenCalledTimes(4)
  } finally {
    vi.useRealTimers()
    root = createRoot(document.createElement('div'))
  }
})

test('voltas seguidas com a conferência dando certo: não repete', async () => {
  permission.permission = 'granted'
  await open()
  let answer = () => {}
  vi.mocked(api.savePush).mockReturnValueOnce(new Promise((ok) => (answer = ok)))
  for (let i = 0; i < 4; i++) await back()
  await act(async () => answer())
  expect(api.savePush).toHaveBeenCalledTimes(2)
  expect(push.state).toBe('ligada')
})

test('desligada enquanto o servidor confirmava: continua desligada', async () => {
  permission.permission = 'granted'
  await open()
  let answer = () => {}
  vi.mocked(api.savePush).mockReturnValueOnce(new Promise((ok) => (answer = ok)))
  await back()
  await act(() => push.toggle())
  expect(push.state).toBe('desligada')
  await act(async () => answer())
  expect(push.state).toBe('desligada')
  expect(subscription).toBeNull()
})

test('sair com o ligar preso na rede: cancela na hora, e o ligar para no meio', async () => {
  permission.permission = 'granted'
  await open()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let answer = () => {}
  vi.mocked(api.pushKey).mockReturnValueOnce(new Promise((ok) => (answer = () => ok('Y2hhdmU'))))
  await back()
  await act(() => disconnectPush())
  expect(subscription).toBeNull()
  expect(api.removePush).toHaveBeenCalledTimes(1)
  await act(async () => answer())
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
  expect(api.savePush).toHaveBeenCalledTimes(1)
  expect(push.state).toBe('desligada')
})

test('sair com a gravação já em trânsito: ela é desfeita no servidor', async () => {
  permission.permission = 'granted'
  await open()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let answer = () => {}
  vi.mocked(api.savePush).mockReturnValueOnce(new Promise((ok) => (answer = ok)))
  await back()
  await act(() => disconnectPush())
  expect(api.removePush).toHaveBeenCalledTimes(1)
  await act(async () => answer())
  expect(api.removePush).toHaveBeenCalledTimes(2)
  expect(api.removePush).toHaveBeenLastCalledWith('https://fcm.googleapis.com/x')
  expect(push.state).toBe('desligada')
})

test('sair enquanto o navegador cria a inscrição: ela não é gravada e é desfeita', async () => {
  permission.permission = 'granted'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let answer = () => {}
  pushManager.subscribe.mockImplementationOnce(() => new Promise((ok) => (answer = () => ok((subscription = device)))))
  await open()
  await act(() => disconnectPush())
  await act(async () => answer())
  expect(api.savePush).not.toHaveBeenCalled()
  expect(subscription).toBeNull()
})

test('ao sair, fecha os avisos já recebidos, mesmo sem inscrição; se falhar, cancela do mesmo jeito', async () => {
  const close = vi.fn()
  getNotifications.mockResolvedValueOnce([{ close }, { close }])
  await disconnectPush()
  expect(close).toHaveBeenCalledTimes(2)

  vi.spyOn(console, 'error').mockImplementation(() => {})
  subscription = device
  getNotifications.mockRejectedValueOnce(new Error('falhou'))
  await disconnectPush()
  expect(subscription).toBeNull()
})

test('desligar tira o aparelho do servidor, e sem internet ainda cancela no navegador', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  subscription = device
  vi.mocked(api.removePush).mockRejectedValueOnce(new Error('Sem conexão'))
  await disconnectPush()
  expect(api.removePush).toHaveBeenCalledWith('https://fcm.googleapis.com/x')
  expect(subscription).toBeNull()
})

test('desligar: basta o navegador ou o servidor conseguir; se os dois falharem, continua ligada e avisa', async () => {
  permission.permission = 'granted'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  subscription = { ...device, unsubscribe: async () => Promise.reject(new Error('falhou')) }
  await open()
  await act(() => push.toggle())
  expect(push.state).toBe('desligada')

  await act(() => push.toggle())
  expect(push.state).toBe('ligada')
  vi.mocked(api.removePush).mockRejectedValueOnce(new Error('Sem conexão'))
  let failure = ''
  await act(() => push.toggle().catch((e: Error) => void (failure = e.message)))
  expect(failure).toBe('falhou')
  expect(push.state).toBe('ligada')
})

test('desligada enquanto a volta para o app ainda conferia: não religa sozinha', async () => {
  permission.permission = 'granted'
  await open()
  let answer = () => {}
  pushManager.getSubscription.mockReturnValueOnce(new Promise((ok) => (answer = () => ok(null))))
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  await act(() => push.toggle())
  await act(async () => answer())
  expect(push.state).toBe('desligada')
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
})

test('iPhone no Safari, mesmo com as peças da notificação: manda instalar; pelo ícone: deixa ligar', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  await open()
  expect(push.state).toBe('instalar')
  Object.defineProperty(navigator, 'standalone', { configurable: true, value: true })
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  expect(push.state).toBe('desligada')
  Reflect.deleteProperty(navigator, 'standalone')
  vi.restoreAllMocks()
})

test('banco com outra chave: refaz a inscrição, em vez de dizer ligada e não receber', async () => {
  permission.permission = 'granted'
  subscription = { ...device, options: { applicationServerKey: new TextEncoder().encode('velha').buffer } }
  await open()
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
  expect(push.state).toBe('ligada')
})

test('voltar para o app enquanto liga não cria uma segunda inscrição', async () => {
  permission.permission = 'granted'
  let answer = () => {}
  pushManager.subscribe.mockImplementationOnce(() => new Promise((ok) => (answer = () => ok((subscription = device)))))
  // StrictMode abre o efeito duas vezes, como o servidor de desenvolvimento.
  await act(async () => root.render(createElement(StrictMode, null, createElement(() => ((push = usePush()), null)))))
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => answer())
  expect(pushManager.subscribe).toHaveBeenCalledTimes(1)
  expect(push.state).toBe('ligada')
})

test('sair e entrar com outra conta em seguida: a inscrição fica viva', async () => {
  permission.permission = 'granted'
  // Navegador lento para cancelar: a outra conta entra antes de ele terminar.
  let canceled = () => {}
  const slow = new Promise<void>((ok) => (canceled = ok))
  subscription = { ...device, unsubscribe: async () => (await slow, (subscription = null), true) }
  const leaving = disconnectPush()
  await open()
  canceled()
  await act(() => leaving)
  await act(async () => {})
  expect(push.state).toBe('ligada')
  expect(subscription).not.toBeNull()
})

test('navegador que nunca responde: o botão volta e diz o que houve', async () => {
  await open()
  vi.useFakeTimers()
  let answer = () => {}
  pushManager.subscribe.mockReturnValueOnce(new Promise((ok) => (answer = () => ok(device))))
  let failure = ''
  const wait = push.toggle().catch((e: Error) => void (failure = e.message))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  await wait
  vi.useRealTimers()
  expect(failure).toContain('demorou')
  expect(push.busy).toBe(false)
  // A resposta que chega tarde não é gravada, e a tentativa seguinte não fica presa atrás dela.
  await act(async () => answer())
  expect(api.savePush).not.toHaveBeenCalled()
  await act(() => push.toggle())
  expect(push.state).toBe('ligada')
})

test('gravação que termina depois dos 60 s não apaga a da tentativa seguinte', async () => {
  await open()
  vi.useFakeTimers()
  let answer = () => {}
  vi.mocked(api.savePush).mockReturnValueOnce(new Promise((ok) => (answer = ok)))
  const wait = push.toggle().catch(() => {})
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  await wait
  vi.useRealTimers()
  await act(() => push.toggle())
  await act(async () => answer())
  expect(push.state).toBe('ligada')
  expect(api.removePush).not.toHaveBeenCalled()
})

test('sair com o navegador travado: a limpeza atrasada não cancela a conta que entrou depois', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let answer = () => {}
  pushManager.getSubscription.mockReturnValueOnce(new Promise((ok) => (answer = () => ok(null))))
  void disconnectPush()
  await vi.advanceTimersByTimeAsync(60_000)
  vi.useRealTimers()
  permission.permission = 'granted'
  await open()
  expect(push.state).toBe('ligada')
  await act(async () => answer())
  expect(subscription).not.toBeNull()
})

test('iPhone fora do ícone: manda instalar; outro navegador sem suporte: diz que não tem', async () => {
  vi.stubGlobal('PushManager', undefined)
  Reflect.deleteProperty(window, 'PushManager')
  await open()
  expect(push.state).toBe('sem-suporte')
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone')
  act(() => root.unmount())
  root = createRoot(document.createElement('div'))
  await open()
  expect(push.state).toBe('instalar')
  await disconnectPush()
})

test.each([
  ['ligada', 'Chrome', device, 1],
  ['desligada com o aviso a caminho', 'Chrome', null, 0],
  // O iPhone corta as notificações de quem recebe e não mostra.
  ['desligada, no Safari', 'Safari', null, 1],
])('o aviso que chega com a notificação %s', async (_, browser, current, shown) => {
  const showNotification = vi.fn()
  let onPush = (_event: object) => {}
  const self = {
    addEventListener: (type: string, listener: typeof onPush) => type === 'push' && (onPush = listener),
    clients: { matchAll: async () => [] },
    registration: { showNotification, pushManager: { getSubscription: async () => current } },
  }
  new Function('self', 'navigator', readFileSync('public/sw.js', 'utf8'))(self, { userAgent: `AppleWebKit ${browser}` })
  let done
  onPush({ data: { json: () => ({ title: 'Novo pedido' }) }, waitUntil: (work: Promise<void>) => (done = work) })
  await done
  expect(showNotification).toHaveBeenCalledTimes(shown)
  // A segunda falta do mesmo pedido troca o aviso que ficou na bandeja: sem isto, trocaria em silêncio.
  if (shown) expect(showNotification.mock.lastCall![1]).toMatchObject({ renotify: true })
})

test('a versão nova do sw.js vale já, sem esperar fechar todas as abas', () => {
  const skipWaiting = vi.fn()
  const self = { skipWaiting, addEventListener: (type: string, listener: () => void) => type === 'install' && listener() }
  new Function('self', readFileSync('public/sw.js', 'utf8'))(self)
  expect(skipWaiting).toHaveBeenCalledOnce()
})
