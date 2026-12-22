import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import type { ReplenishmentRequest, Status } from '@/lib/types'

export const STATUS_STYLE: Record<Status, string> = {
  pendente: 'border-l-input',
  em_separacao: 'border-l-primary',
  entregue: 'border-l-done',
  sem_estoque: 'border-l-destructive',
  cancelada: 'border-l-border',
}

export function Tags({ request }: { request: ReplenishmentRequest }) {
  return (
    <>
      {request.priority === 'urgente' && (
        <span className="rounded-sm bg-destructive px-2 font-semibold text-white">Urgente</span>
      )}
      {request.needs_label_and_price && <span className="rounded-sm bg-tag px-2">Etiqueta e preço</span>}
    </>
  )
}

/** Miniatura que abre a foto inteira ao tocar. */
export function Photo({ path, item }: { path: string; item: string }) {
  const [src, setSrc] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    let current = true
    // Sem a foto o pedido continua legível, então a falha só deixa o espaço vazio.
    api.photoSrc(path).then((url) => current && setSrc(url), () => {})
    return () => {
      current = false
    }
  }, [path])

  if (!src) return <span className="size-16 shrink-0 bg-muted" />
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()} className="shrink-0 self-start focus-visible:outline-3">
        <img src={src} alt={`Ver foto de ${item}`} className="size-16 object-cover" />
      </button>
      <dialog ref={dialog} aria-label={`Foto de ${item}`} className="m-auto max-w-[95vw] bg-card p-3 backdrop:bg-black/70">
        <img src={src} alt={item} className="max-h-[75dvh] object-contain" />
        <Button variant="outline" className="mt-3 w-full" onClick={() => dialog.current?.close()}>Fechar</Button>
      </dialog>
    </>
  )
}

export function formatWhen(iso: string) {
  const date = new Date(iso)
  const time = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return time
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return `${date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year })} ${time}`
}
