import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { startLocalSupabase } from './local-supabase'
import { createKey, encrypt, fromBase64Url, publicKeyOf, toBase64Url } from '../functions/push/webpush'

type Bytes = Uint8Array<ArrayBuffer>
const EC = { name: 'ECDH', namedCurve: 'P-256' }
const jwkOf = (publicKey: string, d: string) => {
  const point = fromBase64Url(publicKey)
  return { kty: 'EC', crv: 'P-256', x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33)), d }
}

test('a cifra bate com o exemplo da RFC 8291', async () => {
  const jwk = jwkOf('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8', 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw')
  const { d: _, ...open } = jwk
  const keys = {
    privateKey: await crypto.subtle.importKey('jwk', jwk, EC, true, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('jwk', open, EC, true, []),
  }
  const device = {
    endpoint: '',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }
  const body = await encrypt('When I grow up, I want to be a watermelon', device, fromBase64Url('DGv6ra1nlYgDCS1FRnbzlw'), keys)
  expect(toBase64Url(body)).toBe(
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  )
})

test('a chave do app vira o ponto público que o navegador aceita', async () => {
  const point = fromBase64Url(publicKeyOf(await createKey()))
  expect([point.length, point[0]]).toEqual([65, 4])
})

// ------------------------------------------------- função real, com banco e contas locais

let server: Awaited<ReturnType<typeof startLocalSupabase>>
const clients: Record<string, SupabaseClient> = {}
let root: SupabaseClient
const sent: { endpoint: string; request: RequestInit }[] = []
let answer = 201
const auth = { persistSession: false, autoRefreshToken: false }
const password = crypto.randomUUID()
const service = 'https://fcm.googleapis.com/fcm/send/'

const call = async (who: string, body: object) => {
  const { data, error } = await clients[who].functions.invoke('push', { body })
  return error ? error.context.status : data
}
const signIn = async (who: string) => {
  const client = createClient(server.url, server.publishableKey, { auth })
  const { error } = await client.auth.signInWithPassword({ email: `${who}@aparelho.internal`, password })
  if (error) throw error
  return client
}
const devices = async () => (await root.from('push_subscriptions').select('endpoint').in('endpoint', [...Object.keys(clients), 'sem-sessao'].map((name) => service + name))).data!.map((d) => d.endpoint.replace(service, '')).sort()
const keys = async () => ({
  p256dh: toBase64Url(new Uint8Array((await crypto.subtle.exportKey('raw', ((await crypto.subtle.generateKey(EC, true, ['deriveBits'])) as CryptoKeyPair).publicKey))) as Bytes),
  auth: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
})
/** Como se todos tivessem confirmado há uma hora. */
const age = async () => {
  const { error } = await root.from('push_subscriptions').update({ created_at: new Date(Date.now() - 3_600_000).toISOString() }).in('endpoint', Object.keys(clients).map((name) => service + name))
  if (error) throw error
}
const received = () => sent.splice(0).map((s) => s.endpoint.replace(service, '')).sort()

async function newRequest(who: string) {
  const id = crypto.randomUUID()
  const { error } = await clients[who].from('replenishment_requests').insert({ id, item_description: 'Trena', requested_qty: 2 })
  if (error) throw error
  return id
}

beforeAll(async () => {
  server = await startLocalSupabase()
  root = createClient(server.url, server.secretKey, { auth })
  for (const [name, role] of [['loja', 'vendedor'], ['loja2', 'vendedor'], ['estoque', 'estoquista'], ['gerencia', 'admin'], ['antigo', 'estoquista']]) {
    const email = `${name}@aparelho.internal`
    const { data, error } = await root.auth.admin.createUser({ email, password, email_confirm: true })
    if (error) throw error
    await root.from('profiles').insert({ id: data.user.id, name, username: name, role })
    clients[name] = await signIn(name)
  }
  // Só os serviços de notificação são falsos; o resto vai para o servidor local.
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith(service)) return real(input, init)
    sent.push({ endpoint: String(input), request: init! })
    return new Response(null, { status: answer })
  })
}, 60_000)
afterAll(async () => {
  vi.unstubAllGlobals()
  await server.close()
})
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  answer = 201
  sent.length = 0
  for (const name of Object.keys(clients)) {
    if (name !== 'antigo') expect(await call(name, { action: 'subscribe', endpoint: service + name, ...(await keys()) })).toEqual({ ok: true })
  }
})

test('pedido novo avisa estoque e administrador; Acabou, só quem pediu; o resto não avisa', async () => {
  const id = await newRequest('loja')
  expect(await call('loja', { action: 'notify', id })).toEqual({ sent: 2 })
  expect(received()).toEqual(['estoque', 'gerencia'])

  const move = (status: string) => clients.estoque.from('replenishment_requests').update({ status }).eq('id', id)
  await move('em_separacao')
  expect(await call('estoque', { action: 'notify', id })).toEqual({ sent: 0 })
  await move('sem_estoque')
  expect(await call('estoque', { action: 'notify', id })).toEqual({ sent: 1 })
  expect(received()).toEqual(['loja'])
  await move('entregue')
  expect(await call('estoque', { action: 'notify', id })).toEqual({ sent: 0 })
  expect(sent).toEqual([])
})

test('quem não fez a ação não dispara aviso, e quem pede não avisa a si mesmo', async () => {
  const id = await newRequest('loja')
  expect(await call('loja2', { action: 'notify', id })).toEqual({ sent: 0 })
  expect(await call('loja', { action: 'notify', id: 'x' })).toBe(400)
  await call('gerencia', { action: 'notify', id: await newRequest('gerencia') })
  expect(received()).toEqual(['estoque'])
})

test('repetir a chamada não repete o aviso; uma falta nova avisa de novo', async () => {
  const id = await newRequest('loja')
  const all = await Promise.all(Array.from({ length: 5 }, () => call('loja', { action: 'notify', id })))
  expect(all.map((result) => result.sent).sort()).toEqual([0, 0, 0, 0, 2])
  received()
  for (const status of ['sem_estoque', 'em_separacao', 'sem_estoque']) {
    await clients.estoque.from('replenishment_requests').update({ status }).eq('id', id)
    // Mudar só a observação não é uma falta nova.
    await clients.estoque.from('replenishment_requests').update({ stock_notes: status }).eq('id', id)
    for (let i = 0; i < 2; i++) await call('estoque', { action: 'notify', id })
  }
  expect(received()).toEqual(['loja', 'loja'])
})

test('o banco falha antes do envio: a nova tentativa ainda avisa', async () => {
  const id = await newRequest('loja')
  const current = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    /push_subscriptions\?select=endpoint/.test(String(input)) ? Promise.resolve(Response.json({ message: 'falha' }, { status: 500 })) : current(input, init))
  const failed = await call('loja', { action: 'notify', id })
  vi.stubGlobal('fetch', current)
  expect(failed).toBe(500)
  expect(await call('loja', { action: 'notify', id })).toEqual({ sent: 2 })
})

test('a chave é uma só, não vaza para os aparelhos, e assina o envio', async () => {
  const [a, b] = await Promise.all([call('loja', { action: 'key' }), call('estoque', { action: 'key' })])
  expect(a.key).toBe(b.key)
  for (const table of ['push_keys', 'push_subscriptions', 'push_notices']) expect((await clients.gerencia.from(table).select('*')).error?.code).toBe('42501')

  await call('loja', { action: 'notify', id: await newRequest('loja') })
  const headers = sent[0].request.headers as Record<string, string>
  const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(headers.Authorization)!
  expect(key).toBe(a.key)
  const [head, claims, signature] = token.split('.')
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const verifier = await crypto.subtle.importKey('raw', fromBase64Url(key), algorithm, false, ['verify'])
  expect(await crypto.subtle.verify(algorithm, verifier, fromBase64Url(signature), new TextEncoder().encode(`${head}.${claims}`))).toBe(true)
  expect(JSON.parse(atob(claims)).aud).toBe('https://fcm.googleapis.com')
})

test('com o segredo PUSH_KEY no projeto, vale ele, e não a chave do banco', async () => {
  const jwk = await createKey()
  const before = (await call('loja', { action: 'key' })).key
  server.env.PUSH_KEY = btoa(JSON.stringify(jwk))
  const withSecret = (await call('loja', { action: 'key' })).key
  delete server.env.PUSH_KEY
  expect(withSecret).toBe(publicKeyOf(jwk))
  expect(withSecret).not.toBe(before)
})

test('aparelho que desligou some da lista; falha passageira do serviço não o apaga', async () => {
  const count = async () => (await root.from('push_subscriptions').select('endpoint')).data!.length
  answer = 500
  expect(await call('loja', { action: 'notify', id: await newRequest('loja') })).toEqual({ sent: 0 })
  expect(await count()).toBe(4)
  // Confirmada há pouco: o serviço pode estar negando só por instantes.
  answer = 410
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(await count()).toBe(4)
  await age()
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(await count()).toBe(2)
}, 40_000)

test('o mesmo navegador em outra conta passa a receber só os avisos dela', async () => {
  await call('loja2', { action: 'subscribe', endpoint: service + 'estoque', ...(await keys()) })
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(received()).toEqual(['gerencia'])
})

test('ao sair, só a própria conta tira o aparelho do servidor', async () => {
  const endpoint = service + 'estoque'
  await call('loja', { action: 'unsubscribe', endpoint })
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(received()).toEqual(['estoque', 'gerencia'])
  expect(await call('estoque', { action: 'unsubscribe', endpoint })).toEqual({ ok: true })
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(received()).toEqual(['gerencia'])
})

test('endereço fora dos serviços de notificação, chave torta e conta desativada são recusados', async () => {
  const good = await keys()
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://exemplo.com/x', 'https://fcm.googleapis.com.exemplo.com/x', 'https://exemplo.com/push.apple.com/', 'https://fcm.googleapis.com@exemplo.com/']) {
    expect(await call('loja', { action: 'subscribe', endpoint, ...good }), endpoint).toBe(400)
  }
  expect(await call('loja', { action: 'subscribe', endpoint: 'https://web.push.apple.com/x', ...good })).toEqual({ ok: true })
  expect(await call('loja', { action: 'subscribe', endpoint: service + 'x', p256dh: 'AAAA', auth: good.auth })).toBe(400)

  await call('antigo', { action: 'subscribe', endpoint: service + 'antigo', ...good })
  await root.from('profiles').update({ active: false }).eq('username', 'antigo')
  // A sessão terminou com a desativação. Uma que nasça antes do bloqueio do login também não serve.
  expect(await call('antigo', { action: 'key' })).toBe(401)
  clients.antigo = await signIn('antigo')
  expect(await call('antigo', { action: 'key' })).toBe(403)
  await call('loja', { action: 'notify', id: await newRequest('loja') })
  expect(received()).not.toContain('antigo')
})

test('confirmar a inscrição grava a sessão, as chaves e a hora novas, sem duplicar', async () => {
  const read = async () => (await root.from('push_subscriptions').select('*').eq('endpoint', service + 'loja')).data!
  const [before] = await read()
  const fresh = await keys()
  clients.loja = await signIn('loja')
  await call('loja', { action: 'subscribe', endpoint: service + 'loja', ...fresh })
  const after = await read()
  expect(after).toMatchObject([fresh])
  expect(after[0].session_id).not.toBe(before.session_id)
  expect(after[0].created_at > before.created_at).toBe(true)
})

test('sair e trocar a senha pelo administrador param os avisos do aparelho', async () => {
  await clients.estoque.auth.signOut({ scope: 'local' })
  expect(await devices()).toEqual(['gerencia', 'loja', 'loja2'])

  const { data } = await root.from('profiles').select('id').eq('username', 'gerencia').single()
  const changed = crypto.randomUUID()
  expect((await root.auth.admin.updateUserById(data!.id, { password: changed })).error).toBeNull()
  expect(await devices()).toEqual(['loja', 'loja2'])
  expect(await call('gerencia', { action: 'subscribe', endpoint: service + 'gerencia', ...(await keys()) })).toBe(401)
  await expect(signIn('gerencia')).rejects.toThrow('Invalid login credentials')

  expect((await root.auth.admin.updateUserById(data!.id, { password })).error).toBeNull()
  for (const name of ['estoque', 'gerencia']) clients[name] = await signIn(name)
})

test('token sem sessão não inscreve o aparelho', async () => {
  const { data } = await clients.loja.auth.getUser()
  const token = `x.${btoa(JSON.stringify({ sub: data.user!.id }))}.x`
  const current = globalThis.fetch
  // O Auth aceita um token sem session_id; aqui só ele é imitado.
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith('/auth/v1/user') ? Promise.resolve(Response.json(data.user)) : current(input, init))
  const body = JSON.stringify({ action: 'subscribe', endpoint: service + 'sem-sessao', ...(await keys()) })
  const response = await fetch(`${server.url}/functions/v1/push`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body })
  vi.stubGlobal('fetch', current)
  expect(response.status).toBe(401)
  expect(await devices()).not.toContain('sem-sessao')
})

test('o aparelho renova as chaves enquanto o serviço nega as antigas: a inscrição nova fica', async () => {
  const id = await newRequest('loja')
  answer = 410
  const notified = call('loja', { action: 'notify', id })
  await vi.waitFor(() => expect(sent).toHaveLength(2))
  await call('estoque', { action: 'subscribe', endpoint: service + 'estoque', ...(await keys()) })
  await age()
  expect(await notified).toEqual({ sent: 0 })
  expect(await devices()).toEqual(['estoque', 'loja', 'loja2'])
}, 20_000)

test('quem sai enquanto o serviço nega não recebe a nova tentativa', async () => {
  const id = await newRequest('loja')
  answer = 410
  const notified = call('loja', { action: 'notify', id })
  await vi.waitFor(() => expect(sent).toHaveLength(2))
  await call('estoque', { action: 'unsubscribe', endpoint: service + 'estoque' })
  answer = 201
  expect(await notified).toEqual({ sent: 1 })
  expect(received()).toEqual(['estoque', 'gerencia', 'gerencia'])
}, 20_000)

test('o serviço nega por alguns segundos e depois aceita: o aviso chega e o aparelho continua inscrito', async () => {
  const id = await newRequest('loja')
  answer = 404
  const notified = call('loja', { action: 'notify', id })
  await vi.waitFor(() => expect(sent).toHaveLength(4), 10_000)
  answer = 201
  expect(await notified).toEqual({ sent: 2 })
  expect(await devices()).toEqual(['estoque', 'gerencia', 'loja', 'loja2'])
}, 20_000)
