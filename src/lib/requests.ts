import type { HistoryFilter, ReplenishmentRequest, Status } from './types'

export const STATUS_LABEL: Record<Status, string> = {
  pendente: 'Aguardando',
  em_separacao: 'Em separação',
  entregue: 'Entregue',
  sem_estoque: 'Acabou no estoque',
  cancelada: 'Cancelado',
}

/**
 * Todo pedido em aberto aparece, por mais antigo que seja; os que mudaram por último completam a lista.
 * O que a própria loja cancelou some; o cancelado pelo administrador aparece mesmo com a lista cheia, para a loja saber.
 */
export function requestsOnScreen(requests: ReplenishmentRequest[], limit = 30): ReplenishmentRequest[] {
  const isOpen = (r: ReplenishmentRequest) => r.status === 'pendente' || r.status === 'em_separacao'
  const canceledByAdmin = (r: ReplenishmentRequest) => r.status === 'cancelada' && r.canceled_by !== r.requested_by
  const room = Math.max(0, limit - requests.filter(isOpen).length)
  const closed = requests
    .filter((r) => !isOpen(r) && r.status !== 'cancelada')
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, room)
  return requests.filter((r) => isOpen(r) || canceledByAdmin(r) || closed.includes(r))
}

/** Nomes de itens já pedidos, sem repetir por diferença de maiúsculas, do mais recente ao mais antigo. */
export function recentItems(requests: ReplenishmentRequest[], limit = 50): string[] {
  const seen = new Map<string, string>()
  for (const { item_description } of requests) {
    const key = item_description.toLocaleLowerCase('pt-BR')
    if (!seen.has(key)) seen.set(key, item_description)
  }
  return [...seen.values()].slice(0, limit)
}

/** Fila do estoque: urgentes primeiro e, dentro de cada grupo, o mais antigo. */
export function stockQueue(requests: ReplenishmentRequest[]): ReplenishmentRequest[] {
  return requests
    .filter((r) => r.status === 'pendente' || r.status === 'em_separacao')
    .sort(
      (a, b) =>
        Number(b.priority === 'urgente') - Number(a.priority === 'urgente') || a.created_at.localeCompare(b.created_at),
    )
}

/** Dias do filtro em instantes: do começo do primeiro dia ao começo do dia seguinte ao último. */
export function dayRange({ from, to }: Pick<HistoryFilter, 'from' | 'to'>) {
  const start = from ? new Date(`${from}T00:00`) : null
  const end = to ? new Date(`${to}T00:00`) : null
  end?.setDate(end.getDate() + 1)
  return { start: start?.toISOString(), end: end?.toISOString() }
}

/** Muda quando o estoque marca falta de novo no mesmo pedido, para o aviso reaparecer. */
export const outOfStockKey = (request: ReplenishmentRequest) => `${request.id}:${request.updated_at}`

export function ownOutOfStock(requests: ReplenishmentRequest[], profileId: string): ReplenishmentRequest[] {
  return requests.filter((r) => r.status === 'sem_estoque' && r.requested_by === profileId)
}

/** UUID v4. O randomUUID não existe em http://, usado para testar pelo celular na rede local. */
export function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}
