// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '@/lib/api'
import type { Profile, ReplenishmentRequest } from '@/lib/types'
import { useRequests } from '@/lib/useRequests'
import { Photo } from '@/components/request'
import { compressPhoto } from '@/lib/photo'
import { disconnectPush, usePush, type PushState } from '@/lib/push'
import { playAlert, unlockSound, useSoundBlocked, wakeSound } from '@/lib/sound'
import { MemoryRouter } from 'react-router'
import { App } from '../App'
import { Admin } from './Admin'
import { Estoque } from './Estoque'
import { Historico } from './Historico'
import { Solicitar } from './Solicitar'

vi.mock('@/lib/api', () => ({ isDemo: false, api: { cancelRequest: vi.fn(), updateStatus: vi.fn(), photoSrc: vi.fn(), createRequest: vi.fn(), listUsers: vi.fn(), listHistory: vi.fn(), createUser: vi.fn(), currentProfile: vi.fn(), onSessionChange: vi.fn(() => () => {}), setUserActive: vi.fn(), listRequests: vi.fn(), subscribe: vi.fn(() => () => {}) } }))
vi.mock('@/lib/photo', () => ({ compressPhoto: vi.fn() }))
vi.mock('@/lib/push', () => ({ disconnectPush: vi.fn(), usePush: vi.fn() }))
vi.mock('@/lib/sound', () => ({ playAlert: vi.fn(), wakeSound: vi.fn(), unlockSound: vi.fn(), useSoundBlocked: vi.fn() }))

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
  vi.mocked(usePush).mockReturnValue({ state: 'desligada', busy: false, toggle: vi.fn(async () => 'desligada' as const) })
  vi.mocked(disconnectPush).mockResolvedValue()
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
  show(<Solicitar profile={{ id: 'loja' } as Profile} feed={feed(request('a', 'Trena'))} onLost={() => {}} />)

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
  show(<Estoque canCancel={false} feed={feed(request('a', 'Trena'), request('b', 'Luva'))} />)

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
  show(<Estoque canCancel={false} feed={feed(request('a', 'Trena'), request('b', 'Luva'))} />)

  act(() => button('Separar', row('Trena')).click())
  act(() => button('Acabou', row('Luva')).click())
  await act(async () => answers[0].ok())
  expect(document.querySelector('dialog')?.textContent).toContain('Acabou: Luva?')

  act(() => button('Avisar que acabou').click())
  await act(async () => answers[1].ok())
  expect(document.querySelector('dialog')).toBeNull()
})

test('a lista usa cada resposta que chega, mas nunca volta para uma mais velha', async () => {
  const answers: { ok: (list: ReplenishmentRequest[]) => void; fail: (e: Error) => void }[] = []
  vi.mocked(api.subscribe).mockReturnValue(() => {})
  vi.mocked(api.listRequests).mockImplementation(() => new Promise((ok, fail) => void answers.push({ ok, fail })))
  let current!: ReturnType<typeof useRequests>
  function Probe() {
    current = useRequests()
    return null
  }
  const shown = () => current.requests?.map((r) => r.id)
  show(<Probe />)
  act(() => void current.reload())
  act(() => void current.reload())
  act(() => void current.reload())

  // Outra busca já começou, e mesmo assim esta resposta precisa aparecer.
  await act(async () => answers[1].ok([request('b', 'Luva')]))
  expect(shown()).toEqual(['b'])
  await act(async () => answers[0].ok([request('a', 'Trena')]))
  expect(shown()).toEqual(['b'])
  // A busca mais nova falhou: o aviso fica, mesmo que uma anterior ainda chegue.
  await act(async () => answers[3].fail(new Error('Sem conexão')))
  await act(async () => answers[2].ok([request('c', 'Fita')]))
  expect([shown(), current.error]).toEqual([['c'], 'Sem conexão'])
})

test('lista que falhou é buscada de novo sozinha, e a que deu certo é conferida de vez em quando', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(api.listRequests).mockRejectedValue(new Error('Sem conexão'))
    const List = () => {
      const { requests, error } = useRequests()
      return <p>{error || requests?.map((r) => r.item_description).join()}</p>
    }
    await act(async () => root.render(<List />))
    // A segunda falha igual não muda a tela, e mesmo assim tem de haver a terceira tentativa.
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(document.body.textContent).toBe('Sem conexão')
    vi.mocked(api.listRequests).mockResolvedValue([request('a', 'Trena')])
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(document.body.textContent).toBe('Trena')

    const calls = vi.mocked(api.listRequests).mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(299_000))
    expect(api.listRequests).toHaveBeenCalledTimes(calls)
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 1)

    // Rede lenta: a próxima busca espera a atual terminar, e nada recomeça depois que a tela fecha.
    let answer!: (list: ReplenishmentRequest[]) => void
    vi.mocked(api.listRequests).mockImplementation(() => new Promise((ok) => void (answer = ok)))
    await act(() => vi.advanceTimersByTimeAsync(900_000))
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 2)
    act(() => root.render(null))
    answer([])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 2)
  } finally {
    vi.useRealTimers()
  }
})

test('muitas mudanças juntas: busca na hora e mais uma no fim, e nenhuma depois que a tela fecha', async () => {
  vi.useFakeTimers()
  try {
    let change = () => {}
    vi.mocked(api.subscribe).mockImplementation((onChange) => ((change = onChange), () => {}))
    vi.mocked(api.listRequests).mockResolvedValue([])
    const List = () => (useRequests(), null)
    await act(async () => root.render(<List />))
    const calls = vi.mocked(api.listRequests).mock.calls.length
    await act(async () => change())
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 1)
    for (let i = 0; i < 200; i++) change()
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 2)
    await act(async () => (change(), change()))
    act(() => root.render(null))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(api.listRequests).toHaveBeenCalledTimes(calls + 3)
  } finally {
    vi.useRealTimers()
  }
})

test('falha ao avisar "Acabou" mantém a janela e a observação', async () => {
  const answers = pending(api.updateStatus)
  show(<Estoque canCancel={false} feed={feed(request('a', 'Trena'))} />)
  act(() => button('Acabou', row('Trena')).click())
  document.querySelector<HTMLInputElement>('#note')!.value = 'Chega sexta'
  act(() => button('Avisar que acabou').click())
  await act(async () => answers[0].fail(new Error('Sem conexão')))
  expect(document.querySelector('dialog [role=alert]')?.textContent).toBe('Sem conexão')
  expect(document.querySelector<HTMLInputElement>('#note')?.value).toBe('Chega sexta')
})

test('foto que falhou pode ser carregada de novo', async () => {
  vi.mocked(api.photoSrc).mockRejectedValueOnce(new Error('Sem conexão')).mockResolvedValueOnce('blob:foto')
  await act(async () => root.render(<Photo path="a.jpg" item="Trena" />))
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Carregar de novo a foto de Trena"]')!.click())
  expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:foto')

  // Endereço vencido: a nova tentativa espera o endereço novo, sem mostrar o antigo.
  vi.mocked(api.photoSrc).mockReturnValueOnce(new Promise(() => {}))
  await act(async () => void document.querySelector('img')!.dispatchEvent(new Event('error')))
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Carregar de novo a foto de Trena"]')!.click())
  expect(document.querySelector('img')).toBeNull()
})

test('carregar a foto de novo pelo teclado não perde o foco', async () => {
  let answer!: (url: string) => void
  vi.mocked(api.photoSrc).mockRejectedValueOnce(new Error('Sem conexão')).mockReturnValueOnce(new Promise((ok) => (answer = ok)))
  await act(async () => root.render(<Photo path="a.jpg" item="Trena" />))
  const retry = document.querySelector<HTMLButtonElement>('[aria-label="Carregar de novo a foto de Trena"]')!
  retry.focus()
  await act(async () => retry.click())
  expect(document.activeElement).toBe(retry)
  await act(async () => answer('blob:foto'))
  expect(document.activeElement?.querySelector('img')?.alt).toBe('Ver foto de Trena')
})

test('pedido que falha depois de sair da tela avisa mesmo assim', async () => {
  const answers = pending(api.createRequest)
  const onLost = vi.fn()
  show(<Solicitar profile={{ id: 'loja' } as Profile} feed={feed()} onLost={onLost} />)
  document.querySelector<HTMLInputElement>('#item')!.value = 'Trena'
  act(() => button('+1').click())
  act(() => button('Pedir reposição').click())
  show(<p>Histórico</p>)
  await act(async () => answers[0].fail(new Error('Sem conexão.')))
  expect(onLost).toHaveBeenCalledWith('O pedido de Trena não foi enviado. Sem conexão.')
})

test('aparelhos: a lista se atualiza mesmo com erro, e a falha dela não esconde o resultado', async () => {
  const device = { id: 'b', name: 'Balcão 2', username: 'balcao-2', role: 'vendedor', active: true } as Profile
  vi.mocked(api.listUsers).mockRejectedValueOnce(new Error('Lista falhou'))
  await act(async () => root.render(<Admin profile={{ id: 'adm' } as Profile} />))
  expect(document.body.textContent).toContain('Lista falhou')
  vi.mocked(api.listUsers).mockResolvedValueOnce([device])
  await act(async () => button('Tentar de novo').click())
  expect(document.body.textContent).not.toContain('Lista falhou')

  // Gravou, mas a lista não recarregou: continua dizendo que deu certo.
  vi.mocked(api.listUsers).mockRejectedValueOnce(new Error('Lista falhou'))
  await act(async () => button('Desativar').click())
  expect(document.querySelector('[role=status]')?.textContent).toBe('Balcão 2 foi desativado.')

  // A resposta se perdeu depois de gravar: a lista mostra como ficou.
  vi.mocked(api.setUserActive).mockRejectedValueOnce(new Error('Sem conexão'))
  vi.mocked(api.listUsers).mockResolvedValueOnce([{ ...device, active: false }])
  await act(async () => button('Desativar').click())
  expect(document.querySelector('[role=status]')?.textContent).toBe('Sem conexão')
  expect(button('Reativar')).toBeDefined()
})

test('só o administrador vê Cancelar, só em Acabou ou Em separação, e precisa confirmar', async () => {
  const queue = [request('a', 'Trena'), { ...request('b', 'Luva'), status: 'em_separacao' }, { ...request('c', 'Fita'), status: 'sem_estoque' }] as ReplenishmentRequest[]
  const estoque = (canCancel: boolean) => <Estoque canCancel={canCancel} feed={feed(...queue)} />
  show(estoque(false))
  expect(button('Cancelar')).toBeUndefined()

  show(estoque(true))
  expect(['Trena', 'Luva', 'Fita'].map((item) => Boolean(button('Cancelar', row(item))))).toEqual([false, true, true])
  act(() => button('Cancelar', row('Fita')).click())
  expect(api.cancelRequest).not.toHaveBeenCalled()
  document.querySelector<HTMLInputElement>('#note')!.value = ' Saiu de linha '
  await act(async () => button('Cancelar pedido').click())
  expect(api.cancelRequest).toHaveBeenCalledExactlyOnceWith(queue[2], 'Saiu de linha')
  expect(api.updateStatus).not.toHaveBeenCalled()
  expect(document.querySelector('dialog')).toBeNull()
})

test('loja e histórico mostram quem cancelou e o motivo; o que a própria loja cancelou some da lista', async () => {
  const canceled = { ...request('a', 'Trena'), status: 'cancelada', canceled_by: 'adm', canceler: { name: 'Gerência' }, cancel_reason: 'Saiu de linha', completed_at: '2026-01-05T13:00:00Z' } as ReplenishmentRequest
  const own = { ...canceled, id: 'b', item_description: 'Luva', canceled_by: 'loja' } as ReplenishmentRequest
  show(<Solicitar profile={{ id: 'loja' } as Profile} feed={feed(canceled, own)} onLost={() => {}} />)
  expect(row('Trena').textContent).toMatch(/Cancelado.*por Gerência.*Saiu de linha/)
  expect(row('Luva')).toBeUndefined()

  vi.mocked(api.listHistory).mockResolvedValue({ rows: [canceled], hasMore: false })
  await act(async () => root.render(<Historico />))
  expect(row('Trena').textContent).toMatch(/Cancelado por: Gerência, 05\/01.*Motivo do cancelamento: Saiu de linha/)
})

test('o toque em Entrar já libera o som do aviso', async () => {
  vi.mocked(api.currentProfile).mockResolvedValue(null)
  await act(async () => root.render(<MemoryRouter><App /></MemoryRouter>))
  act(() => button('Entrar').click())
  expect(unlockSound).toHaveBeenCalled()
})

test('enquanto a foto nova é preparada, não dá para remover a antiga e vê-la voltar', async () => {
  vi.mocked(compressPhoto).mockResolvedValueOnce(new Blob(['a'])).mockReturnValueOnce(new Promise(() => {}))
  show(<Solicitar profile={{ id: 'loja' } as Profile} feed={feed()} onLost={() => {}} />)
  const input = document.querySelector<HTMLInputElement>('input[type=file]')!
  Object.defineProperty(input, 'files', { value: [new File(['a'], 'a.jpg')] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
  expect(button('Remover foto').disabled).toBe(false)
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
  expect(button('Remover foto').disabled).toBe(true)
})

/** Abre o app na conta dada. A função devolvida troca a lista, como o tempo real faz, e diz quantas vezes tocou. */
async function openApp(role: Profile['role'], ...first: ReplenishmentRequest[]) {
  let changed = () => {}
  vi.mocked(api.onSessionChange).mockReturnValue(() => {})
  vi.mocked(api.subscribe).mockImplementation((onChange) => ((changed = onChange), () => {}))
  vi.mocked(api.currentProfile).mockResolvedValue({ id: role === 'vendedor' ? 'loja' : 'outro', name: 'QA', role } as Profile)
  vi.mocked(api.listRequests).mockResolvedValue(first)
  await act(async () => root.render(<MemoryRouter><App /></MemoryRouter>))
  return async (...list: ReplenishmentRequest[]) => {
    vi.mocked(playAlert).mockClear()
    vi.mocked(api.listRequests).mockResolvedValue(list)
    // Cada troca é separada da anterior: as coladas viram uma busca só.
    await act(async () => (changed(), await new Promise((done) => setTimeout(done, 310))))
    return vi.mocked(playAlert).mock.calls.length
  }
}

test.each([
  ['admin', { enviar: 1, separar: 0, acabou: 0, cancelar: 0, entregue: 0 }],
  ['estoquista', { enviar: 1, separar: 0, acabou: 0, cancelar: 0, entregue: 0 }],
  ['vendedor', { enviar: 0, separar: 0, acabou: 1, cancelar: 0, entregue: 0 }],
] as const)('som na conta %s: cada ação toca só quando deve', async (role, expected) => {
  const update = await openApp(role)
  const at = (id: string, status: ReplenishmentRequest['status'], minute: number) =>
    ({ ...request(id, id), status, updated_at: `2026-01-05T12:0${minute}:00Z` })
  const old = at('antigo', 'pendente', 0)
  await update(old)

  expect({
    enviar: await update(at('a', 'pendente', 1), old),
    separar: await update(at('a', 'em_separacao', 2), old),
    acabou: await update(at('a', 'sem_estoque', 3), old),
    cancelar: await update(at('a', 'cancelada', 4), old),
    entregue: await update(at('a', 'cancelada', 4), at('antigo', 'entregue', 5)),
  }).toEqual(expected)
  // Cancelar um pendente, com outros ainda na fila, e a lista repetida também ficam em silêncio.
  await update(at('b', 'pendente', 6), at('c', 'pendente', 6))
  expect(await update(at('b', 'cancelada', 7), at('c', 'pendente', 6))).toBe(0)
  expect(await update(at('b', 'cancelada', 7), at('c', 'pendente', 6))).toBe(0)
  // Quem não é da loja só vê a faixa do Acabou, mesmo em pedido próprio.
  // E a loja não vê nem ouve o Acabou de outra loja.
  expect(await update({ ...at('c', 'sem_estoque', 8), requested_by: 'outro' })).toBe(0)
  expect(Boolean(button('Entendi'))).toBe(role === 'admin')
})

test('estoque: pedido em separação cancelado pelo administrador avisa sem som, até Entendi', async () => {
  localStorage.clear()
  const separating = { ...request('a', 'Trena'), status: 'em_separacao' as const }
  const canceled = { ...separating, status: 'cancelada' as const, canceled_by: 'adm', cancel_reason: 'Saiu de linha' }
  const waiting = request('b', 'Luva')
  const reopen = async (...first: ReplenishmentRequest[]) => {
    act(() => root.unmount())
    root = createRoot(document.body.appendChild(document.createElement('div')))
    return openApp('estoquista', ...first)
  }
  const band = () => button('Entendi')?.parentElement!.textContent
  let update = await openApp('estoquista')
  await update(separating, waiting)
  expect(band()).toBeUndefined()

  // Ao vivo: avisa, mas não toca. A lista pode omitir o pedido por um instante.
  await update()
  expect(await update(canceled, { ...waiting, status: 'cancelada', canceled_by: 'loja' })).toBe(0)
  expect(band()).toContain('Trena')

  // Já cancelado na primeira lista, como quando o app estava fechado.
  update = await reopen(canceled, { ...waiting, status: 'cancelada', canceled_by: 'loja' })
  expect(band()).toContain('Trena')
  expect(band()).toContain('Saiu de linha')
  expect(band()).not.toContain('Luva')

  act(() => button('Entendi').click())
  expect(band()).toBeUndefined()
  update = await reopen(canceled)
  expect(band()).toBeUndefined()

  // Entregue ou em falta não avisa.
  await update({ ...separating, id: 'c' }, { ...separating, id: 'd' })
  await update({ ...separating, id: 'c', status: 'entregue' }, { ...separating, id: 'd', status: 'sem_estoque' })
  await update({ ...canceled, id: 'd' })
  expect(band()).toBeUndefined()
})

test('pedido ou falta antiga que some da lista por um instante e volta não toca de novo', async () => {
  const old = request('antigo', 'antigo')
  const updateAdmin = await openApp('admin')
  await updateAdmin(old)
  await updateAdmin()
  expect(await updateAdmin(old)).toBe(0)

  act(() => root.unmount())
  root = createRoot(document.body.appendChild(document.createElement('div')))
  const missing = { ...old, status: 'sem_estoque' as const }
  const updateShop = await openApp('vendedor')
  expect(await updateShop(missing)).toBe(1)
  await updateShop()
  expect(await updateShop(missing)).toBe(0)
  // Chegou mercadoria e acabou de novo: é outra falta.
  expect(await updateShop({ ...missing, updated_at: '2026-01-05T13:00:00Z' })).toBe(1)
})

test('o som volta ao mostrar a página, não ao esconder; e o teclado também o libera', async () => {
  await openApp('vendedor')
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  expect(wakeSound).not.toHaveBeenCalled()
  visible.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  expect(wakeSound).toHaveBeenCalledTimes(1)
  visible.mockRestore()
  expect(unlockSound).not.toHaveBeenCalled()
  // Na captura: vale mesmo se um campo segurar a tecla.
  const field = document.querySelector('input')!
  field.addEventListener('keydown', (e) => e.stopPropagation())
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
  expect(unlockSound).toHaveBeenCalledTimes(1)
})

test('som bloqueado na loja mostra aviso com botão; liberado, o aviso some', async () => {
  vi.mocked(useSoundBlocked).mockReturnValue(true)
  await openApp('vendedor')
  expect(document.body.textContent).toContain('O navegador bloqueou o som dos avisos.')
  act(() => button('Ativar som').click())
  expect(unlockSound).toHaveBeenCalled()
  expect(playAlert).not.toHaveBeenCalled()

  vi.mocked(useSoundBlocked).mockReturnValue(false)
  await act(async () => root.render(<MemoryRouter key="de-novo"><App /></MemoryRouter>))
  expect(button('Ativar som')).toBeUndefined()
})

test('sem conta aberta: ao voltar a internet, tenta de novo parar os avisos da conta anterior', async () => {
  vi.mocked(api.onSessionChange).mockReturnValue(() => {})
  vi.mocked(api.currentProfile).mockResolvedValue(null)
  await act(async () => root.render(<MemoryRouter><App /></MemoryRouter>))
  expect(disconnectPush).toHaveBeenCalledTimes(1)
  await act(async () => void dispatchEvent(new Event('online')))
  expect(disconnectPush).toHaveBeenCalledTimes(2)
})

test('conta trocada em outra aba enquanto o app abria: mostra a conta nova', async () => {
  let change: (id: string | null) => void = () => {}
  vi.mocked(api.onSessionChange).mockImplementation((listener) => ((change = listener), () => {}))
  vi.mocked(api.subscribe).mockReturnValue(() => {})
  vi.mocked(api.listRequests).mockResolvedValue([])
  let answer = () => {}
  vi.mocked(api.currentProfile)
    .mockReturnValueOnce(new Promise((ok) => (answer = () => ok({ id: 'a', name: 'Conta A', role: 'estoquista' } as Profile))))
    .mockResolvedValue({ id: 'b', name: 'Conta B', role: 'estoquista' } as Profile)
  await act(async () => root.render(<MemoryRouter><App /></MemoryRouter>))
  await act(async () => change('b'))
  await act(async () => answer())
  expect(document.body.textContent).toContain('Conta B')
  expect(document.body.textContent).not.toContain('Conta A')
})

test('som e notificação aparecem ao lado de Sair em todas as telas', async () => {
  vi.mocked(api.listUsers).mockResolvedValue([])
  vi.mocked(api.listHistory).mockResolvedValue({ rows: [], hasMore: false })
  await openApp('admin')
  for (const page of ['Estoque', 'Pedir', 'Histórico', 'Aparelhos']) {
    await act(async () => [...document.querySelectorAll('nav a')].find((a) => a.textContent === page)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
    const header = document.querySelector('header')!
    expect(button('Som ligado', header)).toBeDefined()
    expect(button('Notificação desligada', header)).toBeDefined()
  }
})

test('som desligado no cabeçalho: pedido novo não toca; ligado de novo, faz o som de teste e volta a tocar', async () => {
  const update = await openApp('estoquista')
  act(() => button('Som ligado').click())
  expect(playAlert).not.toHaveBeenCalled()
  expect(await update(request('a', 'Trena'))).toBe(0)
  act(() => button('Som desligado').click())
  expect(playAlert).toHaveBeenCalledTimes(1)
  expect(await update(request('a', 'Trena'), request('b', 'Luva'))).toBe(1)
})

test('som bloqueado: o cabeçalho e a faixa dizem, também no estoque; o toque no cabeçalho não desliga', async () => {
  vi.mocked(useSoundBlocked).mockReturnValue(true)
  await openApp('estoquista')
  expect(document.body.textContent).toContain('O navegador bloqueou o som dos avisos.')
  act(() => button('Som bloqueado').click())
  expect(unlockSound).toHaveBeenCalled()
  expect(button('Som bloqueado')).toBeDefined()
  expect(button('Som desligado')).toBeUndefined()
})

test('notificação: explica o que fazer no iPhone, mostra a falha e é desligada ao sair', async () => {
  const toggle = vi.fn(async () => 'instalar' as PushState)
  vi.mocked(usePush).mockReturnValue({ state: 'instalar', busy: false, toggle })
  await openApp('vendedor')
  await act(async () => button('Notificação desligada').click())
  expect(document.body.textContent).toContain('Adicionar à Tela de Início')

  toggle.mockRejectedValueOnce(new Error('Sem conexão'))
  await act(async () => button('Notificação desligada').click())
  expect(document.body.textContent).toContain('A notificação não mudou. Sem conexão')

  // Falha ao desligar a notificação não prende a pessoa na conta.
  Object.assign(api, { signOut: vi.fn(async () => {}) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(disconnectPush).mockRejectedValueOnce(new Error('falhou'))
  await act(async () => button('Sair').click())
  expect(disconnectPush).toHaveBeenCalled()
  // Antes de encerrar a conta: depois, o servidor não aceita mais o pedido.
  expect(vi.mocked(disconnectPush).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.signOut).mock.invocationCallOrder[0])
  expect(api.signOut).toHaveBeenCalledTimes(1)
})
