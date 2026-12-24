export type Role = 'vendedor' | 'estoquista' | 'admin'
export type Priority = 'normal' | 'urgente'
export type Status = 'pendente' | 'em_separacao' | 'entregue' | 'sem_estoque' | 'cancelada'

/** Uma conta por aparelho: `name` é o nome do aparelho, ex.: "Balcão 1". */
export interface Profile {
  id: string
  name: string
  username: string
  role: Role
  active: boolean
  created_at: string
}

export interface ReplenishmentRequest {
  id: string
  item_description: string
  item_code: string | null
  /** Caminho no bucket `request-photos`, não uma URL pública. */
  photo_url: string | null
  location_note: string | null
  current_qty: number | null
  requested_qty: number
  needs_label_and_price: boolean
  priority: Priority
  notes: string | null
  stock_notes: string | null
  status: Status
  requested_by: string
  assigned_to: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  canceled_by: string | null
  cancel_reason: string | null
  requester: { name: string } | null
  /** Último aparelho do estoque que mexeu no pedido. */
  assignee: { name: string } | null
  canceler: { name: string } | null
}

export interface RequestLog {
  id: string
  from_status: Status | null
  to_status: Status
  note: string | null
  created_at: string
  actor: { name: string } | null
}

export interface HistoryFilter {
  /** Dias no formato AAAA-MM-DD, no fuso do aparelho; vazio = sem limite. */
  from: string
  to: string
  status: Status | ''
  urgentOnly: boolean
}

export type NewRequest = Pick<
  ReplenishmentRequest,
  | 'id'
  | 'item_description'
  | 'item_code'
  | 'location_note'
  | 'current_qty'
  | 'requested_qty'
  | 'needs_label_and_price'
  | 'priority'
  | 'notes'
>

export interface NewUser {
  name: string
  username: string
  password: string
  role: Role
}

export interface Api {
  /** Perfil da sessão salva, ou null se não há sessão ou a conta está desativada. */
  currentProfile(): Promise<Profile | null>
  signIn(username: string, password: string): Promise<Profile>
  signOut(): Promise<void>
  /** Avisa quando a conta sai, é desativada ou é trocada em outra aba; devolve a função que cancela. */
  onSessionChange(onChange: (profileId: string | null) => void): () => void
  /** Todos os pedidos em aberto e os finalizados há pouco, mais recentes primeiro. */
  listRequests(): Promise<ReplenishmentRequest[]>
  /** Repetir a chamada com o mesmo `id` não duplica o pedido. */
  createRequest(request: NewRequest, photo: Blob | null): Promise<void>
  /** Falha se outro aparelho mudou o pedido depois que ele apareceu nesta tela. */
  cancelRequest(request: ReplenishmentRequest, reason: string | null): Promise<void>
  /** Falha se outro aparelho mudou o pedido depois que ele apareceu nesta tela. */
  updateStatus(request: ReplenishmentRequest, status: Status, stockNotes: string | null): Promise<void>
  /** Uma página do histórico, do mais novo ao mais antigo. */
  listHistory(filter: HistoryFilter, offset: number): Promise<{ rows: ReplenishmentRequest[]; hasMore: boolean }>
  /** Tudo o que o filtro alcança, do mais antigo ao mais novo. */
  exportHistory(filter: HistoryFilter): Promise<ReplenishmentRequest[]>
  /** Cada passo do pedido, na ordem em que aconteceu. */
  listLogs(requestId: string): Promise<RequestLog[]>
  /** Endereço temporário para exibir a foto. */
  photoSrc(path: string): Promise<string>
  /** Chama `onChange` a cada mudança em pedidos; devolve a função que cancela. */
  subscribe(onChange: () => void, onLive: (live: boolean) => void): () => void
  listUsers(): Promise<Profile[]>
  createUser(user: NewUser): Promise<void>
  setUserActive(id: string, active: boolean): Promise<void>
  /** Chave pública que o navegador pede para aceitar notificações deste app. */
  pushKey(): Promise<string>
  /** Liga as notificações deste navegador à conta aberta. */
  savePush(subscription: { endpoint: string; p256dh: string; auth: string }): Promise<void>
  removePush(endpoint: string): Promise<void>
}
