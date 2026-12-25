import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createSupabaseApi } from './supabase'
import type { NewRequest, ReplenishmentRequest } from './types'

/** O cliente Supabase real, com armazenamento e rede simulados. */
const store = new Map<string, string>()
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const api = (network: (url: string, init: RequestInit) => Response) => {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => network(String(url), init))
  return createSupabaseApi('https://x.supabase.co', 'chave')
}

function session(secondsLeft: number, id = 'u1') {
  const expires_at = Math.floor(Date.now() / 1000) + secondsLeft
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const access_token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: id, exp: expires_at })}.c2ln`
  return { access_token, refresh_token: 'r', expires_at, expires_in: secondsLeft, token_type: 'bearer', user: { id } }
}
const saveSession = (secondsLeft: number) => void store.set('sb-x-auth-token', JSON.stringify(session(secondsLeft)))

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

test('limite de pedidos pendentes: mostra o motivo que veio do banco', async () => {
  saveSession(3600)
  const client = api(() => json(400, { code: 'P0001', message: 'Este aparelho já tem 100 pedidos' }))
  await expect(client.createRequest({ id: 'a' } as NewRequest, null)).rejects.toThrow('já tem 100 pedidos')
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
  await expect(client.cancelRequest({ id: 'a', status: 'pendente' } as ReplenishmentRequest, null)).rejects.toThrow('Não deu para cancelar')
  expect(store.has('sb-x-auth-token')).toBe(false)
})

test('ver passos ou cadastrar num aparelho desativado também sai para o login', async () => {
  const client = api((url) => (url.includes('/functions/') ? json(403, { error: 'Só o administrador pode fazer isso.' }) : json(200, [])))
  saveSession(3600)
  await client.listLogs('p1')
  expect(store.has('sb-x-auth-token')).toBe(false)
  saveSession(3600)
  await expect(client.setUserActive('u2', false)).rejects.toThrow('Só o administrador')
  expect(store.has('sb-x-auth-token')).toBe(false)
})

test('foto sem internet culpa a internet, não a foto', async () => {
  saveSession(3600)
  const client = api(() => {
    throw new TypeError('Failed to fetch')
  })
  await expect(client.createRequest({ id: 'a' } as NewRequest, new Blob(['foto']))).rejects.toThrow('Sem conexão')
})

test('exportação continua do último id, para pedido que muda no meio não esconder outro', async () => {
  saveSession(3600)
  const row = (n: number) => ({ id: String(n).padStart(4, '0'), created_at: String(5000 - n) })
  const asked: (string | null)[] = []
  const client = api((url) => {
    const after = new URL(url).searchParams.get('id')
    asked.push(after)
    return json(200, after ? [row(1000)] : Array.from({ length: 1000 }, (_, n) => row(n)))
  })
  const rows = await client.exportHistory({ from: '', to: '', status: 'pendente', urgentOnly: false })
  expect(asked).toEqual([null, 'gt.0999'])
  expect(rows).toHaveLength(1001)
  expect(rows[0].id).toBe('1000')
})

test('falta em aberto não entra no limite dos finalizados', async () => {
  saveSession(3600)
  const asked: URLSearchParams[] = []
  const client = api((url) => {
    asked.push(new URL(url).searchParams)
    return json(200, [{ id: 'a', created_at: '1', updated_at: '1' }])
  })
  await client.listRequests()
  const withMissing = asked.filter((q) => q.get('status')?.includes('sem_estoque'))
  expect(withMissing.map((q) => q.get('limit'))).toEqual([null])
})

test('repetir uma ação já gravada, cuja resposta se perdeu, conta como sucesso', async () => {
  saveSession(3600)
  let saved: object = { status: 'cancelada', canceled_by: 'u1', cancel_reason: null }
  const client = api((_, init) => json(200, init.method === 'PATCH' ? [] : [saved]))
  await expect(client.cancelRequest({ id: 'a', status: 'pendente' } as ReplenishmentRequest, null)).resolves.toBeUndefined()

  const missing = { id: 'a', status: 'sem_estoque' } as ReplenishmentRequest
  // Outro administrador cancelou antes: o motivo digitado aqui não foi gravado.
  await expect(client.cancelRequest(missing, 'Saiu de linha')).rejects.toThrow('Outro aparelho')
  saved = { status: 'cancelada', canceled_by: 'u2', cancel_reason: null }
  await expect(client.cancelRequest(missing, null)).rejects.toThrow('Outro aparelho')

  const order = { id: 'a', status: 'pendente' } as ReplenishmentRequest
  saved = { status: 'em_separacao', assigned_to: 'u1', stock_notes: null }
  await expect(client.updateStatus(order, 'em_separacao', null)).resolves.toBeUndefined()
  await expect(client.updateStatus(order, 'entregue', null)).rejects.toThrow('Outro aparelho')
  saved = { status: 'em_separacao', assigned_to: 'u2', stock_notes: null }
  await expect(client.updateStatus(order, 'em_separacao', null)).rejects.toThrow('Outro aparelho')

  saved = { status: 'sem_estoque', assigned_to: 'u1', stock_notes: 'Chega sexta' }
  await expect(client.updateStatus(order, 'sem_estoque', 'Chega sexta')).resolves.toBeUndefined()
  // A observação trocada não foi gravada: dizer que deu certo esconderia a perda.
  await expect(client.updateStatus(order, 'sem_estoque', 'Chega segunda')).rejects.toThrow('Outro aparelho')
})

test('queda da internet ao conferir uma ação não culpa outro aparelho', async () => {
  vi.useFakeTimers()
  saveSession(3600)
  const client = api((_, init) => {
    if (init.method === 'PATCH') return json(200, [])
    throw new TypeError('Failed to fetch')
  })
  // A biblioteca repete a leitura por alguns segundos antes de desistir.
  const result = expect(client.cancelRequest({ id: 'a', status: 'pendente' } as ReplenishmentRequest, null)).rejects.toThrow('Sem conexão')
  await vi.advanceTimersByTimeAsync(60_000)
  await result
})

test('login não revela que a conta existe e está desativada; com a senha aceita, diz', async () => {
  const refused = (code: string) => api(() => json(400, { error_code: code, msg: code })).signIn('loja1', 'qualquer')
  await expect(refused('invalid_credentials')).rejects.toThrow('Usuário ou senha incorretos, ou aparelho desativado.')
  await expect(refused('user_banned')).rejects.toThrow('Usuário ou senha incorretos, ou aparelho desativado.')

  const client = api((url) => json(200, url.includes('/auth/') ? session(3600) : []))
  await expect(client.signIn('loja1', 'certa')).rejects.toThrow('Este aparelho está desativado.')
})

test('os pedidos ao vivo entram em canal privado, com o token renovado e o da conta que entrou depois', async () => {
  const joins: { config: { private: boolean }; access_token: string }[] = []
  class Socket {
    readyState = 0
    onopen = () => {}
    onclose = () => {}
    constructor() {
      setTimeout(() => ((this.readyState = 1), this.onopen()))
    }
    send(text: string) {
      const [, , , event, payload] = JSON.parse(text)
      if (event === 'phx_join') joins.push(payload)
    }
    close() {
      this.readyState = 3
      this.onclose()
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  saveSession(-10)
  const [renewed, other] = [session(3600), session(3600, 'u2')]
  const client = api((url) => json(200, url.includes('refresh_token') ? renewed : url.includes('/auth/') ? other : { id: 'u1' }))

  await client.currentProfile()
  let leave = client.subscribe(() => {}, () => {})
  await vi.waitFor(() => expect(joins).toHaveLength(1))
  leave()
  await client.signOut()
  await client.signIn('loja2', 'certa')
  leave = client.subscribe(() => {}, () => {})
  await vi.waitFor(() => expect(joins).toHaveLength(2))
  leave()
  expect(joins.map((join) => join.access_token)).toEqual([renewed.access_token, other.access_token])
  expect(joins.every((join) => join.config.private)).toBe(true)
})
