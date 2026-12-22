import { STATUS_LABEL } from './requests'
import type { ReplenishmentRequest } from './types'

const HEADER = [
  'Pedido em', 'Aparelho', 'Item', 'Código', 'Quantidade', 'Ainda na loja', 'Etiqueta e preço', 'Urgente',
  'Situação', 'Local', 'Observação', 'Observação do estoque', 'Atendido por', 'Finalizado em', 'Cancelado por', 'Motivo do cancelamento',
]

/** O Excel converte número e data ao abrir: 00123 vira 123, e 3-4 vira 3 de abril. A fórmula de texto preserva. */
const exact = (text: string) => `="${text.replaceAll('"', '""')}"`
const yesNo = (value: boolean) => (value ? 'Sim' : 'Não')
const quote = (value: string) => (/[;"\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value)

/** O apóstrofo impede o Excel de executar como fórmula um texto digitado por alguém. */
function typed(text: string | null | undefined, isCode = false) {
  if (!text) return ''
  // Código como -204A: estes caracteres não formam fórmula perigosa, e o apóstrofo apareceria no Excel.
  if (isCode && /^[+-][\w .,:/-]*$/.test(text)) return exact(text)
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(text)) return "'" + text
  // 255 é o limite do Excel para texto dentro de fórmula.
  return text.length <= 255 && (isCode || /^[\d\s.,:/-]*\d[\d\s.,:/-]*(e[+-]?\d+)?$/i.test(text)) ? exact(text) : text
}

function when(iso: string | null) {
  if (!iso) return ''
  const date = new Date(iso)
  const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  return `${date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })} ${time}`
}

/** CSV no formato que o Excel em português abre direto: BOM, ponto e vírgula e CRLF. */
export function toCsv(rows: ReplenishmentRequest[]): string {
  const lines = rows.map((r) => [
    when(r.created_at),
    typed(r.requester?.name),
    typed(r.item_description),
    typed(r.item_code, true),
    String(r.requested_qty),
    String(r.current_qty ?? ''),
    yesNo(r.needs_label_and_price),
    yesNo(r.priority === 'urgente'),
    STATUS_LABEL[r.status],
    typed(r.location_note),
    typed(r.notes),
    typed(r.stock_notes),
    typed(r.assignee?.name),
    when(r.completed_at),
    typed(r.canceler?.name),
    typed(r.cancel_reason),
  ])
  return '\uFEFF' + [HEADER, ...lines].map((line) => line.map(quote).join(';') + '\r\n').join('')
}
