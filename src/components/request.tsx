import { ImageOff } from 'lucide-react'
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
  const [failed, setFailed] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (failed) return
    let current = true
    api.photoSrc(path).then((url) => current && setSrc(url), () => current && setFailed(true))
    return () => {
      current = false
    }
  }, [path, failed])

  // Um botão só para os três estados: trocar de elemento tiraria o foco de quem usa teclado ou leitor de tela.
  return (
    <>
      <button
        type="button"
        onClick={() => (src ? dialog.current?.showModal() : setFailed(false))}
        aria-label={src ? undefined : failed ? `Carregar de novo a foto de ${item}` : `Carregando a foto de ${item}`}
        className="grid size-16 shrink-0 place-items-center self-start bg-muted focus-visible:outline-3"
      >
        {src ? (
          <img src={src} alt={`Ver foto de ${item}`} onError={() => { setSrc(''); setFailed(true) }} className="size-16 object-cover" />
        ) : (
          failed && <ImageOff aria-hidden />
        )}
      </button>
      {src && (
        <dialog ref={dialog} aria-label={`Foto de ${item}`} className="m-auto max-w-[95vw] bg-card p-3 backdrop:bg-black/70">
          <img src={src} alt={item} className="max-h-[75dvh] object-contain" />
          <Button variant="outline" className="mt-3 w-full" onClick={() => dialog.current?.close()}>Fechar</Button>
        </dialog>
      )}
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
