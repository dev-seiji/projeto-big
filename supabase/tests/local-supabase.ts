/**
 * Supabase local só para testes: HTTP e WebSocket reais para o supabase-js, com PGlite e as migrations do projeto.
 * Permissão é sempre decidida pelo banco. O que não é imitado responde 501 em vez de fingir sucesso.
 * Os formatos seguem o código aberto de auth, storage, realtime e PostgREST.
 */
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { PGlite, type Transaction } from '@electric-sql/pglite'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { supabaseStub } from './supabase-stub.ts'

type Json = Record<string, any>
type Claims = Json & { role: string }
type Handler = (req: Request) => Response | Promise<Response>

interface User {
  id: string
  email: string
  salt: Buffer
  hash: Buffer
  confirmedAt?: string
  bannedUntil?: number
  createdAt: string
  lastSignInAt?: string
}
interface Session {
  id: string
  userId: string
  /** null depois que o reuso de um token antigo revogou a família toda. */
  current: string | null
  parent: string | null
}
interface Channel {
  socket: WebSocket
  topic: string
  joinRef: string | null
  bindings: { id: number; event: string; schema: string; table?: string }[]
  claims: Claims
  timer?: NodeJS.Timeout
}
interface Column {
  tbl: string
  name: string
  type: string
  typname: string
  pk: boolean
}
interface ForeignKey {
  name: string
  tbl: string
  col: string
  target: string
  target_col: string
}

const REUSE_INTERVAL_MS = 10_000
const MAX_ROWS = 1000
const OPERATORS: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }

const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const scryptHash = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>
/** O texto pode vir de um cliente do Wi-Fi: sem caracteres de controle, não forja linhas nem comandos no terminal. */
const printable = (error: unknown) => String((error as Error | null)?.stack ?? error).replace(/\p{C}+/gu, ' ')
const json = (status: number, body: unknown, headers?: HeadersInit) => Response.json(body, { status, headers })

function unsupported(what: string): never {
  const message = `O Supabase local de teste não suporta: ${what}.`
  throw json(501, { code: 'not_implemented', error: 'not_implemented', message, msg: message })
}

const corsHeaders = (req: Request) => ({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': req.headers.get('access-control-request-headers') ?? '*',
  // Sem isto o navegador esconde o x-supabase-api-version, que o auth-js usa para ler o erro.
  'Access-Control-Expose-Headers': '*',
})

/** Só o necessário do TOML: `[seção]` e `chave = valor` com booleanos e números. */
function readConfig() {
  const config: Record<string, string> = {}
  let section = ''
  for (const line of file('../config.toml').split(/\r?\n/)) {
    section = /^\s*\[(.+?)\]/.exec(line)?.[1] ?? section
    const pair = /^\s*(\w+)\s*=\s*([^\s#]+)/.exec(line)
    if (pair) config[`${section}.${pair[1]}`] = pair[2]
  }
  return config
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const hmac = (data: string, secret: Buffer) => createHmac('sha256', secret).update(data).digest()

function signJwt(claims: object, secret: Buffer, seconds: number) {
  const iat = Math.floor(Date.now() / 1000)
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ ...claims, iat, exp: iat + seconds })}`
  return `${data}.${hmac(data, secret).toString('base64url')}`
}

function verifyJwt(token: string, secret: Buffer): Json {
  const [header, payload, signature, ...rest] = token.split('.')
  const given = Buffer.from(signature ?? '', 'base64url')
  const expected = hmac(`${header}.${payload}`, secret)
  if (rest.length || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new Error('invalid signature')
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
  if (claims.exp <= Date.now() / 1000) throw new Error('jwt expired')
  return claims
}

/** Separa por vírgula, sem quebrar o que está dentro de parênteses. */
function splitTopLevel(text: string) {
  const parts = ['']
  let depth = 0
  for (const char of text) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) parts.push('')
    else parts[parts.length - 1] += char
  }
  return parts
}

/** Roda o código real da função, trocando só os endereços dos imports e o objeto Deno. */
async function loadFunction(name: string, env: Record<string, string>): Promise<Handler> {
  const base = new URL(`../functions/${name}/index.ts`, import.meta.url)
  const resolve = (specifier: string) =>
    specifier.startsWith('npm:')
      ? import.meta.resolve(specifier.slice(4).replace(/@\d[^/]*/, ''))
      : new URL(specifier, base).href
  const code = stripTypeScriptTypes(readFileSync(base, 'utf8')).replace(
    /(\bfrom\s+)'([^']+)'/g,
    (_, from, specifier) => `${from}'${resolve(specifier)}'`,
  )
  let handler: Handler | undefined
  // Nome único: dois servidores no mesmo processo não podem dividir o Deno nem o cache do módulo.
  const global = `deno_${randomUUID().replaceAll('-', '')}`
  const scope = globalThis as Json
  scope[global] = { env: { get: (key: string) => env[key] }, serve: (fn: Handler) => (handler = fn) }
  try {
    const source = Buffer.from(`const Deno = globalThis.${global};${code}`).toString('base64')
    await import(/* @vite-ignore */ `data:text/javascript;base64,${source}`)
  } finally {
    delete scope[global]
  }
  if (!handler) throw new Error(`A função ${name} não chamou Deno.serve.`)
  return handler
}

async function createDatabase() {
  const db = new PGlite()
  await db.exec(supabaseStub)
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
    await db.exec(file(`../migrations/${name}`))
  }
  // O Storage real tem este índice; é dele que vem o erro de arquivo duplicado.
  await db.exec('create unique index on storage.objects (bucket_id, name)')
  // O PGlite não tem replicação lógica: triggers guardam as mudanças, que só existem se houver commit.
  await db.exec(`
    create schema emulador;
    create table emulador.changes (
      id bigint generated always as identity, tbl text, type text, record jsonb, at timestamptz default now()
    );
    create function emulador.capture() returns trigger language plpgsql security definer set search_path = '' as $$
    begin
      insert into emulador.changes (tbl, type, record) values (tg_table_name, tg_op, to_jsonb(new));
      return null;
    end $$;
    do $$ declare t record; begin
      for t in select * from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' loop
        execute format(
          'create trigger zz_emulador after insert or update on public.%I for each row execute function emulador.capture()',
          t.tablename);
      end loop;
    end $$;
  `)
  return db
}

export async function startLocalSupabase({ port = 0, host = '127.0.0.1' } = {}) {
  const publishableKey = `sb_publishable_${randomBytes(24).toString('base64url')}`
  const secretKey = `sb_secret_${randomBytes(24).toString('base64url')}`
  const jwtSecret = randomBytes(32)
  const urlSecret = randomBytes(32)
  const config = readConfig()
  const jwtSeconds = Number(config['auth.jwt_expiry'] ?? 3600)
  const minPassword = Number(config['auth.minimum_password_length'] ?? 6)

  const db = await createDatabase()
  const columns = (
    await db.query<Column>(`
      select c.relname as tbl, a.attname as name, format_type(a.atttypid, null) as type, t.typname,
        exists (select from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)) as pk
      from pg_class c join pg_attribute a on a.attrelid = c.oid join pg_type t on t.oid = a.atttypid
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
      order by a.attnum`)
  ).rows
  const foreignKeys = (
    await db.query<ForeignKey>(`
      select k.conname as name, c.relname as tbl, a.attname as col, f.relname as target, b.attname as target_col
      from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class f on f.oid = k.confrelid
      join pg_attribute a on a.attrelid = c.oid and a.attnum = k.conkey[1]
      join pg_attribute b on b.attrelid = f.oid and b.attnum = k.confkey[1]
      where k.contype = 'f' and cardinality(k.conkey) = 1 and c.relnamespace = 'public'::regnamespace
        and f.relnamespace = 'public'::regnamespace`)
  ).rows
  const published = (
    await db.query<{ tablename: string }>(
      "select tablename from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'",
    )
  ).rows.map((row) => row.tablename)

  /** Única porta dos clientes ao banco: papel e claims valem só nesta transação, e o PGlite roda uma por vez. */
  function asClient<T>(claims: Claims, run: (tx: Transaction) => Promise<T>): Promise<T> {
    if (!['anon', 'authenticated', 'service_role'].includes(claims.role)) throw new Error('Papel inválido.')
    return db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)])
      await tx.exec(`set local role ${claims.role}`)
      return run(tx)
    }) as Promise<T>
  }

  const keyRole = (key: string | null) =>
    key === publishableKey ? 'anon' : key === secretKey ? 'service_role' : null

  /** Como o gateway: a chave dá o papel e o token do usuário, quando existe, toma o lugar dela. */
  function identify(req: Request, badToken: (message: string) => Response): Claims {
    const apikey = req.headers.get('apikey')
    const role = keyRole(apikey)
    if (!role) throw json(401, { message: apikey ? 'Invalid API key' : 'No API key found in request' })
    const token = req.headers.get('authorization')?.replace(/^Bearer /i, '')
    if (!token || token === apikey) return { role }
    try {
      return verifyJwt(token, jwtSecret) as Claims
    } catch (error) {
      throw badToken((error as Error).message)
    }
  }

  // ---------------------------------------------------------------- auth

  const users = new Map<string, User>()
  const sessions = new Map<string, Session>()
  const refreshTokens = new Map<string, { sessionId: string; rotatedAt?: number }>()

  const isBanned = (user: User) => (user.bannedUntil ?? 0) > Date.now()
  const publicUser = (user: User) => ({
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: user.confirmedAt,
    phone: '',
    confirmed_at: user.confirmedAt,
    last_sign_in_at: user.lastSignInAt,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [],
    created_at: user.createdAt,
    updated_at: user.createdAt,
    banned_until: user.bannedUntil && new Date(user.bannedUntil).toISOString(),
    is_anonymous: false,
  })

  function newRefreshToken(session: Session) {
    const token = randomBytes(12).toString('base64url')
    refreshTokens.set(token, { sessionId: session.id })
    session.parent = session.current
    session.current = token
  }

  function sessionResponse(user: User, session: Session) {
    const { app_metadata, user_metadata } = publicUser(user)
    const claims = {
      iss: `${url}/auth/v1`,
      sub: user.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: user.email,
      phone: '',
      app_metadata,
      user_metadata,
      aal: 'aal1',
      session_id: session.id,
      is_anonymous: false,
    }
    return json(200, {
      access_token: signJwt(claims, jwtSecret, jwtSeconds),
      token_type: 'bearer',
      expires_in: jwtSeconds,
      expires_at: Math.floor(Date.now() / 1000) + jwtSeconds,
      refresh_token: session.current,
      user: publicUser(user),
    })
  }

  /** O banco também encerra sessões, ao desativar a conta. */
  async function findSession(id: string) {
    const { rows } = await db.query('select from auth.sessions where id::text = $1', [id])
    if (!rows.length) await endSession(id)
    return sessions.get(id)
  }

  async function endSession(id: string) {
    await db.query('delete from auth.sessions where id::text = $1', [id])
    sessions.delete(id)
    for (const [token, entry] of refreshTokens) if (entry.sessionId === id) refreshTokens.delete(token)
  }

  async function auth(req: Request, address: URL, path: string): Promise<Response> {
    const fail = (status: number, code: string, message: string, extra = {}) =>
      req.headers.has('x-supabase-api-version')
        ? json(status, { code, message, ...extra }, { 'x-supabase-api-version': '2024-01-01' })
        : json(status, { code: status, error_code: code, msg: message, ...extra })
    const claims = identify(req, (message) =>
      fail(403, 'bad_jwt', `invalid JWT: unable to parse or verify signature, ${message}`),
    )
    const readBody = async () => (await req.json().catch(() => null)) ?? {}
    const route = `${req.method} ${path}`

    if (route === 'POST signup') {
      if (config['auth.enable_signup'] === 'false') {
        return fail(422, 'signup_disabled', 'Signups not allowed for this instance')
      }
      return unsupported('cadastro público ligado')
    }

    if (route === 'POST token') {
      const body = await readBody()
      const grant = address.searchParams.get('grant_type')
      if (grant === 'password') {
        // Neste arquivo da CLI, [auth.email] enable_signup desliga o provedor inteiro.
        if (config['auth.email.enable_signup'] === 'false') {
          return fail(422, 'email_provider_disabled', 'Email logins are disabled')
        }
        const user = [...users.values()].find((u) => u.email === String(body.email).toLowerCase())
        const wrong = () => fail(400, 'invalid_credentials', 'Invalid login credentials')
        if (!user) return wrong()
        if (isBanned(user)) return fail(400, 'user_banned', 'User is banned')
        if (!timingSafeEqual(user.hash, await scryptHash(String(body.password), user.salt, 32))) return wrong()
        if (!user.confirmedAt) return fail(400, 'email_not_confirmed', 'Email not confirmed')
        user.lastSignInAt = new Date().toISOString()
        const session: Session = { id: randomUUID(), userId: user.id, current: null, parent: null }
        await db.query('insert into auth.sessions (id, user_id) values ($1, $2)', [session.id, user.id])
        sessions.set(session.id, session)
        newRefreshToken(session)
        return sessionResponse(user, session)
      }
      if (grant === 'refresh_token') {
        const token = String(body.refresh_token)
        const entry = refreshTokens.get(token)
        const session = entry && (await findSession(entry.sessionId))
        const user = session && users.get(session.userId)
        if (!user) return fail(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found')
        if (isBanned(user)) return fail(400, 'user_banned', 'Invalid Refresh Token: User Banned')
        if (token === session.current) {
          entry.rotatedAt = Date.now()
          newRefreshToken(session)
          return sessionResponse(user, session)
        }
        // Resposta perdida ou duas abas renovando juntas: o Auth devolve o token que já está valendo.
        const reusable = token === session.parent || Date.now() - (entry.rotatedAt ?? 0) < REUSE_INTERVAL_MS
        if (session.current && reusable) return sessionResponse(user, session)
        session.current = session.parent = null
        return fail(400, 'refresh_token_already_used', 'Invalid Refresh Token: Already Used')
      }
      return unsupported(`grant_type=${grant}`)
    }

    if (route === 'GET user' || route === 'POST logout') {
      if (!req.headers.has('authorization')) {
        return fail(401, 'no_authorization', 'This endpoint requires a valid Bearer token')
      }
      if (!claims.sub) return fail(403, 'bad_jwt', 'invalid claim: missing sub claim')
      const user = users.get(claims.sub)
      if (!user) return fail(403, 'user_not_found', 'User from sub claim in JWT does not exist')
      if (!(await findSession(claims.session_id))) {
        return fail(403, 'session_not_found', 'Session from session_id claim in JWT does not exist')
      }
      if (route === 'GET user') return json(200, publicUser(user))
      const scope = address.searchParams.get('scope') ?? 'global'
      for (const { id, userId } of sessions.values()) {
        const own = id === claims.session_id
        if (userId === user.id && (scope === 'global' || own === (scope === 'local'))) await endSession(id)
      }
      return new Response(null, { status: 204 })
    }

    // Só o que a função admin-users usa: achar a conta pelo e-mail.
    if (route === 'POST admin/generate_link') {
      if (claims.role !== 'service_role') return fail(403, 'not_admin', 'User not allowed')
      const { type, email } = await readBody()
      const found = [...users.values()].find((u) => u.email === email)
      if (type !== 'magiclink' || !found) return unsupported('generate_link fora de conta existente')
      return json(200, { ...publicUser(found), action_link: '', email_otp: '', hashed_token: '', redirect_to: '', verification_type: type })
    }

    const admin = /^admin\/users(?:\/([0-9a-f-]{36}))?$/i.exec(path)
    if (!admin) return unsupported(`auth ${route}`)
    if (claims.role !== 'service_role') return fail(403, 'not_admin', 'User not allowed')

    if (req.method === 'POST' && !admin[1]) {
      const { email, password, email_confirm, ...others } = await readBody()
      if (Object.keys(others).length) return unsupported(`criar usuário com ${Object.keys(others)}`)
      if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(email)) {
        return fail(400, 'validation_failed', 'Unable to validate email address: invalid format')
      }
      if (typeof password !== 'string') return unsupported('criar usuário sem senha')
      if (Buffer.byteLength(password) > 72) {
        return fail(400, 'validation_failed', 'Password cannot be longer than 72 characters')
      }
      if ([...password].length < minPassword) {
        const message = `Password should be at least ${minPassword} characters.`
        return fail(422, 'weak_password', message, { weak_password: { reasons: ['length'] } })
      }
      const salt = randomBytes(16)
      const hash = await scryptHash(password, salt, 32)
      const createdAt = new Date().toISOString()
      const user: User = { id: randomUUID(), email: email.toLowerCase(), salt, hash, createdAt }
      if (email_confirm) user.confirmedAt = createdAt
      // Sem await entre a conferência e o set: dois pedidos juntos não criam o mesmo e-mail.
      if ([...users.values()].some((u) => u.email === user.email)) {
        return fail(422, 'email_exists', 'A user with this email address has already been registered')
      }
      users.set(user.id, user)
      try {
        await db.query('insert into auth.users (id) values ($1)', [user.id])
      } catch (error) {
        users.delete(user.id)
        throw error
      }
      return json(200, publicUser(user))
    }

    if (!admin[1]) return unsupported(`auth ${route}`)
    const user = users.get(admin[1].toLowerCase())
    if (!user) return fail(404, 'user_not_found', 'User not found')
    if (req.method === 'GET') return json(200, publicUser(user))
    if (req.method === 'PUT') {
      const { ban_duration, password, ...others } = await readBody()
      if (password !== undefined && ban_duration === undefined && !Object.keys(others).length) {
        if (typeof password !== 'string' || [...password].length < minPassword) return unsupported('trocar por senha inválida')
        user.hash = await scryptHash(password, user.salt, 32)
        // Como no Auth (UpdatePassword): a troca pelo administrador encerra todas as sessões.
        for (const session of sessions.values()) if (session.userId === user.id) await endSession(session.id)
        return json(200, publicUser(user))
      }
      const duration = /^(?:none|(\d+)([hms]))$/.exec(ban_duration)
      if (!duration || password !== undefined || Object.keys(others).length) return unsupported('alterar usuário além de senha ou ban_duration simples')
      const unit = { h: 3_600_000, m: 60_000, s: 1000 }[duration[2]] ?? 0
      user.bannedUntil = duration[1] ? Date.now() + Number(duration[1]) * unit : undefined
      return json(200, publicUser(user))
    }
    if (req.method === 'DELETE') {
      if ((await readBody()).should_soft_delete) return unsupported('exclusão reversível de usuário')
      try {
        await db.query('delete from auth.users where id = $1', [user.id])
      } catch (error) {
        console.error('auth: excluir usuário:', (error as Error).message)
        return fail(500, 'unexpected_failure', 'Database error deleting user')
      }
      users.delete(user.id)
      for (const session of sessions.values()) if (session.userId === user.id) await endSession(session.id)
      return json(200, {})
    }
    return unsupported(`auth ${route}`)
  }

  // ---------------------------------------------------------------- rest

  function column(table: string, name: string) {
    const found = columns.find((c) => c.tbl === table && c.name === name)
    if (!found) {
      const message = `column ${table}.${name} does not exist`
      throw json(400, { code: '42703', message, details: null, hint: null })
    }
    return found
  }

  /** `needs` são as colunas da tabela que o RETURNING precisa trazer; `list` é o que vai na resposta. */
  function parseSelect(table: string, select: string) {
    const needs = new Set<string>()
    const plain = (tbl: string, from: string, item: string) => {
      const match = /^(?:(\w+):)?(\*|\w+)$/.exec(item)
      if (!match) return unsupported(`select=${item}`)
      if (match[2] === '*') return `${from}.*`
      return `${from}."${column(tbl, match[2]).name}" as "${match[1] ?? match[2]}"`
    }
    const list = splitTopLevel(select).map((item) => {
      const embed = /^(?:(\w+):)?(\w+)(?:!(\w+))?\((.*)\)$/.exec(item)
      if (!embed) {
        needs.add(item.replace(/^\w+:/, ''))
        return plain(table, `"${table}"`, item)
      }
      const [, alias, target, hint, inner] = embed
      const keys = foreignKeys.filter(
        (fk) => fk.tbl === table && fk.target === target && (!hint || hint === fk.col || hint === fk.name),
      )
      if (keys.length !== 1) return unsupported(`relação ${item}`)
      const [fk] = keys
      needs.add(fk.col)
      const fields = splitTopLevel(inner).map((field) => plain(target, 'e', field))
      return `(select row_to_json(r) from (select ${fields} from public."${target}" e
        where e."${fk.target_col}" = "${table}"."${fk.col}") r) as "${alias ?? target}"`
    })
    return { list, needs: needs.has('*') ? ['*'] : [...needs] }
  }

  async function rest(req: Request, address: URL, table: string): Promise<Response> {
    const claims = identify(req, (message) => {
      const expired = message === 'jwt expired'
      const body = { code: expired ? 'PGRST303' : 'PGRST301', message: expired ? 'JWT expired' : message }
      return json(401, { ...body, details: null, hint: null }, { 'WWW-Authenticate': 'Bearer error="invalid_token"' })
    })
    const fail = (status: number, code: string, message: string, details: string | null = null) =>
      json(status, { code, message, details, hint: null })

    const profile = req.headers.get(req.method === 'GET' ? 'accept-profile' : 'content-profile') ?? 'public'
    if (profile !== 'public') return fail(406, 'PGRST106', `Invalid schema: ${profile}`)
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method) || !table || table.startsWith('rpc/')) {
      return unsupported(`rest ${req.method} ${table}`)
    }
    if (!columns.some((c) => c.tbl === table)) {
      return fail(404, 'PGRST205', `Could not find the table 'public.${table}' in the schema cache`)
    }
    const prefer = (req.headers.get('prefer') ?? '').split(/,\s*/).filter(Boolean)
    const upsert = req.method === 'POST' && prefer.includes('resolution=merge-duplicates')
    const unknown = prefer.find((p) => p !== 'return=representation' && p !== 'return=minimal' && !(upsert && p === 'resolution=merge-duplicates'))
    if (unknown) return unsupported(`Prefer: ${unknown}`)
    const accept = req.headers.get('accept') ?? '*/*'
    const single = accept === 'application/vnd.pgrst.object+json'
    if (!single && !/^(\*\/\*|application\/json)/.test(accept)) return unsupported(`Accept: ${accept}`)

    const values: unknown[] = []
    const param = (value: unknown) => `$${values.push(value)}`
    const target = `"${table}"`
    const where: string[] = []
    const order: string[] = []
    let limit = MAX_ROWS
    let offset = 0
    let insertColumns: string[] | undefined
    let conflict: string | undefined
    let select = '*'

    for (const [key, value] of address.searchParams) {
      if (key === 'select') select = value || '*'
      else if (key === 'columns') insertColumns = value.split(',').map((name) => name.replace(/^"(.*)"$/, '$1'))
      else if (key === 'on_conflict' && upsert) conflict = column(table, value).name
      else if (key === 'order') {
        for (const item of value.split(',')) {
          const match = /^(\w+)(?:\.(asc|desc))?(?:\.nulls(first|last))?$/.exec(item)
          if (!match) return unsupported(`order=${item}`)
          const nulls = match[3] ? ` nulls ${match[3]}` : ''
          order.push(`${target}."${column(table, match[1]).name}" ${match[2] ?? 'asc'}${nulls}`)
        }
      } else if (key === 'limit' || key === 'offset') {
        if (!/^\d+$/.test(value) || req.method !== 'GET') return unsupported(`${key}=${value} em ${req.method}`)
        if (key === 'limit') limit = Math.min(Number(value), MAX_ROWS)
        else offset = Number(value)
      } else {
        if (!/^\w+$/.test(key) || key === 'on_conflict' || key === 'or' || key === 'and') return unsupported(`filtro ${key}`)
        const { name, type } = column(table, key)
        const [, operator, operand] = /^(\w+)\.(.*)$/s.exec(value) ?? []
        const field = `${target}."${name}"`
        if (operator === 'in' && /^\((?:(?:"(?:[^"\\]|\\.)*"|[^,"()]+)(?:,(?!\))|(?=\))))*\)$/s.test(operand)) {
          const items = [...operand.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/gs)]
          const list = items.map((item) => item[1]?.replace(/\\(.)/gs, '$1') ?? item[2])
          where.push(`${field} = any (${param(list)}::text[]::${type}[])`)
        } else if (operator === 'is' && ['null', 'true', 'false'].includes(operand)) {
          where.push(`${field} is ${operand}`)
        } else if (Object.hasOwn(OPERATORS, operator ?? '')) {
          where.push(`${field} ${OPERATORS[operator]} ${param(operand)}::text::${type}`)
        } else return unsupported(`filtro ${key}=${value}`)
      }
    }

    let mutation = ''
    if (req.method === 'DELETE') mutation = `delete from public.${target}`
    if (req.method === 'POST' || req.method === 'PATCH') {
      const body = await req.json().catch(() => null)
      const rows: Json[] = Array.isArray(body) ? body : [body]
      if (!rows.length || rows.some((row) => typeof row !== 'object' || !row)) {
        return fail(400, 'PGRST102', 'Empty or invalid json')
      }
      const keys = insertColumns ?? Object.keys(rows[0])
      if (!insertColumns && rows.some((row) => Object.keys(row).sort().join() !== [...keys].sort().join())) {
        return fail(400, 'PGRST102', 'All object keys must match')
      }
      if (!keys.length) return unsupported('gravar sem nenhuma coluna')
      for (const key of keys) {
        if (!columns.some((c) => c.tbl === table && c.name === key)) {
          return fail(400, 'PGRST204', `Could not find the '${key}' column of '${table}' in the schema cache`)
        }
      }
      const names = keys.map((key) => `"${key}"`)
      if (req.method === 'POST') {
        if (where.length) return unsupported('filtro em insert')
        const source = `json_populate_recordset(null::public.${target}, ${param(JSON.stringify(rows))}::text::json)`
        mutation = `insert into public.${target} (${names}) select ${names} from ${source}`
        if (upsert && !conflict) return unsupported('upsert sem on_conflict')
        if (upsert) mutation += ` on conflict ("${conflict}") do update set ${names.map((name) => `${name} = excluded.${name}`)}`
      } else {
        if (Array.isArray(body)) return unsupported('update com lista')
        const source = `json_populate_record(null::public.${target}, ${param(JSON.stringify(body))}::text::json)`
        mutation = `update public.${target} set ${names.map((name) => `${name} = body.${name}`)} from ${source} body`
      }
    }

    const filter = where.length ? ` where ${where.join(' and ')}` : ''
    if (mutation && req.method !== 'POST' && !filter) {
      // O Supabase liga a extensão safeupdate para os papéis da API.
      return fail(400, '21000', `${req.method === 'DELETE' ? 'DELETE' : 'UPDATE'} requires a WHERE clause`)
    }

    const { list, needs } = parseSelect(table, select)
    const returnsRows = !mutation || prefer.includes('return=representation')
    const returning = needs.map((name) => (name === '*' ? `${target}.*` : `${target}."${name}"`))
    const cte = mutation ? `with ${target} as (${mutation}${filter} returning ${returning})` : ''
    const query = `${cte} select coalesce(json_agg(q), '[]')::text as body, count(*)::int as total from (
      select ${list} from ${mutation ? target : `public.${target}${filter}`}
      ${order.length ? `order by ${order}` : ''} ${mutation ? '' : `limit ${limit} offset ${offset}`}) q`

    try {
      const result = await asClient(claims, async (tx) => {
        if (!returnsRows) {
          await tx.query(mutation + filter, values)
          return null
        }
        const [row] = (await tx.query<{ body: string; total: number }>(query, values)).rows
        if (single && row.total !== 1) {
          const message = 'Cannot coerce the result to a single JSON object'
          // Lançar desfaz a gravação, como no PostgREST.
          throw fail(406, 'PGRST116', message, `The result contains ${row.total} rows`)
        }
        return single ? JSON.stringify(JSON.parse(row.body)[0]) : row.body
      })
      const status = req.method === 'POST' ? 201 : returnsRows ? 200 : 204
      return new Response(result, { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    } catch (error) {
      const { code, message, detail, hint } = error as Json
      if (error instanceof Response || !/^[0-9A-Z]{5}$/.test(code)) throw error
      const status =
        code === '42501' ? (claims.role === 'anon' ? 401 : 403)
        : code === '23503' || code === '23505' ? 409
        : code === '42P01' || code === '42883' ? 404
        : /^(2[123]|42|P0)/.test(code) ? 400
        : 500
      return json(status, { code, message, details: detail ?? null, hint: hint ?? null })
    } finally {
      if (mutation) publishChanges()
    }
  }

  // ---------------------------------------------------------------- storage

  const blobs = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string; cacheControl: string }>()

  async function storage(req: Request, address: URL, path: string): Promise<Response> {
    // O Storage responde HTTP 400 e põe o status verdadeiro em statusCode, como texto.
    const fail = (status: number, code: string, error: string, message: string) =>
      json(400, { statusCode: String(status), code, error, message })
    const badBody = () => fail(400, 'InvalidRequest', 'invalid_request', 'Invalid JSON body')
    const noKey = () => fail(404, 'NoSuchKey', 'not_found', 'Object not found')
    const noBucket = () => fail(404, 'NoSuchBucket', 'Bucket not found', 'Bucket not found')
    const send = (key: string) => {
      const blob = blobs.get(key)
      if (!blob) return noKey()
      return new Response(blob.bytes, { headers: { 'Content-Type': blob.type, 'Cache-Control': blob.cacheControl } })
    }

    const match = /^object\/(?:(public|sign|authenticated)\/)?([^/]+)(?:\/(.+))?$/.exec(decodeURIComponent(path))
    const [, kind, bucketId, name] = match ?? []
    const route = `${req.method} ${kind ?? 'object'}`
    if (!match || ['upload', 'list', 'list-v2', 'info', 'copy', 'move'].includes(bucketId)) {
      return unsupported(`storage ${req.method} ${path}`)
    }
    const key = `${bucketId}/${name}`
    const options = [...address.searchParams.keys()].filter((option) => option !== 'token')
    if (options.length) return unsupported(`storage com ${options}`)
    const findBucket = async () =>
      (
        await db.query<{ public: boolean; file_size_limit: number | null; allowed_mime_types: string[] | null }>(
          'select public, file_size_limit, allowed_mime_types from storage.buckets where id = $1',
          [bucketId],
        )
      ).rows[0]

    if (route === 'GET public' && name) return (await findBucket())?.public ? send(key) : noBucket()
    if (route === 'GET sign' && name) {
      try {
        if (verifyJwt(address.searchParams.get('token') ?? '', urlSecret).url === key) return send(key)
      } catch (error) {
        return fail(400, 'InvalidJWT', 'InvalidJWT', (error as Error).message)
      }
      return fail(400, 'InvalidSignature', 'InvalidSignature', 'Invalid signature')
    }

    const claims = identify(req, (message) => fail(403, 'AccessDenied', 'Unauthorized', message))
    const canRead = () =>
      asClient(claims, async (tx) => {
        const sql = 'select id from storage.objects where bucket_id = $1 and name = $2'
        return (await tx.query(sql, [bucketId, name])).rows.length > 0
      })

    try {
      if ((route === 'GET object' || route === 'GET authenticated') && name) return (await canRead()) ? send(key) : noKey()

      if (route === 'POST sign' && name) {
        const body = await req.json().catch(() => null)
        if (!body) return badBody()
        const { expiresIn, ...others } = body
        if (!Number.isInteger(expiresIn) || expiresIn < 1 || Object.keys(others).length) {
          return unsupported('opções da URL assinada')
        }
        if (!(await canRead())) return noKey()
        const signed = `/object/sign/${encodeURI(key)}?token=${signJwt({ url: key }, urlSecret, expiresIn)}`
        return json(200, { signedURL: signed })
      }

      if (route === 'DELETE object' && !name) {
        const body = await req.json().catch(() => null)
        if (!body) return badBody()
        const { prefixes } = body
        if (!Array.isArray(prefixes) || prefixes.some((p) => typeof p !== 'string')) return unsupported('remove com versões')
        const sql = 'delete from storage.objects where bucket_id = $1 and name = any ($2::text[]) returning id, bucket_id, name'
        const { rows } = await asClient(claims, (tx) => tx.query<Json>(sql, [bucketId, prefixes]))
        for (const row of rows) blobs.delete(`${bucketId}/${row.name}`)
        return json(200, rows)
      }

      if ((route === 'POST object' || route === 'PUT object') && name) {
        const bucket = await findBucket()
        if (!bucket) return noBucket()
        if (!/^[\w/!.*'() &$@=;:+,?-]+$/.test(name)) return fail(400, 'InvalidKey', 'InvalidKey', `Invalid key: ${name}`)

        let blob: Blob
        let type = req.headers.get('content-type') ?? 'application/octet-stream'
        let cacheControl = req.headers.get('cache-control') ?? 'no-cache'
        const multipart = type.startsWith('multipart/form-data')
        if (multipart) {
          const form = await req.formData()
          const part = [...form.values()].find((value) => typeof value !== 'string')
          if (!part) return fail(400, 'InvalidRequest', 'InvalidRequest', 'No content provided')
          blob = part
          type = part.type || 'application/octet-stream'
          const seconds = form.get('cacheControl')
          cacheControl = seconds ? `max-age=${seconds}` : 'no-cache'
        } else blob = await req.blob()

        const allowed = bucket.allowed_mime_types
        const mime = type.split(';')[0].trim().toLowerCase()
        if (allowed?.length && !allowed.some((a) => a === mime || (a.endsWith('/*') && mime.startsWith(a.slice(0, -1))))) {
          return fail(415, 'InvalidMimeType', 'invalid_mime_type', `mime type ${type} is not supported`)
        }
        const tooLarge = () =>
          fail(413, 'EntityTooLarge', 'Payload too large', 'The object exceeded the maximum allowed size')
        const exceeds = bucket.file_size_limit !== null && blob.size > Number(bucket.file_size_limit)
        // No corpo direto o tamanho é conhecido antes; no multipart o Storage confere a permissão primeiro.
        if (exceeds && !multipart) return tooLarge()

        const upsert = req.method === 'PUT' || req.headers.get('x-upsert') === 'true'
        const id = await asClient(claims, async (tx) => {
          const conflict = upsert ? 'on conflict (bucket_id, name) do update set name = excluded.name' : ''
          await tx.query(`insert into storage.objects (bucket_id, name) values ($1, $2) ${conflict}`, [bucketId, name])
          if (exceeds) throw tooLarge()
          await tx.exec('reset role')
          const sql = 'select id from storage.objects where bucket_id = $1 and name = $2'
          return (await tx.query<{ id: string }>(sql, [bucketId, name])).rows[0].id
        })
        blobs.set(key, { bytes: new Uint8Array(await blob.arrayBuffer()), type, cacheControl })
        return json(200, { Id: id, Key: key })
      }
    } catch (error) {
      const { code, message } = error as Json
      if (code === '42501') return fail(403, 'AccessDenied', 'Unauthorized', message)
      if (code === '23505') return fail(409, 'KeyAlreadyExists', 'Duplicate', 'The resource already exists')
      throw error
    }
    return unsupported(`storage ${req.method} ${path}`)
  }

  // ---------------------------------------------------------------- realtime

  const channels = new Set<Channel>()
  let lastBinding = 0
  let publishing = Promise.resolve()

  const push = ({ socket, joinRef, topic }: Channel, event: string, payload: object) =>
    socket.send(JSON.stringify([joinRef, null, topic, event, payload]))

  function drop(channel: Channel) {
    clearTimeout(channel.timer)
    channels.delete(channel)
  }

  function setClaims(channel: Channel, claims: Claims) {
    channel.claims = claims
    clearTimeout(channel.timer)
    if (!claims.exp) return
    channel.timer = setTimeout(() => {
      push(channel, 'system', { status: 'error', extension: 'system', message: 'Token has expired', channel: channel.topic })
      push(channel, 'phx_close', {})
      drop(channel)
    }, claims.exp * 1000 - Date.now())
  }

  /** Roda depois do commit e em fila, para os avisos saírem na ordem das gravações. */
  function publishChanges() {
    publishing = publishing
      .then(async () => {
        const { rows } = await db.query<Json>(`
          with gone as (delete from emulador.changes returning *)
          select tbl, type, record, to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at from gone order by id`)
        for (const change of rows) {
          for (const channel of Array.from(channels)) await notify(channel, change)
        }
      })
      .catch((error) => console.error('realtime:', error))
  }

  async function notify(channel: Channel, { tbl, type, record, at }: Json) {
    const ids = channel.bindings
      .filter((b) => (b.event === '*' || b.event === type) && ['*', 'public'].includes(b.schema) && [undefined, '*', tbl].includes(b.table))
      .map((b) => b.id)
    if (!ids.length) return
    const keys = columns.filter((c) => c.tbl === tbl && c.pk)
    const readable = await asClient(channel.claims, async (tx) => {
      const sql = `select a.attname as name from pg_attribute a where a.attrelid = $1::text::regclass
        and a.attnum > 0 and not a.attisdropped and has_column_privilege(a.attrelid, a.attnum, 'select')`
      const names = (await tx.query<{ name: string }>(sql, [`public."${tbl}"`])).rows.map((row) => row.name)
      if (!keys.length || keys.some((key) => !names.includes(key.name))) return null
      const match = keys.map((key, i) => `"${key.name}" = $${i + 1}::text::${key.type}`).join(' and ')
      const ids = keys.map((key) => String(record[key.name]))
      const visible = await tx.query(`select 1 from public."${tbl}" where ${match}`, ids)
      return visible.rows.length ? names : null
    })
    // O canal pode ter fechado durante a consulta.
    if (!readable || !channels.has(channel)) return
    const pick = (names: string[]) => Object.fromEntries(names.map((name) => [name, record[name]]))
    push(channel, 'postgres_changes', {
      ids,
      data: {
        schema: 'public',
        table: tbl,
        type,
        commit_timestamp: at,
        columns: columns.filter((c) => c.tbl === tbl && readable.includes(c.name)).map((c) => ({ name: c.name, type: c.typname })),
        record: pick(readable),
        // Com a replica identity padrão só a chave primária antiga chega.
        ...(type === 'UPDATE' && { old_record: pick(keys.map((key) => key.name)) }),
        errors: null,
      },
    })
  }

  function onSocket(socket: WebSocket, apikey: string) {
    const ofSocket = (topic?: string) =>
      [...channels].filter((c) => c.socket === socket && (topic === undefined || c.topic === topic))
    const readToken = (token?: string) =>
      token && token !== apikey ? (verifyJwt(token, jwtSecret) as Claims) : { role: keyRole(apikey)! }

    /** Mesma conta do Realtime: grava uma mensagem no canal e vê se a policy deixa este cliente lê-la. */
    const canJoin = (claims: Claims, topic: string) =>
      asClient(claims, async (tx) => {
        await tx.query("select set_config('realtime.topic', $1, true)", [topic])
        await tx.exec('reset role')
        await tx.query("insert into realtime.messages (topic, extension) values ($1, 'broadcast')", [topic])
        await tx.exec(`set local role ${claims.role}`)
        const { rows } = await tx.query('select from realtime.messages')
        await tx.rollback()
        return rows.length > 0
      })

    // Em fila: entrar num canal privado consulta o banco, e a saída que vem logo depois não pode passar na frente.
    let queue = Promise.resolve()
    const enqueue = (step: () => unknown) => {
      queue = queue.then(step).then(() => {}, (error) => console.error('realtime:', printable(error)))
    }
    socket.on('error', () => socket.terminate())
    socket.on('close', () => enqueue(() => ofSocket().forEach(drop)))
    socket.on('message', (data, isBinary) => enqueue(() => onMessage(data, isBinary)))
    async function onMessage(data: RawData, isBinary: boolean) {
      // Quadro binário é o broadcast do realtime-js, que não existe aqui.
      if (isBinary) return socket.close(1003, 'broadcast não suportado')
      let message: [string | null, string | null, string, string, Json]
      try {
        message = JSON.parse(String(data))
      } catch {
        return socket.close(1007, 'JSON inválido')
      }
      const [joinRef, ref, topic, event, payload] = message
      const reply = (status: string, response: object) =>
        socket.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status, response }]))
      const [channel] = ofSocket(topic)

      if (event === 'heartbeat' && topic === 'phoenix') return reply('ok', {})
      if (event === 'phx_leave') {
        if (channel) drop(channel)
        reply('ok', {})
        return socket.send(JSON.stringify([joinRef, ref, topic, 'phx_close', {}]))
      }
      if (event === 'access_token') {
        if (!channel) return
        try {
          setClaims(channel, readToken(payload.access_token))
        } catch (error) {
          const text = (error as Error).message
          push(channel, 'system', { status: 'error', extension: 'system', message: text, channel: topic })
          push(channel, 'phx_close', {})
          drop(channel)
        }
        return
      }
      if (event !== 'phx_join') return reply('error', { reason: `O Supabase local de teste não suporta: ${event}` })

      const wanted: Json[] = payload.config?.postgres_changes ?? []
      if (payload.config?.presence?.enabled || wanted.some((w) => w.filter || w.select)) {
        return reply('error', { reason: 'O Supabase local de teste não suporta: presence ou filtro' })
      }
      let claims: Claims
      try {
        claims = readToken(payload.access_token)
      } catch (error) {
        return reply('error', { reason: `InvalidJWTToken: ${(error as Error).message}` })
      }
      // Como na nuvem com "Allow public access" desligado, que é a configuração pedida no README.
      if (!payload.config?.private) return reply('error', { reason: 'PrivateOnly: This project only allows private channels' })
      const name = topic.replace(/^realtime:/, '')
      if (!(await canJoin(claims, name))) {
        return reply('error', { reason: `Unauthorized: You do not have permissions to read from this Channel topic: ${name}` })
      }
      if (channel) drop(channel)
      const bindings = wanted.map(({ event, schema, table }) => ({ id: ++lastBinding, event, schema, table }))
      const joined: Channel = { socket, topic, joinRef, bindings, claims }
      channels.add(joined)
      setClaims(joined, claims)
      reply('ok', { postgres_changes: bindings })
      if (!bindings.length) return
      const valid = bindings.every(({ schema, table }) =>
        ['*', 'public'].includes(schema) && (!table || table === '*' || published.includes(table)))
      push(joined, 'system', {
        extension: 'postgres_changes',
        status: valid ? 'ok' : 'error',
        message: valid ? 'Subscribed to PostgreSQL' : 'Unable to subscribe to changes with given parameters.',
        channel: name,
      })
    }
  }

  // ---------------------------------------------------------------- servidor

  async function functions(req: Request, name: string): Promise<Response> {
    const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined
    if (!handler) return json(404, { code: 'NOT_FOUND', message: 'Requested function was not found' })
    if (config[`functions.${name}.verify_jwt`] !== 'false' && req.method !== 'OPTIONS') {
      try {
        verifyJwt(req.headers.get('authorization')?.replace(/^Bearer /i, '') ?? '', jwtSecret)
      } catch {
        return json(401, { code: 401, message: 'Invalid JWT' })
      }
    }
    return handler(req)
  }

  async function handle(req: Request): Promise<Response> {
    const address = new URL(req.url)
    const [, service, path = ''] = /^\/(auth|rest|storage|functions)\/v1\/(.*)$/.exec(address.pathname) ?? []
    // A função cuida do próprio CORS: se ela errar, o navegador tem de falhar aqui também.
    if (service === 'functions') return functions(req, path)
    const cors = corsHeaders(req)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    let response: Response
    try {
      if (service === 'auth') response = await auth(req, address, path)
      else if (service === 'rest') response = await rest(req, address, path)
      else if (service === 'storage') response = await storage(req, address, path)
      else response = unsupported(address.pathname)
    } catch (error) {
      if (!(error instanceof Response)) console.error('supabase local:', printable(error))
      response = error instanceof Response ? error : json(500, { code: 'unexpected_failure', message: 'Internal Server Error' })
    }
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value)
    return response
  }

  async function toRequest(incoming: IncomingMessage) {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const headers = Object.entries(incoming.headers).map(([name, value]): [string, string] => [name, String(value)])
    const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD'
    return new Request(new URL(incoming.url!, url), {
      method: incoming.method,
      headers,
      body: hasBody && chunks.length ? Buffer.concat(chunks) : undefined,
    })
  }

  const server = createServer(async (incoming, outgoing) => {
    try {
      const response = await handle(await toRequest(incoming))
      const body = Buffer.from(await response.arrayBuffer())
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(body)
    } catch (error) {
      console.error('supabase local:', printable(error))
      outgoing.writeHead(500).end()
    }
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const address = new URL(req.url!, url)
    const apikey = address.searchParams.get('apikey')
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
    if (address.pathname !== '/realtime/v1/websocket') return refuse('404 Not Found')
    if (!keyRole(apikey)) return refuse('401 Unauthorized')
    if (address.searchParams.get('vsn') !== '2.0.0') return refuse('501 Not Implemented')
    sockets.handleUpgrade(req, socket, head, (ws) => onSocket(ws, apikey!))
  })

  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve))
  const url = `http://${host}:${(server.address() as AddressInfo).port}`
  const env: Record<string, string> = { SUPABASE_URL: url, SUPABASE_SECRET_KEYS: JSON.stringify({ default: secretKey }) }
  const handlers: Record<string, Handler> = { 'admin-users': await loadFunction('admin-users', env), push: await loadFunction('push', env) }

  async function close() {
    for (const socket of sockets.clients) socket.terminate()
    for (const channel of channels) drop(channel)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await publishing
    await db.close()
  }

  return { url, publishableKey, secretKey, env, close }
}
