import { createClient } from 'npm:@supabase/supabase-js@2'
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors'
// Fora de supabase/functions: o deploy precisa de `supabase functions deploy --use-api`.
import { toEmail, toUsername } from '../../../src/lib/username.ts'

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: corsHeaders })
const fail = (status: number, error: string) => reply(status, { error })

function internalError(step: string, error: { message: string }) {
  console.error(step, error.message)
  return fail(500, 'Não foi possível concluir. Tente de novo.')
}

// Projetos novos só têm as chaves secretas em JSON; os antigos, a service_role.
const secretKey =
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
const admin = createClient(Deno.env.get('SUPABASE_URL')!, secretKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

/** Uma queda no meio do cadastro deixa a conta no Auth sem perfil: o nome fica preso e o aparelho não aparece. */
async function removeOrphan(username: string) {
  const { data: profile, error } = await admin.from('profiles').select('id').eq('username', username).maybeSingle()
  if (error || profile) return false
  // É o jeito de achar a conta pelo e-mail; não envia mensagem.
  const { data, error: linkError } = await admin.auth.admin.generateLink({ type: 'magiclink', email: toEmail(username) })
  if (linkError) return false
  return !(await admin.auth.admin.deleteUser(data.user.id)).error
}

async function createUser(body: Record<string, unknown>) {
  const { password, role } = body
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const username = typeof body.username === 'string' ? toUsername(body.username) : ''

  if (!name || name.length > 60) return fail(400, 'Informe o nome do aparelho, com até 60 caracteres.')
  if (!username || username.length > 40) return fail(400, 'Informe um usuário com letras ou números, até 40 caracteres.')
  // O Auth usa bcrypt, que só aceita até 72 bytes.
  if (typeof password !== 'string' || password.length < 8 || new TextEncoder().encode(password).length > 72) {
    return fail(400, 'A senha precisa ter de 8 a 72 caracteres.')
  }
  if (role !== 'vendedor' && role !== 'estoquista' && role !== 'admin') return fail(400, 'Perfil inválido.')

  const createAuth = () => admin.auth.admin.createUser({ email: toEmail(username), password, email_confirm: true })
  let { data, error } = await createAuth()
  if (error?.code === 'email_exists' && (await removeOrphan(username))) ({ data, error } = await createAuth())
  if (error?.code === 'email_exists') return fail(409, 'Já existe um aparelho com esse usuário.')
  if (error?.code === 'weak_password') return fail(400, 'Senha fraca. Escolha outra.')
  if (error) return internalError('criar no Auth', error)

  const { id } = data.user!
  const { error: profileError } = await admin.from('profiles').insert({ id, name, username, role })
  if (profileError) {
    const { error: undoError } = await admin.auth.admin.deleteUser(id)
    if (undoError) console.error('desfazer no Auth', id, undoError.message)
    return internalError('gravar perfil', profileError)
  }
  return reply(200, { ok: true })
}

async function setActive(callerId: string, { id, active }: Record<string, unknown>) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || typeof active !== 'boolean') {
    return fail(400, 'Dados inválidos.')
  }
  if (id.toLowerCase() === callerId && !active) return fail(400, 'Você não pode desativar a própria conta.')

  const setProfile = async () => {
    const { data, error } = await admin.from('profiles').update({ active }).eq('id', id).select('id').maybeSingle()
    if (error) return internalError('atualizar perfil', error)
    return data ? null : fail(404, 'Aparelho não encontrado.')
  }
  const setBan = async () => {
    const { error } = await admin.auth.admin.updateUserById(id, { ban_duration: active ? 'none' : '876000h' })
    if (error?.code === 'user_not_found') return fail(404, 'Aparelho não encontrado.')
    return error ? internalError('atualizar bloqueio no Auth', error) : null
  }

  // O perfil é o que libera o acesso: sai primeiro ao desativar e volta por último ao reativar.
  const [first, second] = active ? [setBan, setProfile] : [setProfile, setBan]
  return (await first()) ?? (await second()) ?? reply(200, { ok: true })
}

async function handle(req: Request) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== 'POST') return fail(405, 'Método não permitido.')

  const token = req.headers.get('Authorization')?.replace(/^Bearer /i, '')
  if (!token) return fail(401, 'Entre de novo para continuar.')
  const { data: auth, error: authError } = await admin.auth.getUser(token)
  if (authError || !auth.user) return fail(401, 'Entre de novo para continuar.')

  const { data: caller, error: callerError } = await admin
    .from('profiles')
    .select('role, active')
    .eq('id', auth.user.id)
    .maybeSingle()
  if (callerError) return internalError('ler perfil do chamador', callerError)
  if (!caller?.active || caller.role !== 'admin') return fail(403, 'Só o administrador pode fazer isso.')

  const body = await req.json().catch(() => null)
  if (body?.action === 'create') return createUser(body)
  if (body?.action === 'set-active') return setActive(auth.user.id, body)
  return fail(400, 'Ação inválida.')
}

Deno.serve((req: Request) => handle(req).catch((error) => internalError('inesperado', error)))
