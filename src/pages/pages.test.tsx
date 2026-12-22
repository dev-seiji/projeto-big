// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '@/lib/api'
import type { Profile, ReplenishmentRequest } from '@/lib/types'
import { Estoque } from './Estoque'
import { Solicitar } from './Solicitar'

vi.mock('@/lib/api', () => ({ api: { cancelRequest: vi.fn(), updateStatus: vi.fn() } }))

const request = (id: string, item: string) =>
  ({
    id, item_description: item, requested_qty: 1, requested_by: 'loja', status: 'pendente', priority: 'normal',
    current_qty: null, created_at: '2026-01-05T12:00:00Z', updated_at: '2026-01-05T12:00:00Z', requester: { name: 'Balcão 1' }, assignee: null,
  }) as ReplenishmentRequest
const feed = (...requests: ReplenishmentRequest[]) => ({ requests, live: true, error: '', reload: vi.fn(async () => {}) })

let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('confirm', () => true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

const show = (screen: ReactNode) => act(() => root.render(screen))
const button = (text: string, inside: ParentNode = document) =>
  [...inside.querySelectorAll('button')].find((b) => b.textContent === text)!
const row = (item: string) => [...document.querySelectorAll('li')].find((li) => li.textContent.includes(item))!
const locked = (item: string) => row(item).querySelector('fieldset')!.disabled

/** Respostas do servidor que só chegam quando o teste manda. */
function pending(mock: (...args: never[]) => Promise<void>) {
  const answers: { ok: () => void; fail: (e: Error) => void }[] = []
  vi.mocked(mock).mockImplementation(() => new Promise<void>((ok, fail) => void answers.push({ ok, fail })))
  return answers
}

test('toque duplo em Cancelar envia um pedido só e não mostra erro', async () => {
  const answers = pending(api.cancelRequest)
  show(<Solicitar profile={{ id: 'loja' } as Profile} feed={feed(request('a', 'Trena'))} />)

  act(() => button('Cancelar').click())
  act(() => button('Cancelar').click())
  expect(api.cancelRequest).toHaveBeenCalledTimes(1)
  expect(button('Cancelar').disabled).toBe(true)

  await act(async () => answers[0].ok())
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(button('Cancelar').disabled).toBe(false)
})

test('dois pedidos atendidos ao mesmo tempo: cada um só destrava quando a resposta dele chega', async () => {
  const answers = pending(api.updateStatus)
  show(<Estoque feed={feed(request('a', 'Trena'), request('b', 'Luva'))} soundOn={false} onSoundChange={() => {}} />)

  act(() => button('Separar', row('Trena')).click())
  act(() => button('Separar', row('Luva')).click())
  expect(vi.mocked(api.updateStatus).mock.calls.map(([r]) => r.id)).toEqual(['a', 'b'])
  expect([locked('Trena'), locked('Luva')]).toEqual([true, true])

  await act(async () => answers[0].ok())
  expect([locked('Trena'), locked('Luva')]).toEqual([false, true])
  await act(async () => answers[1].fail(new Error('Outro aparelho já mudou este pedido.')))
  expect([locked('Trena'), locked('Luva')]).toEqual([false, false])
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Outro aparelho')
})

test('terminar um pedido não fecha a janela "Acabou" aberta para outro', async () => {
  const answers = pending(api.updateStatus)
  show(<Estoque feed={feed(request('a', 'Trena'), request('b', 'Luva'))} soundOn={false} onSoundChange={() => {}} />)

  act(() => button('Separar', row('Trena')).click())
  act(() => button('Acabou', row('Luva')).click())
  await act(async () => answers[0].ok())
  expect(document.querySelector('dialog')?.textContent).toContain('Acabou: Luva?')

  act(() => button('Avisar que acabou').click())
  await act(async () => answers[1].ok())
  expect(document.querySelector('dialog')).toBeNull()
})
