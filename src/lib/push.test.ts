// @vitest-environment happy-dom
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
  const registration = { pushManager }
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
  const back = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  await back()
  expect(push.state).toBe('ligada')
  // Já ligada: voltar para a aba não chama o servidor de novo.
  await back()
  expect(api.savePush).toHaveBeenCalledTimes(1)
  permission.permission = 'denied'
  await back()
  expect(push.state).toBe('bloqueada')
})

test('o navegador cancelou a inscrição com o app aberto: ao voltar, liga de novo', async () => {
  permission.permission = 'granted'
  await open()
  subscription = null
  const back = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  // Sem internet para religar, o topo não pode continuar dizendo que está ligada.
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(api.pushKey).mockRejectedValueOnce(new Error('Sem conexão'))
  await back()
  expect(push.state).toBe('desligada')
  await back()
  expect(pushManager.subscribe).toHaveBeenCalledTimes(2)
  expect(push.state).toBe('ligada')
})

test('desligar tira o aparelho do servidor, e sem internet ainda cancela no navegador', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  subscription = device
  vi.mocked(api.removePush).mockRejectedValueOnce(new Error('Sem conexão'))
  await disconnectPush()
  expect(api.removePush).toHaveBeenCalledWith('https://fcm.googleapis.com/x')
  expect(subscription).toBeNull()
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
  answer()
  expect(failure).toContain('demorou')
  expect(push.busy).toBe(false)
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
