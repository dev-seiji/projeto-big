import { formatWhen } from '@/components/request'
import { expect, test, vi } from 'vitest'
import { dayRange, newId, ownOutOfStock, recentItems, requestsOnScreen, stockQueue } from './requests'
import type { ReplenishmentRequest } from './types'
import { toEmail, toUsername } from './username'

const request = (fields: Partial<ReplenishmentRequest>) => fields as ReplenishmentRequest

test('nome do aparelho e usuário digitado chegam ao mesmo login', () => {
  expect(toUsername('  Balcão 1 ')).toBe('balcao-1')
  expect(toUsername('BALCAO-1')).toBe('balcao-1')
  expect(toUsername('--Depósito / Fundo--')).toBe('deposito-fundo')
  expect(toEmail('Balcão 1')).toBe('balcao-1@aparelho.internal')
})

test('sugestões não repetem por maiúsculas e respeitam o limite', () => {
  const list = ['Luva M', 'LUVA m', 'Trena'].map((item_description) => request({ item_description }))
  expect(recentItems(list)).toEqual(['Luva M', 'Trena'])
  expect(recentItems(list, 1)).toEqual(['Luva M'])
})

test('pedido em aberto nunca some da lista', () => {
  const list = (['entregue', 'cancelada', 'entregue', 'sem_estoque', 'pendente'] as const).map((status, i) =>
    request({ id: String(i), status, updated_at: `2026-01-0${i + 1}` }),
  )
  // O 3 é antigo, mas o estoque acabou de marcar a falta.
  expect(requestsOnScreen(list, 2).map((r) => r.id)).toEqual(['3', '4'])
  expect(requestsOnScreen(list, 0).map((r) => r.id)).toEqual(['4'])
})

test('pedido cancelado pelo administrador aparece mesmo com a lista cheia; o que a loja cancelou, não', () => {
  const list = [
    ...Array.from({ length: 30 }, (_, i) => request({ id: String(i), status: 'pendente' })),
    request({ id: 'adm', status: 'cancelada', requested_by: 'eu', canceled_by: 'adm', updated_at: '2026-01-01' }),
    request({ id: 'eu', status: 'cancelada', requested_by: 'eu', canceled_by: 'eu', updated_at: '2026-01-02' }),
  ]
  expect(requestsOnScreen(list).map((r) => r.id).slice(30)).toEqual(['adm'])
  // E não tira a vaga da falta.
  const missing = request({ id: 'falta', status: 'sem_estoque', updated_at: '2026-01-01' })
  expect(requestsOnScreen([list[30], missing], 1).map((r) => r.id)).toEqual(['adm', 'falta'])
})

test('aviso de falta só para quem pediu', () => {
  const list = [
    request({ id: 'a', status: 'sem_estoque', requested_by: 'eu' }),
    request({ id: 'b', status: 'sem_estoque', requested_by: 'outro' }),
    request({ id: 'c', status: 'pendente', requested_by: 'eu' }),
  ]
  expect(ownOutOfStock(list, 'eu').map((r) => r.id)).toEqual(['a'])
})

test('id do pedido é um UUID válido mesmo sem https', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  expect(newId()).toMatch(uuid)
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  expect(newId()).toMatch(uuid)
  vi.unstubAllGlobals()
})

test('fila do estoque: urgente primeiro, depois o mais antigo, só pedidos em aberto', () => {
  const list = [
    request({ id: 'novo', status: 'pendente', priority: 'normal', created_at: '2026-01-03' }),
    request({ id: 'urgente', status: 'pendente', priority: 'urgente', created_at: '2026-01-04' }),
    request({ id: 'antigo', status: 'em_separacao', priority: 'normal', created_at: '2026-01-01' }),
    request({ id: 'pronto', status: 'entregue', priority: 'urgente', created_at: '2026-01-01' }),
  ]
  expect(stockQueue(list).map((r) => r.id)).toEqual(['urgente', 'antigo', 'novo'])
})

test('o último dia do filtro entra inteiro', () => {
  const { start, end } = dayRange({ from: '2026-01-31', to: '2026-01-31' })
  expect(new Date(end!).getTime() - new Date(start!).getTime()).toBe(24 * 60 * 60 * 1000)
  expect(dayRange({ from: '', to: '' })).toEqual({ start: undefined, end: undefined })
})

test('data de outro ano mostra o ano', () => {
  const now = new Date()
  expect(formatWhen(new Date(now.getFullYear() - 1, 0, 5, 12).toISOString())).toContain(String(now.getFullYear() - 1))
  expect(formatWhen(now.toISOString())).toMatch(/^\d\d:\d\d$/)
})
