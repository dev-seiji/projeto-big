import { useEffect, useRef, useState, type FormEvent } from 'react'
import { formatWhen, Photo, STATUS_STYLE, Tags } from '@/components/request'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { askNotificationPermission } from '@/lib/notify'
import { stockQueue } from '@/lib/requests'
import { playAlert, unlockSound } from '@/lib/sound'
import type { ReplenishmentRequest, Status } from '@/lib/types'
import type { RequestFeed } from '@/lib/useRequests'

const COLUMNS = [
  { status: 'pendente', title: 'Para separar', empty: 'Tudo já está em separação.' },
  { status: 'em_separacao', title: 'Em separação', empty: 'Nenhum pedido em separação.' },
]

const DIALOG = {
  sem_estoque: { title: 'Acabou', text: 'recebe o aviso na hora.', label: 'Observação (opcional)', example: 'Ex.: chega na sexta', action: 'Avisar que acabou' },
  cancelada: { title: 'Cancelar', text: 'vê que foi cancelado. Não dá para desfazer.', label: 'Motivo (opcional)', example: 'Ex.: saiu de linha', action: 'Cancelar pedido' },
}

export function Estoque({ canCancel, feed, soundOn, onSoundChange }: {
  canCancel: boolean
  feed: RequestFeed
  soundOn: boolean
  onSoundChange: (on: boolean) => void
}) {
  const { requests, live, error, reload } = feed
  const [message, setMessage] = useState('')
  const [busyIds, setBusyIds] = useState<string[]>([])
  const [asking, setAsking] = useState<{ request: ReplenishmentRequest; to: keyof typeof DIALOG } | null>(null)
  const queue = requests && stockQueue(requests)
  const missing = requests?.filter((r) => r.status === 'sem_estoque') ?? []

  function toggleSound() {
    if (!soundOn) {
      unlockSound()
      void playAlert()
      void askNotificationPermission()
    }
    onSoundChange(!soundOn)
  }

  /** Devolve a mensagem de erro, ou vazio se deu certo. */
  async function update(request: ReplenishmentRequest, status: Status, note: string | null = null) {
    let failure = ''
    setBusyIds((ids) => [...ids, request.id])
    setMessage('')
    try {
      await (status === 'cancelada' ? api.cancelRequest(request, note) : api.updateStatus(request, status, note))
      // Só a janela deste pedido: outra pode ter sido aberta enquanto a resposta não vinha.
      setAsking((open) => (open?.request.id === request.id ? null : open))
    } catch (e) {
      failure = (e as Error).message
      setMessage(failure)
    }
    await reload()
    setBusyIds((ids) => ids.filter((id) => id !== request.id))
    return failure
  }

  const actions = (request: ReplenishmentRequest) => (
    <fieldset disabled={busyIds.includes(request.id)} className="flex w-full flex-wrap gap-2 md:w-auto">
      {request.status !== 'em_separacao' && (
        <Button className="flex-1" onClick={() => update(request, 'em_separacao')}>Separar</Button>
      )}
      <Button className="flex-1 bg-done hover:bg-done/85" onClick={() => update(request, 'entregue')}>Entregue</Button>
      {request.status !== 'sem_estoque' && (
        <Button variant="outline" className="flex-1" onClick={() => setAsking({ request, to: 'sem_estoque' })}>Acabou</Button>
      )}
      {canCancel && request.status !== 'pendente' && (
        <Button variant="ghost" className="text-destructive" onClick={() => setAsking({ request, to: 'cancelada' })}
          aria-label={`Cancelar pedido de ${request.item_description}`}>
          Cancelar
        </Button>
      )}
    </fieldset>
  )

  return (
    <main className="mx-auto w-full max-w-5xl flex-1 p-4 md:py-8">
      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1 className="text-2xl font-bold">
          {queue ? `${queue.length} ${queue.length === 1 ? 'pedido' : 'pedidos'} para atender` : 'Pedidos para atender'}
        </h1>
        <span className={live ? 'font-semibold text-done' : 'font-semibold text-destructive'}>
          {live ? 'Ao vivo' : 'Reconectando…'}
        </span>
        <Button variant={soundOn ? 'outline' : 'default'} className="ml-auto" onClick={toggleSound}>
          {soundOn ? 'Desativar alertas sonoros' : 'Ativar alertas sonoros'}
        </Button>
      </div>
      {(message || error) && <p role="alert" className="mb-3 font-semibold text-destructive">{message || error}</p>}

      {!queue && !error && <p>Carregando pedidos…</p>}
      {queue?.length === 0 && <p>Nada para repor agora. Pedidos novos aparecem aqui sozinhos.</p>}
      {queue && queue.length > 0 && (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 md:gap-5">
          {COLUMNS.map(({ status, title, empty }) => {
            const rows = queue.filter((r) => r.status === status)
            return (
              <section key={status} aria-labelledby={status}>
                <h2 id={status} className="mb-3 text-xl font-bold">{title} ({rows.length})</h2>
                {rows.length === 0 && <p>{empty}</p>}
                <ul className="grid grid-cols-1 gap-2">
                  {rows.map((r) => <Row key={r.id} request={r}>{actions(r)}</Row>)}
                </ul>
              </section>
            )
          })}
        </div>
      )}

      {missing.length > 0 && (
        <details className="mt-8">
          <summary className="min-h-11 cursor-pointer content-center text-xl font-bold">Em falta ({missing.length})</summary>
          <p className="mb-3">Quando a mercadoria chegar, separe ou entregue por aqui.</p>
          <ul className="grid grid-cols-1 gap-2">
            {missing.map((r) => <Row key={r.id} request={r}>{actions(r)}</Row>)}
          </ul>
        </details>
      )}

      {asking && (
        <NoteDialog
          {...DIALOG[asking.to]}
          request={asking.request}
          busy={busyIds.includes(asking.request.id)}
          onClose={() => setAsking(null)}
          onConfirm={(note) => update(asking.request, asking.to, note)}
        />
      )}
    </main>
  )
}

/** Avisa, sem som, que o administrador cancelou um pedido em separação: a mercadoria já podia estar na mão. */
export function CanceledAlert({ requests, profileId }: { requests: ReplenishmentRequest[]; profileId: string }) {
  const storageKey = `em-separacao:${profileId}`
  // Guarda quem estava em separação, para avisar também se cancelarem com o app fechado.
  const [watched, setWatched] = useState<string[]>(() => JSON.parse(localStorage.getItem(storageKey) ?? '[]'))
  const canceled = requests.filter((r) => r.status === 'cancelada' && watched.includes(r.id))

  useEffect(() => {
    setWatched((ids) => {
      const separating = requests.filter((r) => r.status === 'em_separacao').map((r) => r.id)
      // O que sumiu da lista continua: ela pode omitir por um instante o pedido que acabou de mudar.
      const done = requests.filter((r) => r.status !== 'cancelada').map((r) => r.id)
      return [...ids.filter((id) => !done.includes(id)), ...separating]
    })
  }, [requests])
  useEffect(() => localStorage.setItem(storageKey, JSON.stringify(watched)), [storageKey, watched])

  return (
    <div role="alert" className="mx-auto w-full max-w-5xl px-4 pt-4 empty:hidden">
      {canceled.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-4 bg-destructive p-4 text-white">
          <div className="min-w-0">
            <h2 className="text-xl font-bold">Cancelado: não precisa separar</h2>
            <ul>
              {canceled.map((r) => (
                <li key={r.id} className="break-words">
                  {r.requested_qty} × {r.item_description}, de {r.requester?.name}
                  {r.cancel_reason && `: ${r.cancel_reason}`}
                </li>
              ))}
            </ul>
          </div>
          <Button variant="outline" className="text-foreground focus-visible:ring-white"
            onClick={() => setWatched(watched.filter((id) => !canceled.some((r) => r.id === id)))}>
            Entendi
          </Button>
        </div>
      )}
    </div>
  )
}

function Row({ request: r, children }: { request: ReplenishmentRequest; children: React.ReactNode }) {
  const details = [
    r.current_qty !== null && `Ainda na loja: ${r.current_qty}`,
    r.location_note && `Local: ${r.location_note}`,
    r.notes && `Observação: ${r.notes}`,
    r.stock_notes && `Estoque: ${r.stock_notes}`,
  ].filter(Boolean)

  return (
    <li
      className={`flex flex-wrap items-center gap-3 border-l-8 bg-card p-3 ${r.priority === 'urgente' && r.status === 'pendente' ? 'border-l-destructive' : STATUS_STYLE[r.status]}`}
    >
      {r.photo_url && <Photo path={r.photo_url} item={r.item_description} />}
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-xl leading-tight font-bold break-words">
          {r.requested_qty} × {r.item_description}
        </p>
        <p className="text-muted-foreground">
          {r.requester?.name}, {formatWhen(r.created_at)}{r.item_code && `, código ${r.item_code}`}
        </p>
        <p className="flex flex-wrap items-center gap-2 empty:hidden">
          {r.status === 'em_separacao' && <strong className="text-primary">Com {r.assignee?.name}</strong>}
          <Tags request={r} />
        </p>
        {details.map((line) => <p key={String(line)} className="break-words">{line}</p>)}
      </div>
      {children}
    </li>
  )
}

function NoteDialog({ title, text, label, example, action, request, busy, onClose, onConfirm }: (typeof DIALOG)[keyof typeof DIALOG] & {
  request: ReplenishmentRequest
  busy: boolean
  onClose: () => void
  onConfirm: (note: string | null) => Promise<string>
}) {
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    // Em desenvolvimento o efeito roda duas vezes, e navegador antigo dá erro ao abrir o que já está aberto.
    if (!dialog.current?.open) dialog.current?.showModal()
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setError(await onConfirm(String(new FormData(event.currentTarget).get('note')).trim() || null))
  }

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="pergunta" className="m-auto w-[min(28rem,95vw)] bg-card p-5 backdrop:bg-black/60">
      <form onSubmit={submit} className="grid gap-4">
        <h2 id="pergunta" className="text-xl font-bold break-words">{title}: {request.item_description}?</h2>
        <p>{request.requester?.name} {text}</p>
        <div className="grid gap-2">
          <Label htmlFor="note">{label}</Label>
          <Input id="note" name="note" maxLength={500} autoComplete="off" placeholder={example} />
        </div>
        {error && <p role="alert" className="font-semibold text-destructive">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} className="flex-1 bg-destructive hover:bg-destructive/85">{action}</Button>
          <Button type="button" variant="outline" onClick={() => dialog.current?.close()}>Voltar</Button>
        </div>
      </form>
    </dialog>
  )
}
