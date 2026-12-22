import type { ReplenishmentRequest, Status } from './types'

export const STATUS_LABEL: Record<Status, string> = {
  pendente: 'Aguardando',
  em_separacao: 'Em separação',
  entregue: 'Entregue',
  sem_estoque: 'Acabou no estoque',
  cancelada: 'Cancelado',
}

/** Todo pedido em aberto aparece, por mais antigo que seja; os que mudaram por último completam a lista. */
export function requestsOnScreen(requests: ReplenishmentRequest[], limit = 30): ReplenishmentRequest[] {
  const isOpen = (r: ReplenishmentRequest) => r.status === 'pendente' || r.status === 'em_separacao'
  const room = Math.max(0, limit - requests.filter(isOpen).length)
  const closed = requests
    .filter((r) => !isOpen(r) && r.status !== 'cancelada')
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, room)
  return requests.filter((r) => isOpen(r) || closed.includes(r))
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

/** Muda quando o estoque marca falta de novo no mesmo pedido, para o aviso reaparecer. */
export const outOfStockKey = (request: ReplenishmentRequest) => `${request.id}:${request.updated_at}`

export function ownOutOfStock(requests: ReplenishmentRequest[], profileId: string): ReplenishmentRequest[] {
  return requests.filter((r) => r.status === 'sem_estoque' && r.requested_by === profileId)
}
