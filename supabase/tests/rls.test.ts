import { readdirSync, readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { supabaseStub } from './supabase-stub'

const V1 = '00000000-0000-4000-8000-000000000001'
const V2 = '00000000-0000-4000-8000-000000000002'
const EST = '00000000-0000-4000-8000-000000000003'
const ADM = '00000000-0000-4000-8000-000000000004'
const OFF = '00000000-0000-4000-8000-000000000005'
const NO_PROFILE = '00000000-0000-4000-8000-000000000006'
const REQ = '00000000-0000-4000-8000-0000000000aa'
const DENIED = '42501'

const db = new PGlite()
const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

type Row = Record<string, unknown>

/** Roda como o papel e o usuário dados; um erro desfaz só este comando. */
async function run(role: string, uid: string | null, sql: string): Promise<Row[]> {
  await db.exec('savepoint cmd')
  try {
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(uid ? { sub: uid, session_id: uid } : {})])
    await db.exec(`set local role ${role}`)
    const { rows } = await db.query<Row>(sql)
    await db.exec('reset role')
    return rows
  } catch (error) {
    await db.exec('rollback to savepoint cmd')
    throw error
  }
}
const as = (uid: string, sql: string) => run('authenticated', uid, sql)
const root = async (sql: string) => (await db.query<Row>(sql)).rows
const code = (promise: Promise<unknown>) => promise.then(() => 'permitido', (error) => error.code)

const newRequest = "insert into replenishment_requests (item_description, requested_qty) values ('Item fictício', 5) returning *"
const setStatus = (status: string) =>
  `update replenishment_requests set status = '${status}' where id = '${REQ}' returning status`
const upload = (folder: string, bucket = 'request-photos') =>
  `insert into storage.objects (bucket_id, name) values ('${bucket}', '${folder}/foto.jpg')`

beforeAll(async () => {
  await db.exec(supabaseStub)
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
    await db.exec(file(`../migrations/${name}`))
  }
  await db.exec(`
    insert into auth.users select unnest(array['${V1}','${V2}','${EST}','${ADM}','${OFF}','${NO_PROFILE}']::uuid[]);
    insert into profiles (id, name, username, role, active) values
      ('${V1}', 'Balcão 1', 'balcao-1', 'vendedor', true),
      ('${V2}', 'Balcão 2', 'balcao-2', 'vendedor', true),
      ('${EST}', 'Estoque 1', 'estoque-1', 'estoquista', true),
      ('${ADM}', 'Admin', 'admin', 'admin', true),
      ('${OFF}', 'Antigo', 'antigo', 'admin', false);
    -- Uma sessão por conta, com o mesmo id dela.
    insert into auth.sessions (id, user_id) select id, id from auth.users;
  `)
}, 60_000)

afterAll(() => db.close())

beforeEach(async () => {
  await db.exec('begin')
  await run(
    'postgres',
    V1,
    `insert into replenishment_requests (id, item_description, requested_qty, created_at, updated_at)
     values ('${REQ}', 'Item fictício', 5, now() - interval '1 hour', now() - interval '1 hour')`,
  )
  await root(upload(V1))
})
afterEach(async () => {
  await db.exec('rollback')
})

describe('sem acesso', () => {
  it('anon é barrado em todas as tabelas e na função interna', async () => {
    for (const table of ['profiles', 'replenishment_requests', 'request_logs']) {
      expect(await code(run('anon', null, `select * from ${table}`))).toBe(DENIED)
      expect(await code(run('anon', null, `delete from ${table}`))).toBe(DENIED)
    }
    expect(await code(run('anon', null, newRequest))).toBe(DENIED)
    expect(await code(run('anon', null, setStatus('entregue')))).toBe(DENIED)
    expect(await code(run('anon', null, 'select private.active_role()'))).toBe(DENIED)
  })

  it('anon não lê, envia nem apaga fotos', async () => {
    expect(await run('anon', null, 'select * from storage.objects')).toEqual([])
    expect(await code(run('anon', null, upload(V1)))).toBe(DENIED)
    expect(await run('anon', null, 'delete from storage.objects returning id')).toEqual([])
  })

  it.each([['conta inativa', OFF], ['conta sem perfil', NO_PROFILE]])('%s é barrada', async (_, uid) => {
    for (const table of ['profiles', 'replenishment_requests', 'request_logs', 'storage.objects']) {
      expect(await as(uid, `select * from ${table}`)).toEqual([])
    }
    expect(await code(as(uid, newRequest))).toBe(DENIED)
    expect(await as(uid, setStatus('entregue'))).toEqual([])
    expect(await code(as(uid, upload(uid)))).toBe(DENIED)
  })

  it('ninguém apaga nada nem grava em perfis ou no histórico', async () => {
    for (const uid of [V1, EST, ADM]) {
      for (const table of ['profiles', 'replenishment_requests', 'request_logs']) {
        expect(await code(as(uid, `delete from ${table}`))).toBe(DENIED)
        expect(await code(as(uid, `truncate ${table} cascade`))).toBe(DENIED)
      }
      expect(await code(as(uid, "update profiles set role = 'admin'"))).toBe(DENIED)
      expect(
        await code(as(uid, `insert into profiles (id, name, username) values ('${NO_PROFILE}', 'X', 'x')`)),
      ).toBe(DENIED)
      expect(await code(as(uid, "update request_logs set note = 'x'"))).toBe(DENIED)
      expect(
        await code(
          as(uid, `insert into request_logs (request_id, actor_id, to_status) values ('${REQ}', '${uid}', 'entregue')`),
        ),
      ).toBe(DENIED)
    }
  })
})

describe('criar pedido', () => {
  it.each([['vendedor', V1], ['admin', ADM]])('%s cria em nome próprio, pendente e com log', async (_, uid) => {
    const [request] = await as(uid, newRequest)
    expect(request).toMatchObject({ requested_by: uid, status: 'pendente', priority: 'normal', completed_at: null })
    expect(await as(uid, `select * from request_logs where request_id = '${request.id}'`)).toMatchObject([
      { actor_id: uid, from_status: null, to_status: 'pendente' },
    ])
  })

  it('reenviar com o mesmo id não duplica', async () => {
    const sql = `insert into replenishment_requests (id, item_description, requested_qty) values ('${NO_PROFILE}', 'Item', 1)`
    await as(V1, sql)
    expect(await code(as(V1, sql))).toBe('23505')
  })

  it('foto do pedido só pode vir da própria pasta', async () => {
    const sql = (folder: string) =>
      `insert into replenishment_requests (item_description, requested_qty, photo_url) values ('Item', 1, '${folder}/foto.jpg')`
    expect(await code(as(V1, sql(V1)))).toBe('permitido')
    expect(await code(as(V1, sql(V2)))).toBe(DENIED)
  })

  it('estoquista não cria', async () => {
    expect(await code(as(EST, newRequest))).toBe(DENIED)
  })

  it.each([
    ['requested_by', `'${V2}'`],
    ['status', "'entregue'"],
    ['created_at', "'2020-01-01'"],
    ['completed_at', 'now()'],
    ['stock_notes', "'x'"],
  ])('vendedor não envia %s', async (column, value) => {
    const sql = `insert into replenishment_requests (item_description, requested_qty, ${column}) values ('Item', 1, ${value})`
    expect(await code(as(V1, sql))).toBe(DENIED)
  })

  it('a policy barra pedido em nome de outro mesmo se o grant for ampliado', async () => {
    await root('grant insert on replenishment_requests to authenticated')
    const sql = (columns: string, values: string) =>
      `insert into replenishment_requests (item_description, requested_qty, ${columns}) values ('Item', 1, ${values})`
    expect(await code(as(V1, sql('requested_by', `'${V2}'`)))).toBe(DENIED)
    expect(await code(as(V1, sql('status', "'entregue'")))).toBe(DENIED)
  })

  it.each([
    ['descrição em branco', "' \n '", '1', '0'],
    ['descrição longa', "repeat('x', 201)", '1', '0'],
    ['quantidade zero', "'Item'", '0', '0'],
    ['saldo negativo', "'Item'", '1', '-1'],
  ])('recusa %s', async (_, description, requested, current) => {
    const sql = `insert into replenishment_requests (item_description, requested_qty, current_qty)
      values (${description}, ${requested}, ${current})`
    expect(await code(as(V1, sql))).toBe('23514')
  })
})

describe('limite de 100 pedidos por conta: pendentes e na última hora', () => {
  const lot = (size: number) =>
    `insert into replenishment_requests (item_description, requested_qty) select 'Lote', 1 from generate_series(1, ${size})`

  const age = () => root(`update replenishment_requests set created_at = now() - interval '61 minutes' where status <> 'entregue'`)

  // REQ, criado antes de cada teste, já conta um.
  it('recusa o 101º, mesmo em lote, sem atingir as outras contas', async () => {
    expect(await code(as(V1, lot(100)))).toBe('P0001')
    await as(V1, lot(99))
    await age()
    expect(await code(as(V1, newRequest))).toBe('P0001')
    expect(await code(as(V2, newRequest))).toBe('permitido')
    await as(EST, setStatus('entregue'))
    expect(await code(as(V1, newRequest))).toBe('permitido')
  })

  it('criar e cancelar em sequência também tem limite, que passa depois de uma hora', async () => {
    await as(V1, lot(99))
    await as(V1, "update replenishment_requests set status = 'cancelada' where item_description = 'Lote'")
    // O 100º da hora: REQ nasceu há uma hora e já não conta.
    expect(await code(as(V1, newRequest))).toBe('permitido')
    expect(await code(as(V1, newRequest))).toBe('P0001')
    expect(await code(as(V2, newRequest))).toBe('permitido')
    await root('alter table replenishment_requests disable trigger before_request_update')
    await age()
    expect(await code(as(V1, newRequest))).toBe('permitido')
  })

  it('no limite, reenviar um pedido já gravado continua sendo id repetido', async () => {
    await as(V1, lot(99))
    const again = `insert into replenishment_requests (id, item_description, requested_qty) values ('${REQ}', 'Item fictício', 5)`
    expect(await code(as(V1, again))).toBe('23505')
  })

  it('SQL sem usuário não tem limite', async () => {
    // O histórico exige um autor, que aqui não existe.
    await root('alter table replenishment_requests disable trigger log_request_status')
    await db.query("select set_config('request.jwt.claims', '', true)")
    const sql = `insert into replenishment_requests (item_description, requested_qty, requested_by) select 'Lote', 1, '${V1}' from generate_series(1, 101)`
    expect(await code(root(sql))).toBe('permitido')
  })
})

describe('vendedor', () => {
  it('cancela o próprio pedido pendente', async () => {
    expect(await as(V1, setStatus('cancelada'))).toEqual([{ status: 'cancelada' }])
    const [request] = await root(`select completed_at is not null as done from replenishment_requests where id = '${REQ}'`)
    expect(request.done).toBe(true)
    expect(await root(`select actor_id from request_logs where to_status = 'cancelada'`)).toEqual([{ actor_id: V1 }])
  })

  it('não cancela pedido de outro', async () => {
    expect(await as(V2, setStatus('cancelada'))).toEqual([])
  })

  it.each(['em_separacao', 'sem_estoque', 'entregue'])('não cancela o próprio pedido em %s', async (status) => {
    await as(EST, setStatus(status))
    expect(await as(V1, setStatus('cancelada'))).toEqual([])
    expect(await root(`select status from replenishment_requests where id = '${REQ}'`)).toEqual([{ status }])
  })

  it.each(['pendente', 'em_separacao', 'entregue', 'sem_estoque'])('não muda o status para %s', async (status) => {
    expect(await code(as(V1, setStatus(status)))).toBe(DENIED)
  })

  it.each([
    ['stock_notes', "'x'"],
    ['cancel_reason', "'x'"],
    ['canceled_by', `'${V2}'`],
    ['assigned_to', `'${V1}'`],
    ['requested_qty', '99'],
    ['item_description', "'Outro'"],
  ])('não altera %s ao cancelar', async (column, value) => {
    const sql = `update replenishment_requests set status = 'cancelada', ${column} = ${value} where id = '${REQ}'`
    expect(await code(as(V1, sql))).toBe(DENIED)
  })
})

describe('estoquista e admin', () => {
  it('não registra o atendimento em nome de outro', async () => {
    await as(EST, `update replenishment_requests set status = 'em_separacao', assigned_to = '${ADM}' where id = '${REQ}'`)
    expect(await as(V1, `select assigned_to from replenishment_requests where id = '${REQ}'`)).toEqual([{ assigned_to: EST }])
  })

  it.each([['estoquista', EST], ['admin', ADM]])('%s atende o pedido e cada passo vira log', async (_, uid) => {
    await as(
      uid,
      `update replenishment_requests set status = 'em_separacao', assigned_to = '${uid}' where id = '${REQ}'`,
    )
    await as(uid, `update replenishment_requests set status = 'sem_estoque', stock_notes = 'Acabou' where id = '${REQ}'`)
    await as(uid, `update replenishment_requests set stock_notes = 'Chegou' where id = '${REQ}'`)
    await as(uid, setStatus('entregue'))

    const [request] = await as(
      V1,
      `select assigned_to, updated_at > created_at as touched, completed_at is not null as done
       from replenishment_requests where id = '${REQ}'`,
    )
    expect(request).toEqual({ assigned_to: uid, touched: true, done: true })
    const logs = await as(V1, `select actor_id, from_status, to_status, note from request_logs where from_status is not null`)
    expect(logs).toHaveLength(3)
    expect(logs).toEqual(
      expect.arrayContaining([
        { actor_id: uid, from_status: 'pendente', to_status: 'em_separacao', note: null },
        { actor_id: uid, from_status: 'em_separacao', to_status: 'sem_estoque', note: 'Acabou' },
        { actor_id: uid, from_status: 'sem_estoque', to_status: 'entregue', note: 'Chegou' },
      ]),
    )
  })

  it('só o admin cancela pedido alheio', async () => {
    expect(await code(as(EST, setStatus('cancelada')))).toBe(DENIED)
    expect(await as(ADM, setStatus('cancelada'))).toEqual([{ status: 'cancelada' }])
  })

  it.each(['em_separacao', 'sem_estoque'])('só o admin cancela pedido em %s, e fica gravado quem, quando e por quê', async (status) => {
    await as(EST, `update replenishment_requests set status = '${status}', stock_notes = 'Chega sexta' where id = '${REQ}'`)
    expect(await code(as(EST, setStatus('cancelada')))).toBe(DENIED)
    expect(await code(as(ADM, `update replenishment_requests set status = 'cancelada', canceled_by = '${EST}' where id = '${REQ}'`))).toBe(DENIED)
    await as(ADM, `update replenishment_requests set status = 'cancelada', cancel_reason = 'Saiu de linha' where id = '${REQ}'`)
    expect(
      await as(V1, `select status, canceled_by, cancel_reason, assigned_to, stock_notes, completed_at is not null as done from replenishment_requests where id = '${REQ}'`),
    ).toEqual([{ status: 'cancelada', canceled_by: ADM, cancel_reason: 'Saiu de linha', assigned_to: EST, stock_notes: 'Chega sexta', done: true }])
    expect(await as(V1, "select actor_id, from_status, note from request_logs where to_status = 'cancelada'")).toEqual([
      { actor_id: ADM, from_status: status, note: 'Saiu de linha' },
    ])
    for (const next of ['pendente', 'em_separacao', 'sem_estoque', 'entregue']) {
      expect(await code(as(ADM, setStatus(next)))).toBe('23514')
    }
  })

  it('motivo sem cancelamento não fica gravado', async () => {
    await as(EST, `update replenishment_requests set status = 'em_separacao', cancel_reason = 'x' where id = '${REQ}'`)
    expect(await root(`select cancel_reason, canceled_by from replenishment_requests where id = '${REQ}'`)).toEqual([{ cancel_reason: null, canceled_by: null }])
  })

  it('não alteram o que o vendedor escreveu', async () => {
    for (const uid of [EST, ADM]) {
      expect(await code(as(uid, 'update replenishment_requests set requested_qty = 1'))).toBe(DENIED)
    }
  })

  it('transições inválidas são recusadas', async () => {
    await as(ADM, setStatus('em_separacao'))
    expect(await code(as(ADM, setStatus('pendente')))).toBe('23514')
    await as(ADM, setStatus('sem_estoque'))
    expect(await code(as(ADM, setStatus('pendente')))).toBe('23514')
    await as(ADM, setStatus('entregue'))
    expect(await code(as(ADM, setStatus('em_separacao')))).toBe('23514')
    expect(await code(as(ADM, setStatus('cancelada')))).toBe('23514')
    expect(await code(as(ADM, `update replenishment_requests set stock_notes = 'x' where id = '${REQ}'`))).toBe('23514')
  })
})

describe('fotos', () => {
  it('bucket é privado, com limite de tamanho e só imagens', async () => {
    expect(await root('select public, file_size_limit, allowed_mime_types from storage.buckets')).toEqual([
      { public: false, file_size_limit: 307200, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'] },
    ])
  })

  it('vendedor e admin enviam só na própria pasta; todos os ativos leem', async () => {
    await as(V1, upload(V1))
    await as(ADM, upload(ADM))
    expect(await code(as(V1, upload(V2)))).toBe(DENIED)
    expect(await code(as(EST, upload(EST)))).toBe(DENIED)
    expect(await as(EST, 'select * from storage.objects')).toHaveLength(3)
  })

  it('as policies não alcançam outros buckets', async () => {
    await root("insert into storage.buckets (id, name) values ('outro', 'outro')")
    await root(upload(V1, 'outro'))
    expect(await code(as(V1, upload(V1, 'outro')))).toBe(DENIED)
    expect(await as(V1, "select * from storage.objects where bucket_id = 'outro'")).toEqual([])
  })

  it('ninguém troca nem apaga foto', async () => {
    for (const uid of [V1, ADM]) {
      expect(await as(uid, "update storage.objects set name = 'x' returning id")).toEqual([])
      expect(await as(uid, 'delete from storage.objects returning id')).toEqual([])
    }
  })
})

describe('perfis e tempo real', () => {
  it('service_role cria e desativa perfis', async () => {
    await run('service_role', null, `insert into profiles (id, name, username) values ('${NO_PROFILE}', 'Novo', 'novo')`)
    await run('service_role', null, `update profiles set active = false where id = '${V1}'`)
    expect(await as(V1, 'select * from profiles')).toEqual([])
  })

  it.each(['Balcao', 'balcao 1', '-balcao', 'balcao--1', ''])('recusa o usuário "%s"', async (username) => {
    const sql = `insert into profiles (id, name, username) values ('${NO_PROFILE}', 'Novo', '${username}')`
    expect(await code(root(sql))).toBe('23514')
  })

  it('pedidos estão na publicação do Realtime', async () => {
    expect(await root("select tablename from pg_publication_tables where pubname = 'supabase_realtime'")).toEqual([
      { tablename: 'replenishment_requests' },
    ])
  })
})

describe('sessões e aparelhos com notificação', () => {
  beforeEach(() => root('delete from auth.sessions'))

  const session = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`
  const login = (uid: string, n: number) => root(`insert into auth.sessions (id, user_id) values ('${session(n)}', '${uid}')`)
  /** Como a função push grava. O número maior é o mais novo. */
  const register = (uid: string, endpoint: number, sessionNumber: number | null = null) =>
    run(
      'service_role',
      null,
      `insert into push_subscriptions (endpoint, p256dh, auth, profile_id, session_id, created_at)
       values ('${endpoint}', 'x', 'x', '${uid}', ${sessionNumber === null ? 'null' : `'${session(sessionNumber)}'`}, now() + interval '${endpoint} seconds')
       on conflict (endpoint) do update set profile_id = excluded.profile_id, session_id = excluded.session_id, created_at = excluded.created_at`,
    )
  const endpoints = async (uid: string) =>
    (await root(`select endpoint from push_subscriptions where profile_id = '${uid}'`)).map((row) => Number(row.endpoint)).sort((a, b) => a - b)

  it('acesso de sessão encerrada não volta a valer quando a conta é reativada', async () => {
    await login(V1, 1)
    const read = (claims: object) =>
      root(`select set_config('request.jwt.claims', '${JSON.stringify({ sub: V1, ...claims })}', true)`).then(() => root('select private.active_role() as role'))
    expect(await read({ session_id: session(1) })).toEqual([{ role: 'vendedor' }])
    for (const active of [false, true]) await run('service_role', null, `update profiles set active = ${active} where id = '${V1}'`)
    expect(await read({ session_id: session(1) })).toEqual([{ role: null }])
    expect(await read({})).toEqual([{ role: null }])
    await login(V1, 2)
    expect(await read({ session_id: session(2) })).toEqual([{ role: 'vendedor' }])
  })

  it('a sessão que termina leva só a própria inscrição', async () => {
    await login(V1, 1)
    await login(V1, 2)
    await register(V1, 1, 1)
    await register(V1, 2, 2)
    await root(`delete from auth.sessions where id = '${session(1)}'`)
    expect(await endpoints(V1)).toEqual([2])
  })

  it('mantém as 10 mais novas por conta; confirmar de novo e trocar de conta não derrubam outra', async () => {
    for (let n = 1; n <= 10; n++) await register(V1, n)
    await register(V1, 5)
    expect(await endpoints(V1)).toHaveLength(10)
    await register(V1, 11)
    expect(await endpoints(V1)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

    for (let n = 21; n <= 30; n++) await register(V2, n)
    await register(V2, 11)
    expect(await endpoints(V1)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(await endpoints(V2)).toEqual([11, 22, 23, 24, 25, 26, 27, 28, 29, 30])
  })

  it('perfil inativo não inscreve aparelho', async () => {
    expect(await code(register(OFF, 1))).toBe(DENIED)
  })

  it.each([['desativar', V1, false], ['reativar', OFF, true]])('%s encerra as sessões e apaga as inscrições só da conta', async (_, uid, active) => {
    await login(V2, 2)
    await register(V2, 2, 2)
    // A inscrição antiga, sem sessão, também sai.
    if (!active) await register(uid, 1)
    await login(uid, 1)
    await run('service_role', null, `update profiles set name = 'Outro nome', active = ${!active} where id = '${uid}'`)
    expect(await root(`select from auth.sessions where user_id = '${uid}'`)).toHaveLength(1)
    await run('service_role', null, `update profiles set active = ${active} where id = '${uid}'`)
    expect(await root('select user_id from auth.sessions')).toEqual([{ user_id: V2 }])
    expect([await endpoints(uid), await endpoints(V2)]).toEqual([[], [2]])
  })

  it('a migração mantém as inscrições que já existiam', async () => {
    const old = new PGlite()
    await old.exec(supabaseStub)
    for (const name of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
      if (name === '20261225000000_limites_e_sessoes.sql') {
        await old.exec(`
          insert into auth.users values ('${V1}');
          insert into profiles (id, name, username) values ('${V1}', 'Balcão 1', 'balcao-1');
          insert into push_subscriptions (endpoint, p256dh, auth, profile_id) values ('antiga', 'x', 'x', '${V1}')`)
      }
      await old.exec(file(`../migrations/${name}`))
    }
    expect((await old.query('select endpoint, session_id from push_subscriptions')).rows).toEqual([{ endpoint: 'antiga', session_id: null }])
    await old.close()
  }, 60_000)
})

describe('canal privado do Realtime', () => {
  it.each([
    ['conta ativa no canal de pedidos', 'authenticated', V1, 'pedidos', 1],
    ['conta ativa em outro canal', 'authenticated', V1, 'outro', 0],
    ['conta inativa', 'authenticated', OFF, 'pedidos', 0],
    ['conta sem perfil', 'authenticated', NO_PROFILE, 'pedidos', 0],
    ['anônimo', 'anon', null, 'pedidos', 0],
  ])('%s', async (_, role, uid, topic, visible) => {
    await root(`insert into realtime.messages (topic, extension) values ('${topic}', 'broadcast')`)
    await root(`select set_config('realtime.topic', '${topic}', true)`)
    expect(await run(role, uid, 'select topic from realtime.messages')).toHaveLength(visible)
    // Os avisos saem do banco: nenhum cliente escreve no canal.
    expect(await code(run(role, uid, "insert into realtime.messages (topic, extension) values ('pedidos', 'broadcast')"))).toBe(DENIED)
  })
})

describe('limpeza do QA na nuvem', () => {
  const clean = () => db.exec(file('../qa-limpeza.sql'))
  const count = async (table: string) => (await root(`select id from ${table}`)).length

  it('apaga só o que as contas qa- criaram', async () => {
    await run('postgres', V2, newRequest)
    await root(`update profiles set username = 'qa-loja1' where id = '${V1}'`)
    await as(V1, setStatus('cancelada'))
    await clean()
    expect(await root('select requested_by from replenishment_requests')).toEqual([{ requested_by: V2 }])
    expect(await count('request_logs')).toBe(1)
    expect(await root(`select id from profiles where id = '${V1}' union all select id from auth.users where id = '${V1}'`)).toEqual([])
    expect(await count('profiles')).toBe(4)
  })

  it('não apaga nada se um pedido real depende de uma conta qa-', async () => {
    await run('postgres', V2, newRequest)
    await root(`update profiles set username = 'qa-estoque' where id = '${EST}'`)
    await as(EST, "update replenishment_requests set status = 'entregue'")
    await db.exec('savepoint limpeza')
    expect(await code(clean())).toBe('23503')
    await db.exec('rollback to savepoint limpeza')
    expect([await count('replenishment_requests'), await count('request_logs'), await count('profiles')]).toEqual([2, 4, 5])
  })
})
