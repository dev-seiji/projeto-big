/**
 * QA de ponta a ponta com o cliente real do app (src/lib/supabase.ts).
 * Sem variáveis, sobe o Supabase local de teste. Com QA_SUPABASE_URL, QA_PUBLISHABLE_KEY e
 * QA_SECRET_KEY no ambiente, roda igual contra um projeto de TESTE (ver supabase/qa-nuvem.mjs).
 * Não imprime chaves nem senhas. Os aparelhos criados terminam desativados.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createSupabaseApi } from '../../src/lib/supabase'
import type { Api, HistoryFilter, NewRequest, Profile, ReplenishmentRequest, Role } from '../../src/lib/types'
import { toEmail } from '../../src/lib/username'
import { startLocalSupabase } from './local-supabase'

const MAX_REALTIME_MS = 2000
const MAX_PHOTO_BYTES = 307_200
const DENIED = '42501'

const run = Date.now().toString(36)
const env = process.env
const cloud = Boolean(env.QA_SUPABASE_URL)
let server: { url: string; publishableKey: string; secretKey: string; close?: () => Promise<void> }

interface Device {
  api: Api
  /** Cliente cru com a mesma conta, para tentar o que o app não oferece. */
  raw: SupabaseClient
  profile: Profile
  username: string
  password: string
}
const devices = {} as Record<'admin' | 'loja1' | 'loja2' | 'estoque', Device>

const client = (key: string) => createClient(server.url, key, { auth: { persistSession: false } })
const newApi = () => createSupabaseApi(server.url, server.publishableKey)

async function signIn(username: string, password: string): Promise<Device> {
  const api = newApi()
  const raw = client(server.publishableKey)
  const profile = await api.signIn(username, password)
  const { error } = await raw.auth.signInWithPassword({ email: toEmail(username), password })
  if (error) throw error
  return { api, raw, profile, username, password }
}

async function createDevice(name: string, role: Role): Promise<Device> {
  const user = { name: `QA ${name} ${run}`, username: `qa-${name}-${run}`, password: crypto.randomUUID(), role }
  await devices.admin.api.createUser(user)
  return signIn(user.username, user.password)
}

const request = (fields: Partial<NewRequest> = {}): NewRequest => ({
  id: crypto.randomUUID(),
  item_description: `Item fictício ${run}`,
  item_code: null,
  location_note: null,
  current_qty: null,
  requested_qty: 5,
  needs_label_and_price: false,
  priority: 'normal',
  notes: null,
  ...fields,
})
const jpeg = (bytes: number) => new Blob([new Uint8Array(bytes).fill(7)], { type: 'image/jpeg' })
const find = async (device: Device, id: string) => (await device.api.listRequests()).find((r) => r.id === id)

async function create(device: Device, photo: Blob | null = null): Promise<ReplenishmentRequest> {
  const fields = request()
  await device.api.createRequest(fields, photo)
  return (await find(device, fields.id))!
}

const setStatus = (device: Device, id: string, status: string) =>
  device.raw.from('replenishment_requests').update({ status }).eq('id', id).select('id')

/** Assina como o app faz e espera a conexão ficar pronta. */
async function listen(api: Api) {
  let live = false
  const onChange = vi.fn()
  const stop = api.subscribe(onChange, (value) => (live = value))
  await vi.waitFor(() => expect(live).toBe(true), { timeout: 15_000 })
  // No Supabase real a assinatura do banco termina de abrir um pouco depois do SUBSCRIBED.
  if (cloud) await new Promise((resolve) => setTimeout(resolve, 5000))
  onChange.mockClear()
  return { onChange, stop }
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  if (cloud) {
    const { QA_SUPABASE_URL: url, QA_PUBLISHABLE_KEY: publishableKey, QA_SECRET_KEY: secretKey } = env
    if (!publishableKey || !secretKey) throw new Error('Faltam QA_PUBLISHABLE_KEY e QA_SECRET_KEY no ambiente.')
    server = { url: url!, publishableKey, secretKey }
  } else {
    server = await startLocalSupabase()
  }

  // O primeiro administrador nasce fora do app, como no README.
  const root = client(server.secretKey)
  const existing = await root.from('profiles').select('username')
  if (existing.error) throw existing.error
  if (existing.data.some((p) => !p.username.startsWith('qa-'))) {
    throw new Error('Este projeto tem contas que não são de teste. O QA só roda num projeto de teste.')
  }
  const username = `qa-admin-${run}`
  const password = crypto.randomUUID()
  const { data, error } = await root.auth.admin.createUser({ email: toEmail(username), password, email_confirm: true })
  if (error) throw error
  const profile = await root.from('profiles').insert({ id: data.user.id, name: `QA admin ${run}`, username, role: 'admin' })
  if (profile.error) throw profile.error

  devices.admin = await signIn(username, password)
  devices.loja1 = await createDevice('loja1', 'vendedor')
  devices.loja2 = await createDevice('loja2', 'vendedor')
  devices.estoque = await createDevice('estoque', 'estoquista')
}, 90_000)

afterAll(async () => {
  const { admin, ...others } = devices
  if (devices.estoque) {
    const open = devices.estoque.raw.from('replenishment_requests').update({ status: 'entregue' })
    await open.eq('item_description', `Item fictício ${run}`).in('status', ['pendente', 'em_separacao', 'sem_estoque'])
  }
  for (const device of Object.values(others)) await admin.api.setUserActive(device.profile.id, false)
  if (admin) await client(server.secretKey).from('profiles').update({ active: false }).eq('id', admin.profile.id)
  await server?.close?.()
}, 60_000)

describe('acesso', () => {
  it('cadastro público está desligado', async () => {
    const { data, error } = await client(server.publishableKey).auth.signUp({
      email: toEmail(`qa-intruso-${run}`),
      password: crypto.randomUUID(),
    })
    expect(error?.code).toBe('signup_disabled')
    expect(data.user).toBeNull()
  })

  it('sem login não lê tabelas nem fotos', async () => {
    const anon = client(server.publishableKey)
    for (const table of ['profiles', 'replenishment_requests', 'request_logs']) {
      const { data, error } = await anon.from(table).select('id')
      expect(data).toBeNull()
      expect(error?.code).toBe(DENIED)
    }
    const { photo_url } = await create(devices.loja1, jpeg(1000))
    expect((await anon.storage.from('request-photos').download(photo_url!)).data).toBeNull()
    expect((await anon.storage.from('request-photos').createSignedUrl(photo_url!, 60)).data).toBeNull()
    const { publicUrl } = anon.storage.from('request-photos').getPublicUrl(photo_url!).data
    expect((await fetch(publicUrl)).ok).toBe(false)
  })

  it('senha errada é recusada', async () => {
    await expect(newApi().signIn(devices.loja1.username, crypto.randomUUID())).rejects.toThrow('incorretos')
  })
})

describe('cadastro de aparelhos', () => {
  it('só o administrador cadastra', async () => {
    const user = { name: 'QA', username: `qa-x-${run}`, password: crypto.randomUUID(), role: 'admin' as const }
    for (const device of [devices.loja1, devices.estoque]) {
      await expect(device.api.createUser(user)).rejects.toThrow('Só o administrador')
    }
    await expect(newApi().createUser(user)).rejects.toThrow('Entre de novo')
  })

  it('recusa usuário repetido e senha curta', async () => {
    const user = { name: 'QA', username: devices.loja1.username, password: crypto.randomUUID(), role: 'vendedor' as const }
    await expect(devices.admin.api.createUser(user)).rejects.toThrow('Já existe')
    await expect(devices.admin.api.createUser({ ...user, username: `qa-y-${run}`, password: '1234567' })).rejects.toThrow('8')
  })

  it('conta que ficou sem perfil, por queda no meio do cadastro, não prende o nome', async () => {
    const user = { name: `QA preso ${run}`, username: `qa-preso-${run}`, password: crypto.randomUUID(), role: 'vendedor' as const }
    const { error } = await client(server.secretKey).auth.admin.createUser({
      email: toEmail(user.username), password: crypto.randomUUID(), email_confirm: true,
    })
    expect(error).toBeNull()
    await devices.admin.api.createUser(user)
    const { api, profile } = await signIn(user.username, user.password)
    await expect(devices.admin.api.createUser(user)).rejects.toThrow('Já existe')
    expect(await api.currentProfile()).toMatchObject({ id: profile.id })
    await devices.admin.api.setUserActive(profile.id, false)
  })

  // Só na nuvem: o Supabase local de teste não tem troca de senha.
  it.runIf(cloud)('quem pega um aparelho logado não troca a senha sem saber a atual', async () => {
    const { raw, username, password } = devices.loja2
    expect((await raw.auth.updateUser({ password: crypto.randomUUID() })).error).not.toBeNull()
    await expect(newApi().signIn(username, password)).resolves.toMatchObject({ username })
  })

  it('ninguém muda o próprio perfil direto no banco', async () => {
    for (const device of [devices.loja1, devices.estoque, devices.admin]) {
      const { error } = await device.raw.from('profiles').update({ role: 'admin' }).eq('id', device.profile.id)
      expect(error?.code).toBe(DENIED)
    }
  })
})

describe('pedidos', () => {
  it('pedido chega aos outros aparelhos com o nome de quem pediu', async () => {
    const { id } = await create(devices.loja1)
    for (const device of [devices.loja2, devices.estoque, devices.admin]) {
      expect(await find(device, id)).toMatchObject({
        status: 'pendente',
        requested_by: devices.loja1.profile.id,
        requester: { name: devices.loja1.profile.name },
      })
    }
  })

  it('reenviar o mesmo pedido com foto não duplica', async () => {
    const fields = request()
    await devices.loja1.api.createRequest(fields, jpeg(1000))
    await devices.loja1.api.createRequest(fields, jpeg(1000))
    expect((await devices.loja1.api.listRequests()).filter((r) => r.id === fields.id)).toHaveLength(1)
  })

  it('loja não pede em nome de outro nem muda o andamento; estoque não pede', async () => {
    const { id } = await create(devices.loja1)
    const forged = await devices.loja1.raw
      .from('replenishment_requests')
      .insert({ item_description: 'Item', requested_qty: 1, requested_by: devices.loja2.profile.id })
    expect(forged.error?.code).toBe(DENIED)
    expect((await setStatus(devices.loja1, id, 'entregue')).error?.code).toBe(DENIED)
    await expect(devices.estoque.api.createRequest(request(), null)).rejects.toThrow('recusou')
    expect(await find(devices.loja1, id)).toMatchObject({ status: 'pendente' })
  })

  it('entre as lojas, só quem pediu cancela, e só antes da separação', async () => {
    const mine = await create(devices.loja1)
    await expect(devices.loja2.api.cancelRequest(mine, null)).rejects.toThrow('Não deu para cancelar')
    await devices.loja1.api.cancelRequest(mine, null)
    expect(await find(devices.loja1, mine.id)).toMatchObject({ status: 'cancelada' })

    const taken = await create(devices.loja1)
    expect((await setStatus(devices.estoque, taken.id, 'em_separacao')).data).toHaveLength(1)
    await expect(devices.loja1.api.cancelRequest(taken, null)).rejects.toThrow('Não deu para cancelar')
  })

  it.each(['em_separacao', 'sem_estoque'] as const)('só o admin cancela pedido em %s, e a loja pede o item de novo', async (status) => {
    const { id } = await create(devices.loja1)
    await setStatus(devices.estoque, id, status)
    const order = (await find(devices.loja1, id))!
    for (const device of [devices.loja1, devices.loja2, devices.estoque]) {
      await expect(device.api.cancelRequest(order, 'x')).rejects.toThrow()
      expect((await setStatus(device, id, 'cancelada')).data ?? []).toEqual([])
    }
    expect(await find(devices.loja1, id)).toMatchObject({ status, canceler: null })

    await devices.admin.api.cancelRequest(order, 'Saiu de linha')
    const canceled = { status: 'cancelada', cancel_reason: 'Saiu de linha', canceler: { name: devices.admin.profile.name } }
    expect(await find(devices.loja1, id)).toMatchObject(canceled)
    const all = { from: '', to: '', status: 'cancelada', urgentOnly: false } as const
    expect((await devices.loja1.api.exportHistory(all)).find((r) => r.id === id)).toMatchObject(canceled)
    expect((await devices.loja1.api.listLogs(id)).at(-1)).toMatchObject({
      from_status: status, to_status: 'cancelada', note: 'Saiu de linha', actor: { name: devices.admin.profile.name },
    })

    const again = await create(devices.loja1)
    expect(again).toMatchObject({ status: 'pendente', item_description: order.item_description })
    expect(await find(devices.loja1, id)).toMatchObject(canceled)
  })

  it.each(['em_separacao', 'sem_estoque'] as const)('quem chega depois com a tela velha, em %s, não desfaz nem o cancelamento nem a entrega', async (status) => {
    for (const final of ['cancelada', 'entregue'] as const) {
      const { id } = await create(devices.loja1)
      await setStatus(devices.estoque, id, status)
      const order = (await find(devices.admin, id))!
      const cancel = () => devices.admin.api.cancelRequest(order, null)
      const deliver = () => devices.estoque.api.updateStatus(order, 'entregue', null)
      const [first, late] = final === 'cancelada' ? [cancel, deliver] : [deliver, cancel]
      await first()
      await expect(late()).rejects.toThrow('Outro aparelho')
      const saved = (await find(devices.loja1, id))!
      expect(saved).toMatchObject({ status: final, cancel_reason: null, canceled_by: final === 'cancelada' ? devices.admin.profile.id : null })
      expect(saved.completed_at).not.toBeNull()
    }
  })

  it('cancelar e entregar ao mesmo tempo: só um vale, e o outro fica sabendo', async () => {
    for (const cancelFirst of [true, false, true, false]) {
      const { id } = await create(devices.loja1)
      await setStatus(devices.estoque, id, 'em_separacao')
      const order = (await find(devices.admin, id))!
      const cancel = () => devices.admin.api.cancelRequest(order, null)
      const deliver = () => devices.estoque.api.updateStatus(order, 'entregue', null)
      const results = await Promise.allSettled((cancelFirst ? [cancel, deliver] : [deliver, cancel]).map((action) => action()))
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(results.find((r) => r.status === 'rejected')?.reason.message).toContain('Outro aparelho')
      const canceled = (results[0].status === 'fulfilled') === cancelFirst
      const { status } = (await find(devices.loja1, id))!
      expect(status).toBe(canceled ? 'cancelada' : 'entregue')
      expect((await devices.loja1.api.listLogs(id)).map((log) => log.to_status)).toEqual(['pendente', 'em_separacao', status])
      // Nem direto na API, sem a conferência do app, o pedido finalizado muda.
      expect((await setStatus(devices.admin, id, canceled ? 'entregue' : 'cancelada')).error?.code).toBe('23514')
    }
  })

  it('o histórico grava quem fez cada passo e não pode ser alterado', async () => {
    const { id } = await create(devices.loja1)
    await setStatus(devices.estoque, id, 'entregue')
    const logs = devices.admin.raw.from('request_logs')
    const { data } = await logs.select('actor_id, to_status').eq('request_id', id).order('created_at')
    expect(data).toEqual([
      { actor_id: devices.loja1.profile.id, to_status: 'pendente' },
      { actor_id: devices.estoque.profile.id, to_status: 'entregue' },
    ])
    const table = () => devices.admin.raw.from('request_logs')
    expect((await table().delete().eq('request_id', id)).error?.code).toBe(DENIED)
    expect((await table().update({ note: 'x' }).eq('request_id', id)).error?.code).toBe(DENIED)
    expect((await table().insert({ request_id: id, to_status: 'entregue' })).error?.code).toBe(DENIED)
  })
})

describe('estoque', () => {
  it('atende o pedido passo a passo, e a nota da falta não sobra depois da entrega', async () => {
    const { api } = devices.estoque
    let order = await create(devices.loja1)
    await api.updateStatus(order, 'em_separacao', null)
    order = (await find(devices.loja1, order.id))!
    expect(order).toMatchObject({ status: 'em_separacao', assignee: { name: devices.estoque.profile.name } })
    await api.updateStatus(order, 'sem_estoque', 'Chega sexta')
    order = (await find(devices.loja1, order.id))!
    expect(order).toMatchObject({ status: 'sem_estoque', stock_notes: 'Chega sexta' })
    await api.updateStatus(order, 'entregue', null)
    expect(await find(devices.loja1, order.id)).toMatchObject({ status: 'entregue', stock_notes: null })
    expect(await devices.loja1.api.listLogs(order.id)).toMatchObject([
      { from_status: null, to_status: 'pendente', actor: { name: devices.loja1.profile.name } },
      { from_status: 'pendente', to_status: 'em_separacao', note: null },
      { from_status: 'em_separacao', to_status: 'sem_estoque', note: 'Chega sexta' },
      { from_status: 'sem_estoque', to_status: 'entregue', note: null, actor: { name: devices.estoque.profile.name } },
    ])
  })

  it('dois aparelhos pegam o mesmo pedido: só um consegue', async () => {
    const order = await create(devices.loja1)
    const results = await Promise.allSettled(
      [devices.estoque, devices.admin].map(({ api }) => api.updateStatus(order, 'em_separacao', null)),
    )
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(results.find((r) => r.status === 'rejected')?.reason.message).toContain('Outro aparelho')
  })

  it('loja não atende pedido', async () => {
    const order = await create(devices.loja1)
    await expect(devices.loja1.api.updateStatus(order, 'entregue', null)).rejects.toThrow()
    expect(await find(devices.loja1, order.id)).toMatchObject({ status: 'pendente' })
  })
})

describe('histórico', () => {
  const all: HistoryFilter = { from: '', to: '', status: '', urgentOnly: false }
  const day = (offset: number) => {
    const date = new Date(Date.now() + offset * 86_400_000)
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
  }
  const has = async (filter: Partial<HistoryFilter>, id: string) =>
    (await devices.loja2.api.listHistory({ ...all, ...filter }, 0)).rows.some((r) => r.id === id)

  it('filtra por dia, situação e urgência', async () => {
    const fields = request({ priority: 'urgente' })
    await devices.loja1.api.createRequest(fields, null)
    expect(await has({ from: day(0), to: day(0), status: 'pendente', urgentOnly: true }, fields.id)).toBe(true)
    expect(await has({ to: day(-1) }, fields.id)).toBe(false)
    expect(await has({ from: day(1) }, fields.id)).toBe(false)
    expect(await has({ status: 'entregue' }, fields.id)).toBe(false)
    const { id } = await create(devices.loja1)
    expect(await has({}, id)).toBe(true)
    expect(await has({ urgentOnly: true }, id)).toBe(false)
  })

  // Só no local: encheria o projeto da nuvem com mais de mil pedidos.
  it.runIf(!cloud)('pagina sem repetir e exporta além do limite de mil linhas', async () => {
    // Várias lojas, com os pedidos atendidos na hora: cada conta tem limite por hora e de pendentes.
    const rows = Array.from({ length: 67 }, () => ({ item_description: `Lote ${run}`, requested_qty: 1, priority: 'urgente' }))
    for (let i = 0; i < 15; i++) {
      const shop = await createDevice(`lote${i}`, 'vendedor')
      expect((await shop.raw.from('replenishment_requests').insert(rows)).error).toBeNull()
      const done = devices.estoque.raw.from('replenishment_requests').update({ status: 'entregue' })
      expect((await done.eq('item_description', `Lote ${run}`).eq('status', 'pendente')).error).toBeNull()
    }
    const lot = (list: ReplenishmentRequest[]) => list.filter((r) => r.item_description === `Lote ${run}`)

    const first = await devices.loja1.api.listHistory(all, 0)
    const second = await devices.loja1.api.listHistory(all, 50)
    expect(first).toMatchObject({ hasMore: true })
    expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(100)
    const exported = lot(await devices.loja1.api.exportHistory(all))
    expect(exported).toHaveLength(1005)
    expect(new Set(exported.map((r) => r.id)).size).toBe(1005)
  })
})

describe('fotos', () => {
  const upload = (device: Device, folder: string, body: Blob, contentType = 'image/jpeg') =>
    device.raw.storage.from('request-photos').upload(`${folder}/${crypto.randomUUID()}.jpg`, body, { contentType })

  it('aceita até 300 KB, recusa 1 byte a mais e o que não é imagem', async () => {
    const folder = devices.loja1.profile.id
    expect((await upload(devices.loja1, folder, jpeg(MAX_PHOTO_BYTES))).error).toBeNull()
    expect((await upload(devices.loja1, folder, jpeg(MAX_PHOTO_BYTES + 1))).error).not.toBeNull()
    expect((await upload(devices.loja1, folder, new Blob(['x'], { type: 'text/html' }), 'text/html')).error).not.toBeNull()
  })

  it('só envia na própria pasta, e ninguém troca nem apaga', async () => {
    expect((await upload(devices.loja1, devices.loja2.profile.id, jpeg(10))).error).not.toBeNull()
    expect((await upload(devices.estoque, devices.estoque.profile.id, jpeg(10))).error).not.toBeNull()
    const { photo_url } = await create(devices.loja1, jpeg(1000))
    const bucket = devices.loja1.raw.storage.from('request-photos')
    expect((await bucket.update(photo_url!, jpeg(20), { contentType: 'image/jpeg' })).error).not.toBeNull()
    await bucket.remove([photo_url!])
    // O endereço temporário do app abre em outro aparelho e devolve a foto intacta.
    const photo = await fetch(await devices.estoque.api.photoSrc(photo_url!))
    expect((await photo.arrayBuffer()).byteLength).toBe(1000)
  })
})

describe('tempo real', () => {
  it(`pedido e falta chegam em menos de ${MAX_REALTIME_MS} ms`, async () => {
    const estoque = await listen(devices.estoque.api)
    const loja = await listen(devices.loja1.api)
    const measure = async (listener: typeof loja, action: () => PromiseLike<unknown>) => {
      const arrived = new Map<typeof loja, number>()
      for (const each of [estoque, loja]) {
        each.onChange.mockReset().mockImplementationOnce(() => void arrived.set(each, performance.now()))
      }
      const start = performance.now()
      await action()
      // Espera os dois: um aviso atrasado desta etapa não pode contar como o da próxima.
      await vi.waitFor(() => expect(arrived.size).toBe(2), { timeout: 10_000, interval: 10 })
      return Math.round(arrived.get(listener)! - start)
    }

    const times = { pedido: [] as number[], falta: [] as number[] }
    for (let i = 0; i < 5; i++) {
      const fields = request()
      times.pedido.push(await measure(estoque, () => devices.loja1.api.createRequest(fields, null)))
      times.falta.push(await measure(loja, () => setStatus(devices.estoque, fields.id, 'sem_estoque')))
    }
    estoque.stop()
    loja.stop()
    console.log(`Tempo real (${cloud ? 'nuvem' : 'local'}), em ms, do toque ao aviso:`, JSON.stringify(times))
    expect(Math.max(...times.pedido, ...times.falta)).toBeLessThan(MAX_REALTIME_MS)
  }, 90_000)

  it('sair e assinar de novo na mesma hora continua recebendo', async () => {
    const { api } = devices.estoque
    const first = await listen(api)
    first.stop()
    const second = await listen(api)
    await create(devices.loja1)
    await vi.waitFor(() => expect(second.onChange).toHaveBeenCalled(), { timeout: 10_000 })
    second.stop()
  }, 40_000)

  it('sem login não recebe nenhum dado', async () => {
    const received = vi.fn()
    const joined = vi.fn()
    const anon = client(server.publishableKey)
    anon
      .channel('intruso')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'replenishment_requests' }, received)
      .subscribe(joined)
    // Aceito ou recusado, o servidor precisa ter respondido antes de o pedido ser criado.
    await vi.waitFor(() => expect(joined).toHaveBeenCalled(), { timeout: 15_000 })
    const estoque = await listen(devices.estoque.api)
    await create(devices.loja1)
    await vi.waitFor(() => expect(estoque.onChange).toHaveBeenCalled(), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, cloud ? 3000 : 300))
    // A nuvem pode mandar um aviso de acesso negado, vazio; o que não pode vir é a linha.
    for (const [payload] of received.mock.calls) expect(payload.new).toEqual({})
    estoque.stop()
    await anon.removeAllChannels()
  }, 40_000)
})

describe('canal de pedidos', () => {
  /** Primeira resposta do servidor ao pedido de entrar no canal. */
  const join = async (db: SupabaseClient, topic: string, isPrivate: boolean) => {
    const channel = db.channel(topic, { config: { private: isPrivate } })
    const status = await new Promise<string>((resolve) => channel.subscribe(resolve))
    await db.removeChannel(channel)
    return status
  }

  it('sem login ninguém entra, e uma conta só entra no canal de pedidos', async () => {
    const anon = client(server.publishableKey)
    expect(await join(anon, 'pedidos', true)).toBe('CHANNEL_ERROR')
    expect(await join(devices.loja1.raw, 'pedidos', true)).toBe('SUBSCRIBED')
    expect(await join(devices.loja1.raw, 'outro', true)).toBe('CHANNEL_ERROR')
    for (const db of [anon, devices.loja1.raw]) {
      const open = await join(db, 'pedidos', false)
      // A chave é virada à mão no painel: enquanto não for, só avisa.
      if (cloud && open === 'SUBSCRIBED') console.warn('Falta desligar "Allow public access" em Realtime Settings (ver README).')
      else expect(open).toBe('CHANNEL_ERROR')
    }
  }, 40_000)
})

// Só no local: confere o próprio servidor de teste, que fica aberto no Wi-Fi.
describe.runIf(!cloud)('servidor local', () => {
  const send = async (method: string, path: string, body: string) => {
    const token = (await devices.loja1.raw.auth.getSession()).data.session!.access_token
    const headers = { apikey: server.publishableKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    return fetch(`${server.url}/storage/v1/${path}`, { method, headers, body })
  }

  it.each([['POST', 'object/sign/request-photos/x.jpg'], ['DELETE', 'object/request-photos']])('%s %s com corpo inválido responde 400 e não vai ao log', async (method, path) => {
    vi.mocked(console.error).mockClear()
    for (const body of ['\u001b[31m\nfalso', 'null']) expect((await send(method, path, body)).status).toBe(400)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('texto de cliente que chega ao log perde os caracteres de controle', async () => {
    const path = `${devices.loja1.profile.id}/${crypto.randomUUID()}.jpg`
    const bucket = devices.loja1.raw.storage.from('request-photos')
    expect((await bucket.upload(path, jpeg(10), { cacheControl: 'x\n\u001b[31mfalso' })).error).toBeNull()
    vi.mocked(console.error).mockClear()
    await bucket.download(path)
    const logged = vi.mocked(console.error).mock.calls.flat()
    expect(logged.join(' ')).toContain('falso')
    for (const part of logged) expect(part).toEqual(expect.not.stringMatching(/\p{C}/u))
  })
})

describe('desativar aparelho', () => {
  it('perde o acesso com a tela aberta, não entra de novo e volta quando reativado', async () => {
    const { api, raw, profile, username, password } = await createDevice('perdido', 'vendedor')
    await api.createRequest(request(), null)
    const onSession = vi.fn()
    api.onSessionChange(onSession)

    await devices.admin.api.setUserActive(profile.id, false)
    // O token antigo ainda vale por até 1 h: quem corta o acesso na hora é a RLS.
    expect((await raw.from('replenishment_requests').select('id')).data).toEqual([])
    expect((await raw.from('replenishment_requests').insert({ item_description: 'Item', requested_qty: 1 })).error?.code).toBe(DENIED)
    expect((await raw.auth.refreshSession()).error).not.toBeNull()
    // Quem erra a senha não descobre que a conta está desativada.
    const guess = await raw.auth.signInWithPassword({ email: `${username}@aparelho.internal`, password: 'senha-errada' })
    expect(guess.error?.code).toBe('invalid_credentials')
    await api.listRequests()
    await vi.waitFor(() => expect(onSession).toHaveBeenLastCalledWith(null))
    await expect(newApi().signIn(username, password)).rejects.toThrow('desativado')

    await devices.admin.api.setUserActive(profile.id, true)
    const back = await newApi().signIn(username, password)
    expect(back).toMatchObject({ id: profile.id, active: true })
    await devices.admin.api.setUserActive(profile.id, false)
  }, 40_000)

  it('administrador não desativa a si mesmo', async () => {
    await expect(devices.admin.api.setUserActive(devices.admin.profile.id, false)).rejects.toThrow('própria conta')
  })
})
