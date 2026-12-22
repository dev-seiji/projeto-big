import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { notify } from './notify'
import { playAlert } from './sound'
import type { ReplenishmentRequest } from './types'

export type RequestFeed = ReturnType<typeof useRequests>

export function useRequests() {
  const [requests, setRequests] = useState<ReplenishmentRequest[]>()
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')
  const lastLoad = useRef(0)

  async function reload() {
    const load = ++lastLoad.current
    try {
      const list = await api.listRequests()
      // Uma resposta atrasada não pode sobrescrever a mais nova.
      if (load !== lastLoad.current) return
      setRequests(list)
      setError('')
    } catch (e) {
      if (load === lastLoad.current) setError((e as Error).message)
    }
  }

  useEffect(() => {
    void reload()
    const unsubscribe = api.subscribe(() => void reload(), setLive)
    // O celular corta a conexão com a tela apagada.
    const onVisible = () => document.visibilityState === 'visible' && void reload()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  return { requests, live, error, reload }
}

/** Toca e avisa quando chega pedido que não estava na tela; na abertura fica quieto. */
export function useNewRequestAlert(requests: ReplenishmentRequest[] | undefined, soundOn: boolean) {
  const known = useRef<Set<string>>(null)
  useEffect(() => {
    if (!requests) return
    const fresh = known.current ? requests.filter((r) => r.status === 'pendente' && !known.current!.has(r.id)) : []
    known.current = new Set(requests.map((r) => r.id))
    if (fresh.length === 0) return
    if (soundOn) void playAlert()
    const [first] = fresh
    notify(
      fresh.some((r) => r.priority === 'urgente') ? 'Pedido urgente' : 'Novo pedido',
      fresh.length === 1 ? `${first.requested_qty} × ${first.item_description}` : `${fresh.length} pedidos novos`,
    )
  }, [requests, soundOn])
}
