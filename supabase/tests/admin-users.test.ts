import { beforeEach, expect, it, vi } from 'vitest'

const ADM = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'

const auth = {
  getUser: vi.fn(),
  admin: { generateLink: vi.fn(), createUser: vi.fn(), deleteUser: vi.fn(), updateUserById: vi.fn() },
}
const insert = vi.fn()
const update = vi.fn()
const caller = vi.fn()
const updated = vi.fn()

vi.mock('npm:@supabase/supabase-js@2', () => ({
  createClient: () => ({
    auth,
    from: () => ({
      insert,
      select: () => ({ eq: () => ({ maybeSingle: caller }) }),
      update: (values: unknown) => {
        update(values)
        return { eq: () => ({ select: () => ({ maybeSingle: updated }) }) }
      },
    }),
  }),
}))

vi.mock('npm:@supabase/supabase-js@2/cors', () => import('@supabase/supabase-js/cors'))

let handler: (req: Request) => Promise<Response>
vi.stubGlobal('Deno', {
  env: { get: () => undefined },
  serve: (fn: typeof handler) => {
    handler = fn
  },
})
// Caminho em variável para o tsc do app não checar código do Deno.
const path = '../functions/admin-users/index.ts'
await import(path)

async function call(body: unknown, headers: HeadersInit = { Authorization: 'Bearer t' }) {
  const res = await handler(new Request('http://x', { method: 'POST', headers, body: JSON.stringify(body) }))
  return [res.status, await res.json()]
}
const password = crypto.randomUUID()
const user = { action: 'create', name: 'Balcão 1', username: 'Balcão 1', password, role: 'vendedor' }

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  auth.getUser.mockResolvedValue({ data: { user: { id: ADM } }, error: null })
  caller.mockResolvedValue({ data: { role: 'admin', active: true }, error: null })
  auth.admin.createUser.mockResolvedValue({ data: { user: { id: OTHER } }, error: null })
  auth.admin.deleteUser.mockResolvedValue({ error: null })
  auth.admin.updateUserById.mockResolvedValue({ error: null })
  insert.mockResolvedValue({ error: null })
  updated.mockResolvedValue({ data: { id: OTHER }, error: null })
})

it('responde ao OPTIONS com CORS', async () => {
  const res = await handler(new Request('http://x', { method: 'OPTIONS' }))
  expect(res.status).toBe(204)
  expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
})

it('só admin ativo passa', async () => {
  expect((await call(user, {}))[0]).toBe(401)
  auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'x' } })
  expect((await call(user))[0]).toBe(401)
  for (const data of [null, { role: 'admin', active: false }, { role: 'estoquista', active: true }]) {
    caller.mockResolvedValueOnce({ data, error: null })
    expect((await call(user))[0]).toBe(403)
  }
  expect(auth.admin.createUser).not.toHaveBeenCalled()
})

it('cria com e-mail interno confirmado', async () => {
  expect(await call(user)).toEqual([200, { ok: true }])
  expect(auth.admin.createUser).toHaveBeenCalledWith({
    email: 'balcao-1@aparelho.internal',
    password,
    email_confirm: true,
  })
  expect(insert).toHaveBeenCalledWith({ id: OTHER, name: 'Balcão 1', username: 'balcao-1', role: 'vendedor' })
})

it.each([{ name: ' ' }, { username: '!!' }, { password: '1234567' }, { role: 'dono' }, { action: 'x' }])(
  'recusa %o',
  async (change) => {
    expect((await call({ ...user, ...change }))[0]).toBe(400)
    expect(auth.admin.createUser).not.toHaveBeenCalled()
  },
)

it('avisa quando o usuário já existe', async () => {
  auth.admin.createUser.mockResolvedValue({ data: { user: null }, error: { code: 'email_exists', message: 'x' } })
  expect((await call(user))[0]).toBe(409)
  expect(auth.admin.deleteUser).not.toHaveBeenCalled()
})

it('sem conseguir conferir o perfil, não apaga a conta existente', async () => {
  auth.admin.createUser.mockResolvedValue({ data: { user: null }, error: { code: 'email_exists', message: 'x' } })
  caller.mockResolvedValueOnce({ data: { role: 'admin', active: true }, error: null })
  caller.mockResolvedValueOnce({ data: null, error: { message: 'rede' } })
  expect((await call(user))[0]).toBe(409)
  expect(auth.admin.deleteUser).not.toHaveBeenCalled()
})

it('apaga do Auth se o perfil falhar, sem vazar o erro', async () => {
  insert.mockResolvedValue({ error: { message: 'detalhe interno' } })
  const [status, body] = await call(user)
  expect(status).toBe(500)
  expect(JSON.stringify(body)).not.toContain('detalhe interno')
  expect(auth.admin.deleteUser).toHaveBeenCalledWith(OTHER)
})

it('desativa e bane; reativa e desbane', async () => {
  expect(await call({ action: 'set-active', id: OTHER, active: false })).toEqual([200, { ok: true }])
  expect(update).toHaveBeenLastCalledWith({ active: false })
  expect(auth.admin.updateUserById).toHaveBeenLastCalledWith(OTHER, { ban_duration: '876000h' })
  expect(await call({ action: 'set-active', id: OTHER, active: true })).toEqual([200, { ok: true }])
  expect(update).toHaveBeenLastCalledWith({ active: true })
  expect(auth.admin.updateUserById).toHaveBeenLastCalledWith(OTHER, { ban_duration: 'none' })
})

it('o admin não desativa a si próprio', async () => {
  expect((await call({ action: 'set-active', id: ADM, active: false }))[0]).toBe(400)
  expect(update).not.toHaveBeenCalled()
})
