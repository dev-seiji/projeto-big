import { createClient } from 'npm:@supabase/supabase-js@2'
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors'
import { createKey, fromBase64Url, publicKeyOf, send, type Subscription } from './webpush.ts'

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: corsHeaders })
const fail = (status: number, error: string) => reply(status, { error })

// Projetos novos só têm as chaves secretas em JSON; os antigos, a service_role.
const secretKey =
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
const url = Deno.env.get('SUPABASE_URL')!
const db = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } })

// O endereço vem do aparelho. Sem esta lista, a função poderia ser usada para chamar qualquer site.
const SERVICES = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w-]+(\.[\w-]+)*\.(push\.apple\.com|notify\.windows\.com))\//

/** Com o segredo PUSH_KEY (a chave JWK em base64) no projeto, vale ele. Sem ele, a função cria a chave e guarda no banco. */
async function appKey(): Promise<JsonWebKey> {
  const secret = Deno.env.get('PUSH_KEY')
  if (secret) return JSON.parse(atob(secret))
  const read = async () => {
    const { data, error } = await db.from('push_keys').select('jwk').maybeSingle()
    if (error) throw error
    return data?.jwk
  }
  const saved = await read()
  if (saved) return saved
  const jwk = await createKey()
  const { error } = await db.from('push_keys').insert({ jwk })
  if (!error) return jwk
  // Outro aparelho pediu ao mesmo tempo e gravou primeiro: vale a dele.
  if (error.code === '23505') return read()
  throw error
}

const isBytes = (value: unknown, size: number) => {
  try {
    return typeof value === 'string' && fromBase64Url(value).length === size
  } catch {
    return false
  }
}

async function subscribe(profileId: string, token: string, { endpoint, p256dh, auth }: Record<string, unknown>) {
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !SERVICES.test(endpoint) || !isBytes(p256dh, 65) || !isBytes(auth, 16)) {
    return fail(400, 'Este navegador não é aceito para notificações.')
  }
  // O getUser já conferiu o token: aqui é só ler. É a sessão que leva a inscrição junto quando termina.
  const { session_id } = JSON.parse(new TextDecoder().decode(fromBase64Url(token.split('.')[1])))
  if (!session_id) return fail(401, 'Entre de novo para continuar.')
  // Num comando só, para não perder um aviso no meio. O mesmo navegador pode trocar de conta: vale a última que entrou.
  const { error } = await db
    .from('push_subscriptions')
    .upsert({ endpoint, p256dh, auth, profile_id: profileId, session_id, created_at: new Date().toISOString() }, { onConflict: 'endpoint' })
  if (error) throw error
  return reply(200, { ok: true })
}

async function unsubscribe(profileId: string, { endpoint }: Record<string, unknown>) {
  if (typeof endpoint !== 'string') return fail(400, 'Dados inválidos.')
  const { error } = await db.from('push_subscriptions').delete().eq('endpoint', endpoint).eq('profile_id', profileId)
  if (error) throw error
  return reply(200, { ok: true })
}

/** Mesma regra do som: pedido novo avisa estoque e administrador; "Acabou" avisa só quem pediu. */
async function notify(callerId: string, { id }: Record<string, unknown>) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return fail(400, 'Dados inválidos.')
  const found = await db
    .from('replenishment_requests')
    .select('id, item_description, requested_qty, priority, status, stock_notes, requested_by, assigned_to')
    .eq('id', id)
    .maybeSingle()
  if (found.error) throw found.error
  const request = found.data
  const isNew = request?.status === 'pendente' && request.requested_by === callerId
  const isOut = request?.status === 'sem_estoque' && request.assigned_to === callerId
  if (!request || !(isNew || isOut)) return reply(200, { sent: 0 })

  const log = await db
    .from('request_logs')
    .select('id')
    .eq('request_id', id)
    .eq('to_status', request.status)
    .order('created_at', { ascending: false })
    .limit(1)
    .single()
  if (log.error) throw log.error

  const profiles = db.from('profiles').select('id').eq('active', true).neq('id', callerId)
  const people = await (isNew ? profiles.in('role', ['estoquista', 'admin']) : profiles.eq('id', request.requested_by))
  if (people.error) throw people.error
  if (people.data.length === 0) return reply(200, { sent: 0 })
  const devices = await db
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .in('profile_id', people.data.map((person) => person.id))
  if (devices.error) throw devices.error
  if (devices.data.length === 0) return reply(200, { sent: 0 })

  const message = JSON.stringify(
    isNew
      ? {
          title: request.priority === 'urgente' ? 'Pedido urgente' : 'Novo pedido',
          body: `${request.requested_qty} × ${request.item_description}`,
          url: '/estoque',
          tag: request.id,
        }
      : {
          title: 'Acabou no estoque',
          body: [request.item_description, request.stock_notes].filter(Boolean).join(': '),
          url: '/solicitar',
          tag: request.id,
        },
  )
  const jwk = await appKey()
  // Um aviso por mudança: sem isto, repetir a chamada encheria os aparelhos de avisos. Só na hora de enviar: se o banco falhar antes, dá para tentar de novo.
  const first = await db.from('push_notices').insert({ log_id: log.data.id })
  if (first.error?.code === '23505') return reply(200, { sent: 0 })
  if (first.error) throw first.error
  const results = await Promise.all(
    (devices.data as Subscription[]).map(async (device) => {
      const attempt = () => send(device, message, jwk, url).catch((error) => (console.error('envio', error.message), 0))
      const gone = (status: number) => status === 404 || status === 410
      let status = await attempt()
      // O serviço do Google às vezes nega uma inscrição recém-criada e a aceita segundos depois. O app espera até 20 s.
      for (const wait of [5000, 8000]) {
        if (!gone(status)) break
        await new Promise((done) => setTimeout(done, wait))
        // Quem saiu ou foi desativado durante a espera não recebe mais.
        const still = await db.from('push_subscriptions').select('endpoint').match({ ...device }).maybeSingle()
        if (!still.error && !still.data) return false
        status = await attempt()
      }
      // Continua negando: o aparelho desligou as notificações ou apagou o app. A confirmada há pouco pode ser só demora do serviço.
      // Com as chaves: se ele renovou a inscrição nesse meio-tempo, a nova fica.
      const recent = new Date(Date.now() - 600_000).toISOString()
      if (gone(status)) await db.from('push_subscriptions').delete().match({ ...device }).lt('created_at', recent)
      else if (status < 200 || status > 299) console.error('serviço de notificação respondeu', status)
      return status >= 200 && status <= 299
    }),
  )
  return reply(200, { sent: results.filter(Boolean).length })
}

async function handle(req: Request) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== 'POST') return fail(405, 'Método não permitido.')

  const token = req.headers.get('Authorization')?.replace(/^Bearer /i, '')
  if (!token) return fail(401, 'Entre de novo para continuar.')
  const { data: auth, error: authError } = await db.auth.getUser(token)
  if (authError || !auth.user) return fail(401, 'Entre de novo para continuar.')
  const caller = await db.from('profiles').select('id').eq('id', auth.user.id).eq('active', true).maybeSingle()
  if (caller.error) throw caller.error
  if (!caller.data) return fail(403, 'Este aparelho está desativado.')

  const body = await req.json().catch(() => null)
  if (body?.action === 'key') return reply(200, { key: publicKeyOf(await appKey()) })
  if (body?.action === 'subscribe') return subscribe(auth.user.id, token, body)
  if (body?.action === 'unsubscribe') return unsubscribe(auth.user.id, body)
  if (body?.action === 'notify') return notify(auth.user.id, body)
  return fail(400, 'Ação inválida.')
}

Deno.serve((req: Request) =>
  handle(req).catch((error) => {
    console.error('inesperado', error.message)
    return fail(500, 'Não foi possível concluir. Tente de novo.')
  }),
)
