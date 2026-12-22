import { expect, test, vi } from 'vitest'
import { newId, ownOutOfStock, recentItems, requestsOnScreen } from './requests'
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
