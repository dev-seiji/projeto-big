import { createClient, FunctionsHttpError, isAuthRetryableFetchError } from '@supabase/supabase-js'
import type { Api, Profile, ReplenishmentRequest } from './types'
import { toEmail, toUsername } from './username'

const OFFLINE = 'Sem conexão com o sistema. Confira a internet e tente de novo.'
const DEACTIVATED = 'Este aparelho está desativado. Fale com o administrador.'
const DENIED = '42501'
const DUPLICATE = '23505'
const INVALID_STATUS = '23514'

/** Só culpa a internet quando a falha é mesmo de rede; o erro original fica no console. */
function explain(error: { message: string }): Error {
  console.error(error)
  const network = isAuthRetryableFetchError(error) || /fetch|network|load failed|timed out|timeout|abort|send a request/i.test(error.message)
  return new Error(network ? OFFLINE : 'O sistema recusou a operação. Tente de novo e, se continuar, avise o administrador.')
}

export function createSupabaseApi(url: string, key: string): Api {
  const db = createClient(url, key, {
    // Sem limite, uma conexão pendurada deixaria a tela em "Enviando…" para sempre.
    global: { fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(20_000) }) },
  })

  async function ownProfile(id: string): Promise<Profile | null> {
    const { data, error } = await db.from('profiles').select('*').eq('id', id).maybeSingle()
    if (error) throw explain(error)
    // Conta desativada não lê nem o próprio perfil, então chega aqui como null.
    return data
  }

  /** Para conta desativada a RLS responde vazio, sem erro. Sair daqui leva o app ao login. */
  async function leaveIfDeactivated() {
    const { data } = await db.auth.getSession()
    if (!data.session) return
    // Se a conferência falhar por rede, vale o resultado de quem chamou.
    const profile = await ownProfile(data.session.user.id).catch(() => undefined)
    if (profile === null) await db.auth.signOut({ scope: 'local' })
  }

  async function invokeAdmin(body: object) {
    const { error } = await db.functions.invoke('admin-users', { body })
    if (error instanceof FunctionsHttpError) {
      const answer = await error.context.json().catch(() => null)
      throw new Error(answer?.error ?? 'Não foi possível salvar. Tente de novo.')
    }
    if (error) throw explain(error)
  }

  return {
    async currentProfile() {
      const { data, error } = await db.auth.getSession()
      // Sem rede para renovar a sessão não é o mesmo que ter saído.
      if (error && isAuthRetryableFetchError(error)) throw explain(error)
      if (!data.session) return null
      const profile = await ownProfile(data.session.user.id)
      if (!profile) await db.auth.signOut({ scope: 'local' })
      return profile
    },

    async signIn(username, password) {
      if (!toUsername(username)) throw new Error('Usuário ou senha incorretos.')
      const { data, error } = await db.auth.signInWithPassword({ email: toEmail(username), password })
      if (error?.code === 'user_banned') throw new Error(DEACTIVATED)
      if (error?.code === 'invalid_credentials') throw new Error('Usuário ou senha incorretos.')
      if (error?.status === 429) throw new Error('Muitas tentativas. Espere um minuto e tente de novo.')
      if (error) throw explain(error)
      const profile = await ownProfile(data.user.id)
      if (!profile) {
        await db.auth.signOut({ scope: 'local' })
        throw new Error(DEACTIVATED)
      }
      return profile
    },

    async signOut() {
      await db.auth.signOut({ scope: 'local' })
    },

    onSessionChange(onChange) {
      const { data } = db.auth.onAuthStateChange((event, session) => {
        // A sessão inicial é tratada por currentProfile. O setTimeout evita travar o cliente:
        // chamar o Supabase dentro deste callback causa deadlock.
        if (event !== 'INITIAL_SESSION') setTimeout(() => onChange(session?.user.id ?? null))
      })
      return () => data.subscription.unsubscribe()
    },

    async listRequests() {
      const select = () => db.from('replenishment_requests').select('*, requester:profiles!requested_by(name)')
      // Finalizados pela última mudança: a falta marcada agora num pedido antigo precisa aparecer.
      const [open, closed] = await Promise.all([
        select().in('status', ['pendente', 'em_separacao']).order('created_at', { ascending: false }),
        select()
          .in('status', ['sem_estoque', 'entregue', 'cancelada'])
          .order('updated_at', { ascending: false })
          .limit(100),
      ])
      const error = open.error ?? closed.error
      if (error) throw explain(error)
      const rows = [...open.data!, ...closed.data!] as unknown as ReplenishmentRequest[]
      if (rows.length === 0) await leaveIfDeactivated()
      // O pedido que muda de status entre as duas consultas pode vir nas duas: fica a versão mais nova.
      rows.sort((a, b) => a.updated_at.localeCompare(b.updated_at))
      return [...new Map(rows.map((r) => [r.id, r])).values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
    },

    async createRequest(request, photo) {
      let photo_url: string | null = null
      if (photo) {
        const { data, error: sessionError } = await db.auth.getSession()
        if (sessionError && isAuthRetryableFetchError(sessionError)) throw explain(sessionError)
        if (!data.session) throw new Error('A sessão terminou. Entre de novo.')
        photo_url = `${data.session.user.id}/${request.id}.jpg`
        const { error } = await db.storage
          .from('request-photos')
          .upload(photo_url, photo, { contentType: 'image/jpeg' })
        // Já existe: a tentativa anterior subiu a foto e falhou depois.
        if (error && !('statusCode' in error && String(error.statusCode) === '409')) {
          const reason = explain(error)
          if (reason.message === OFFLINE) throw reason
          await leaveIfDeactivated()
          throw new Error('A foto não foi enviada. Tente de novo ou peça sem foto.')
        }
      }
      const { error } = await db.from('replenishment_requests').insert({ ...request, photo_url })
      // Id repetido: o pedido foi gravado antes e só a resposta se perdeu.
      if (!error || error.code === DUPLICATE) return
      if (error.code === DENIED) await leaveIfDeactivated()
      throw explain(error)
    },

    async cancelRequest(id) {
      const { data, error } = await db
        .from('replenishment_requests')
        .update({ status: 'cancelada' })
        .eq('id', id)
        .select('id')
      // A regra do banco recusa o cancelamento depois que o estoque começa a separar.
      if (error && error.code !== INVALID_STATUS) throw explain(error)
      if (error || data.length === 0) {
        await leaveIfDeactivated()
        throw new Error('Não deu para cancelar: o estoque já pegou este pedido.')
      }
    },

    async photoSrc(path) {
      const { data, error } = await db.storage.from('request-photos').createSignedUrl(path, 3600)
      if (error) throw explain(error)
      return data.signedUrl
    },

    subscribe(onChange, onLive) {
      const channel = db
        .channel('pedidos')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'replenishment_requests' }, onChange)
        .subscribe((status) => {
          onLive(status === 'SUBSCRIBED')
          // Busca o que mudou enquanto a conexão esteve fora.
          if (status === 'SUBSCRIBED') onChange()
        })
      return () => void db.removeChannel(channel)
    },

    async listUsers() {
      const { data, error } = await db.from('profiles').select('*').order('name')
      if (error) throw explain(error)
      if (data.length === 0) await leaveIfDeactivated()
      return data
    },

    createUser: (user) => invokeAdmin({ action: 'create', ...user }),
    setUserActive: (id, active) => invokeAdmin({ action: 'set-active', id, active }),
  }
}
