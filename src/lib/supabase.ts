import { createClient, FunctionsHttpError, isAuthRetryableFetchError } from '@supabase/supabase-js'
import { dayRange } from './requests'
import type { Api, HistoryFilter, Profile, ReplenishmentRequest, RequestLog, Status } from './types'
import { toEmail, toUsername } from './username'

const OFFLINE = 'Sem conexão com o sistema. Confira a internet e tente de novo.'
/** A mesma para conta desativada: o Supabase a informa sem conferir a senha, e isso revelaria que a conta existe. */
const WRONG_LOGIN = 'Usuário ou senha incorretos, ou aparelho desativado.'
const DEACTIVATED = 'Este aparelho está desativado. Fale com o administrador.'
const CHANGED = 'Outro aparelho já mudou este pedido. Confira como ele está agora.'
const DENIED = '42501'
const DUPLICATE = '23505'
const INVALID_STATUS = '23514'
const HISTORY_PAGE = 50
/** Máximo de linhas que o Supabase devolve por consulta. */
const EXPORT_PAGE = 1000
const REQUEST_FIELDS = '*, requester:profiles!requested_by(name), assignee:profiles!assigned_to(name), canceler:profiles!canceled_by(name)'

/** Só culpa a internet quando a falha é mesmo de rede; o erro original fica no console. */
function explain(error: { message: string }): Error {
  console.error(error)
  const network = isAuthRetryableFetchError(error) || /fetch|network|load failed|timed out|timeout|abort|send a request/i.test(error.message)
  return new Error(network ? OFFLINE : 'O sistema recusou a operação. Tente de novo e, se continuar, avise o administrador.')
}

export function createSupabaseApi(url: string, key: string): Api {
  const db = createClient(url, key, {
    // Sem limite, uma conexão pendurada deixaria a tela em "Enviando…" para sempre.
    global: {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          signal: init?.signal ?? AbortSignal.timeout(20_000),
          // O aviso segue mesmo se a pessoa fechar o app ou apagar a tela logo depois de enviar o pedido.
          keepalive: String(input).endsWith('/functions/v1/push'),
        }),
    },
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

  /** O banco pode ter gravado e só a resposta se perdido: repetir a ação não pode culpar outro aparelho. */
  async function savedBefore(id: string, status: Status, note: string | null) {
    const { data, error } = await db
      .from('replenishment_requests')
      .select('status, assigned_to, stock_notes, canceled_by, cancel_reason')
      .eq('id', id)
      .maybeSingle()
    if (error) throw explain(error)
    if (data?.status !== status) return false
    const [savedNote, author] = status === 'cancelada' ? [data.cancel_reason, data.canceled_by] : [data.stock_notes, data.assigned_to]
    return savedNote === note && author === (await db.auth.getSession()).data.session?.user.id
  }

  function history(filter: HistoryFilter) {
    const { start, end } = dayRange(filter)
    let query = db.from('replenishment_requests').select(REQUEST_FIELDS)
    if (start) query = query.gte('created_at', start)
    if (end) query = query.lt('created_at', end)
    if (filter.status) query = query.eq('status', filter.status)
    if (filter.urgentOnly) query = query.eq('priority', 'urgente')
    return query
  }

  async function invoke(name: 'admin-users' | 'push', body: object) {
    const { data, error } = await db.functions.invoke(name, { body })
    if (error instanceof FunctionsHttpError) {
      const answer = await error.context.json().catch(() => null)
      if (error.context.status === 401 || error.context.status === 403) await leaveIfDeactivated()
      throw new Error(answer?.error ?? 'Não foi possível salvar. Tente de novo.')
    }
    if (error) throw explain(error)
    return data
  }

  /** Sem esperar: o pedido já está gravado, e o som e a lista não dependem disto. */
  const sendPush = (id: string) => void invoke('push', { action: 'notify', id }).catch(console.error)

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
      if (!toUsername(username)) throw new Error(WRONG_LOGIN)
      const { data, error } = await db.auth.signInWithPassword({ email: toEmail(username), password })
      if (error?.code === 'user_banned' || error?.code === 'invalid_credentials') throw new Error(WRONG_LOGIN)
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
      const select = () => db.from('replenishment_requests').select(REQUEST_FIELDS)
      // A falta conta como aberta: some só quando é resolvida, não quando outros 100 pedidos terminam.
      const [open, closed] = await Promise.all([
        select().in('status', ['pendente', 'em_separacao', 'sem_estoque']).order('created_at', { ascending: false }),
        select()
          .in('status', ['entregue', 'cancelada'])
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
      if (!error || error.code === DUPLICATE) return sendPush(request.id)
      // O limite de pedidos pendentes: a mensagem já vem do banco pronta para a tela.
      if (error.code === 'P0001') throw new Error(error.message)
      if (error.code === DENIED) await leaveIfDeactivated()
      throw explain(error)
    },

    async cancelRequest(request, reason) {
      const { data, error } = await db
        .from('replenishment_requests')
        .update({ status: 'cancelada', cancel_reason: reason })
        .eq('id', request.id)
        .eq('status', request.status)
        .select('id')
      if (error && error.code !== INVALID_STATUS) throw explain(error)
      if (error || data.length === 0) {
        if (await savedBefore(request.id, 'cancelada', reason)) return
        await leaveIfDeactivated()
        throw new Error(request.status === 'pendente' ? 'Não deu para cancelar: o estoque já pegou este pedido.' : CHANGED)
      }
    },

    async updateStatus(request, status, stockNotes) {
      // Quem atendeu (assigned_to) é gravado pelo banco.
      const { data, error } = await db
        .from('replenishment_requests')
        .update({ status, stock_notes: stockNotes })
        .eq('id', request.id)
        // Sem isto, dois aparelhos pegariam o mesmo pedido e o segundo não ficaria sabendo.
        .eq('status', request.status)
        .select('id')
      if (error && error.code !== INVALID_STATUS) throw explain(error)
      if (error || data.length === 0) {
        if (!(await savedBefore(request.id, status, stockNotes))) {
          await leaveIfDeactivated()
          throw new Error(CHANGED)
        }
      }
      if (status === 'sem_estoque') sendPush(request.id)
    },

    async listHistory(filter, offset) {
      const { data, error } = await history(filter)
        .order('created_at', { ascending: false })
        // O id desempata: sem ordem fixa, uma linha poderia repetir ou faltar entre páginas.
        .order('id')
        // Uma linha a mais só para saber se existe próxima página.
        .range(offset, offset + HISTORY_PAGE)
      if (error) throw explain(error)
      if (data.length === 0) await leaveIfDeactivated()
      const rows = data as unknown as ReplenishmentRequest[]
      return { rows: rows.slice(0, HISTORY_PAGE), hasMore: rows.length > HISTORY_PAGE }
    },

    async exportHistory(filter) {
      const rows: ReplenishmentRequest[] = []
      // Continua do último id, não da posição: pedido que sai do filtro no meio deslocaria as páginas e outro sumiria.
      for (;;) {
        const page = history(filter).order('id').limit(EXPORT_PAGE)
        const last = rows.at(-1)
        const { data, error } = await (last ? page.gt('id', last.id) : page)
        if (error) throw explain(error)
        rows.push(...(data as unknown as ReplenishmentRequest[]))
        if (data.length < EXPORT_PAGE) break
      }
      if (rows.length === 0) await leaveIfDeactivated()
      return rows.sort((a, b) => a.created_at.localeCompare(b.created_at))
    },

    async listLogs(requestId) {
      const { data, error } = await db
        .from('request_logs')
        .select('id, from_status, to_status, note, created_at, actor:profiles!actor_id(name)')
        .eq('request_id', requestId)
        .order('created_at')
      if (error) throw explain(error)
      if (data.length === 0) await leaveIfDeactivated()
      return data as unknown as RequestLog[]
    },

    async photoSrc(path) {
      const { data, error } = await db.storage.from('request-photos').createSignedUrl(path, 3600)
      if (error) throw explain(error)
      return data.signedUrl
    },

    subscribe(onChange, onLive) {
      const channel = db
        .channel('pedidos', { config: { private: true } })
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

    createUser: (user) => invoke('admin-users', { action: 'create', ...user }),
    setUserActive: (id, active) => invoke('admin-users', { action: 'set-active', id, active }),
    pushKey: async () => (await invoke('push', { action: 'key' })).key,
    savePush: (subscription) => invoke('push', { action: 'subscribe', ...subscription }),
    removePush: (endpoint) => invoke('push', { action: 'unsubscribe', endpoint }),
  }
}
