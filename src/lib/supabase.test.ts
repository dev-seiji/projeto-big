import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createSupabaseApi } from './supabase'
import type { NewRequest } from './types'

/** O cliente Supabase real, com armazenamento e rede simulados. */
const store = new Map<string, string>()
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const api = (network: (url: string, init: RequestInit) => Response) => {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => network(String(url), init))
  return createSupabaseApi('https://x.supabase.co', 'chave')
}

function saveSession(secondsLeft: number) {
  const expires_at = Math.floor(Date.now() / 1000) + secondsLeft
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const access_token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'u1', exp: expires_at })}.c2ln`
  store.set('sb-x-auth-token', JSON.stringify({ access_token, refresh_token: 'r', expires_at, expires_in: secondsLeft, token_type: 'bearer', user: { id: 'u1' } }))
}

beforeEach(() => {
  store.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('conta desativada com a tela aberta sai para o login', async () => {
  saveSession(3600)
  const client = api(() => json(200, []))
  const onChange = vi.fn()
  client.onSessionChange(onChange)
  await client.listRequests()
  await vi.waitFor(() => expect(onChange).toHaveBeenLastCalledWith(null))
  expect(store.has('sb-x-auth-token')).toBe(false)
})

test('abrir sem rede com o token vencido avisa e mantém a sessão', async () => {
  vi.useFakeTimers()
  saveSession(-10)
  const client = api(() => {
    throw new TypeError('Failed to fetch')
  })
  // O Supabase tenta renovar por uns 25 s antes de desistir.
  const result = expect(client.currentProfile()).rejects.toThrow('Sem conexão')
  await vi.advanceTimersByTimeAsync(60_000)
  await result
  expect(store.has('sb-x-auth-token')).toBe(true)
})

test('reenvio de pedido e foto já gravados conta como sucesso', async () => {
  saveSession(3600)
  const client = api((url) =>
    url.includes('/storage/')
      ? json(400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' })
      : json(409, { code: '23505', message: 'duplicate key' }),
  )
  await expect(client.createRequest({ id: 'a' } as NewRequest, new Blob(['foto']))).resolves.toBeUndefined()
})

test('recusa do banco não vira culpa da internet', async () => {
  saveSession(3600)
  const client = api(() => json(400, { code: '23514', message: 'check constraint' }))
  await expect(client.createRequest({ id: 'a' } as NewRequest, null)).rejects.toThrow('recusou')
})

test('pedido que veio nas duas consultas fica na versão mais nova', async () => {
  saveSession(3600)
  const row = { id: 'a', created_at: '2026-01-01' }
  const client = api((url) =>
    url.includes('em_separacao')
      ? json(200, [{ ...row, status: 'em_separacao', updated_at: '2026-01-03' }])
      : json(200, [{ ...row, status: 'sem_estoque', updated_at: '2026-01-02' }]),
  )
  expect(await client.listRequests()).toMatchObject([{ status: 'em_separacao' }])
})

test('cancelar num aparelho desativado também sai para o login', async () => {
  saveSession(3600)
  const client = api(() => json(200, []))
  await expect(client.cancelRequest('a')).rejects.toThrow('Não deu para cancelar')
  expect(store.has('sb-x-auth-token')).toBe(false)
})

test('foto sem internet culpa a internet, não a foto', async () => {
  saveSession(3600)
  const client = api(() => {
    throw new TypeError('Failed to fetch')
  })
  await expect(client.createRequest({ id: 'a' } as NewRequest, new Blob(['foto']))).rejects.toThrow('Sem conexão')
})
