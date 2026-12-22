import { Camera, X } from 'lucide-react'
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { compressPhoto } from '@/lib/photo'
import { outOfStockKey, ownOutOfStock, recentItems, requestsOnScreen, STATUS_LABEL } from '@/lib/requests'
import { playAlert, unlockSound } from '@/lib/sound'
import type { Profile, ReplenishmentRequest, Status } from '@/lib/types'
import { useRequests } from '@/lib/useRequests'

export function Solicitar({ profile }: { profile: Profile }) {
  const { requests, live, error, reload } = useRequests()

  useEffect(() => {
    addEventListener('click', unlockSound)
    return () => removeEventListener('click', unlockSound)
  }, [])

  return (
    <main className="mx-auto grid w-full max-w-5xl flex-1 content-start gap-6 p-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:gap-10 md:py-8">
      {requests && <OutOfStockAlert requests={ownOutOfStock(requests, profile.id)} profileId={profile.id} />}
      <RequestForm suggestions={recentItems(requests ?? [])} onSent={reload} />
      <section aria-labelledby="pedidos">
        <div className="mb-3 flex items-baseline justify-between gap-4">
          <h2 id="pedidos" className="text-2xl font-bold">Pedidos recentes</h2>
          <span className={live ? 'font-semibold text-done' : 'font-semibold text-destructive'}>
            {live ? 'Ao vivo' : 'Reconectando…'}
          </span>
        </div>
        {error && <p role="alert" className="mb-3 font-semibold text-destructive">{error}</p>}
        <RequestList requests={requests} profileId={profile.id} onChange={reload} />
      </section>
    </main>
  )
}

function OutOfStockAlert({ requests, profileId }: { requests: ReplenishmentRequest[]; profileId: string }) {
  const storageKey = `avisos-vistos:${profileId}`
  const [seen, setSeen] = useState<string[]>(() => JSON.parse(localStorage.getItem(storageKey) ?? '[]'))
  const known = useRef<Set<string>>(null)
  const pending = requests.filter((r) => !seen.includes(outOfStockKey(r)))
  const keys = requests.map(outOfStockKey).join()

  useEffect(() => {
    const current = keys ? keys.split(',') : []
    // Na abertura da tela o aviso aparece, mas só toca para falta que chega depois.
    if (known.current && current.some((key) => !known.current!.has(key))) void playAlert()
    known.current = new Set(current)
  }, [keys])

  function dismiss() {
    const all = requests.map(outOfStockKey)
    localStorage.setItem(storageKey, JSON.stringify(all))
    setSeen(all)
  }

  return (
    <div role="alert" className="empty:hidden md:col-span-2">
      {pending.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-4 bg-destructive p-4 text-white">
          <div>
            <h2 className="text-xl font-bold">Acabou no estoque</h2>
            <ul>
              {pending.map((r) => (
                <li key={r.id}>
                  {r.item_description}
                  {r.stock_notes && `: ${r.stock_notes}`}
                </li>
              ))}
            </ul>
          </div>
          <Button variant="outline" onClick={dismiss} className="text-foreground focus-visible:ring-white">Entendi</Button>
        </div>
      )}
    </div>
  )
}

function RequestForm({ suggestions, onSent }: { suggestions: string[]; onSent: () => void }) {
  const [quantity, setQuantity] = useState('')
  const [label, setLabel] = useState(false)
  const [urgent, setUrgent] = useState(false)
  const [currentQuantity, setCurrentQuantity] = useState('')
  const [photo, setPhoto] = useState<{ blob: Blob; url: string } | null>(null)
  const [busy, setBusy] = useState<'photo' | 'send' | null>(null)
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)
  const lastAttempt = useRef<{ content: string; id: string }>(null)

  function changePhoto(blob: Blob | null) {
    if (photo) URL.revokeObjectURL(photo.url)
    setPhoto(blob && { blob, url: URL.createObjectURL(blob) })
  }

  async function pickPhoto(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    setBusy('photo')
    setMessage(null)
    try {
      changePhoto(await compressPhoto(file))
    } catch (e) {
      setMessage({ error: true, text: (e as Error).message })
    }
    // Permite escolher o mesmo arquivo de novo.
    input.value = ''
    setBusy(null)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const data = new FormData(form)
    const text = (name: string) => String(data.get(name) ?? '').trim()
    const item = text('item')
    if (!item) return setMessage({ error: true, text: 'Escreva o que está faltando.' })

    const request = {
      item_description: item,
      item_code: text('code') || null,
      location_note: text('location') || null,
      notes: text('notes') || null,
      current_qty: currentQuantity === '' ? null : Number(currentQuantity),
      requested_qty: Number(quantity),
      needs_label_and_price: label,
      priority: urgent ? ('urgente' as const) : ('normal' as const),
    }
    // Reenviar o mesmo conteúdo depois de uma falha repete o id, para não duplicar o pedido.
    const content = JSON.stringify([request, photo?.url])
    if (lastAttempt.current?.content !== content) {
      // randomUUID não existe em http://, usado só para testar a demonstração pelo celular.
      lastAttempt.current = { content, id: crypto.randomUUID?.() ?? String(Date.now()) }
    }

    setBusy('send')
    setMessage(null)
    try {
      await api.createRequest({ id: lastAttempt.current.id, ...request }, photo?.blob ?? null)
      lastAttempt.current = null
      form.reset()
      setQuantity('')
      setCurrentQuantity('')
      setLabel(false)
      setUrgent(false)
      changePhoto(null)
      setMessage({ error: false, text: `Pedido enviado: ${item}` })
      onSent()
    } catch (e) {
      setMessage({ error: true, text: (e as Error).message })
    }
    setBusy(null)
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy === 'send'} className="grid min-w-0 content-start gap-5">
        <div className="grid gap-2">
          <Label htmlFor="item" className="text-2xl font-bold">O que está faltando?</Label>
          <Input id="item" name="item" list="itens" required maxLength={200} autoComplete="off" placeholder="Ex.: luva nitrílica M" className="h-14 text-xl" />
          <datalist id="itens">
            {suggestions.map((item) => <option key={item} value={item} />)}
          </datalist>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <Input name="code" maxLength={60} autoComplete="off" aria-label="Código (opcional)" placeholder="Código (opcional)" />
          <Button asChild variant="outline" className="cursor-pointer has-focus-visible:ring-3 has-disabled:pointer-events-none has-disabled:opacity-50">
            <label>
              <Camera aria-hidden />
              {busy === 'photo' ? 'Preparando…' : photo ? 'Trocar foto' : 'Foto (opcional)'}
              <input type="file" accept="image/*" onChange={pickPhoto} disabled={busy !== null} className="sr-only" />
            </label>
          </Button>
        </div>
        {photo && (
          <div className="flex items-center gap-3">
            <img src={photo.url} alt="Foto do pedido" className="size-24 object-cover" />
            <Button type="button" variant="ghost" onClick={() => changePhoto(null)}><X aria-hidden />Remover foto</Button>
          </div>
        )}

        <div className="grid gap-2">
          <Label htmlFor="quantity">Quantos repor?</Label>
          <div className="grid grid-cols-[1.4fr_1fr_1fr_1fr] gap-2">
            <Input
              id="quantity" type="number" inputMode="numeric" min={1} max={99999} step={1} required placeholder="0"
              value={quantity} onChange={(e) => setQuantity(e.target.value)} onFocus={(e) => e.target.select()}
              className="h-16 border-2 text-center text-4xl font-bold tabular-nums"
            />
            {[1, 5, 10].map((n) => (
              <Button key={n} type="button" variant="outline" className="h-16 px-0 text-xl"
                onClick={() => setQuantity(String(Math.min(99999, (Number(quantity) || 0) + n)))}>
                +{n}
              </Button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" role="switch" aria-checked={label} onClick={() => setLabel(!label)}
            className="h-14 whitespace-normal leading-tight aria-checked:border-foreground aria-checked:bg-tag">
            {label && '✓ '}Com etiqueta e preço
          </Button>
          <Button type="button" variant="outline" role="switch" aria-checked={urgent} onClick={() => setUrgent(!urgent)}
            className="h-14 aria-checked:border-destructive aria-checked:bg-destructive aria-checked:text-white">
            {urgent && '✓ '}Urgente
          </Button>
        </div>

        <details>
          <summary className="min-h-11 cursor-pointer content-center font-semibold text-primary">Adicionar sobra, local ou observação</summary>
          <div className="grid gap-4 pt-2">
            <div className="grid gap-2">
              <Label htmlFor="current">Quantos ainda tem na loja?</Label>
              <div className="grid grid-cols-[1.4fr_1fr_1fr_1fr] gap-2">
                <Input id="current" type="number" inputMode="numeric" min={0} max={99999} step={1}
                  value={currentQuantity} onChange={(e) => setCurrentQuantity(e.target.value)} />
                {['0', '1', '2'].map((n) => (
                  <Button key={n} type="button" variant="outline" onClick={() => setCurrentQuantity(n)}>{n}</Button>
                ))}
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="location">Local</Label>
              <Input id="location" name="location" maxLength={120} autoComplete="off" />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="notes">Observação</Label>
              <Input id="notes" name="notes" maxLength={300} autoComplete="off" />
            </div>
          </div>
        </details>

        <div className="sticky bottom-0 -mx-4 grid gap-2 bg-background px-4 py-3 md:static md:mx-0 md:p-0">
          <p role="status" className={message?.error ? 'font-semibold text-destructive empty:hidden' : 'font-semibold text-done empty:hidden'}>
            {message?.text}
          </p>
          <Button size="lg" disabled={busy !== null}>{busy === 'send' ? 'Enviando…' : 'Pedir reposição'}</Button>
        </div>
      </fieldset>
    </form>
  )
}

const STATUS_STYLE: Record<Status, string> = {
  pendente: 'border-l-input',
  em_separacao: 'border-l-primary',
  entregue: 'border-l-done',
  sem_estoque: 'border-l-destructive',
  cancelada: 'border-l-border',
}

function RequestList({ requests, profileId, onChange }: { requests?: ReplenishmentRequest[]; profileId: string; onChange: () => void }) {
  const [error, setError] = useState('')
  if (!requests) return <p>Carregando pedidos…</p>
  const visible = requestsOnScreen(requests)
  if (visible.length === 0) return <p>Nenhum pedido ainda. O primeiro que você enviar aparece aqui.</p>

  async function cancel(request: ReplenishmentRequest) {
    if (!confirm(`Cancelar o pedido de ${request.item_description}?`)) return
    setError('')
    try {
      await api.cancelRequest(request.id)
    } catch (e) {
      setError((e as Error).message)
    }
    onChange()
  }

  return (
    <>
      {error && <p role="alert" className="mb-3 font-semibold text-destructive">{error}</p>}
      <ul className="grid gap-2">
        {visible.map((r) => (
          <li key={r.id} className={`flex gap-3 border-l-8 bg-card p-3 ${STATUS_STYLE[r.status]}`}>
            {r.photo_url && <Photo path={r.photo_url} />}
            <div className="min-w-0 flex-1">
              <p className="text-lg leading-tight font-semibold break-words">
                {r.requested_qty} × {r.item_description}
              </p>
              <p className="text-muted-foreground">
                {r.requester?.name}, {formatWhen(r.created_at)}{r.item_code && `, código ${r.item_code}`}
              </p>
              <p className="mt-1 flex flex-wrap items-center gap-2">
                <strong className={r.status === 'sem_estoque' ? 'text-destructive' : ''}>{STATUS_LABEL[r.status]}</strong>
                {r.priority === 'urgente' && <span className="rounded-sm bg-destructive px-2 font-semibold text-white">Urgente</span>}
                {r.needs_label_and_price && <span className="rounded-sm bg-tag px-2">Etiqueta e preço</span>}
              </p>
              {r.stock_notes && <p>{r.stock_notes}</p>}
            </div>
            {r.status === 'pendente' && r.requested_by === profileId && (
              <Button variant="ghost" size="sm" className="self-start text-destructive" onClick={() => cancel(r)}
                aria-label={`Cancelar pedido de ${r.item_description}`}>
                Cancelar
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}

function Photo({ path }: { path: string }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    let current = true
    // Sem a foto o pedido continua legível, então a falha só deixa o espaço vazio.
    api.photoSrc(path).then((url) => current && setSrc(url), () => {})
    return () => {
      current = false
    }
  }, [path])
  return src ? <img src={src} alt="" className="size-16 shrink-0 object-cover" /> : <span className="size-16 shrink-0 bg-muted" />
}

function formatWhen(iso: string) {
  const date = new Date(iso)
  const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const today = date.toDateString() === new Date().toDateString()
  return today ? time : `${date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${time}`
}
