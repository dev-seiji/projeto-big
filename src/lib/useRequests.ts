import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { playAlert } from './sound'
import type { ReplenishmentRequest } from './types'

export type RequestFeed = ReturnType<typeof useRequests>

export function useRequests() {
  const [requests, setRequests] = useState<ReplenishmentRequest[]>()
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')
  const lastLoad = useRef(0)
  const lastShown = useRef(0)

  async function reload() {
    const load = ++lastLoad.current
    try {
      const list = await api.listRequests()
      // Só a mais velha que a da tela é descartada. Esperar sempre a última deixaria a lista parada em rede lenta.
      if (load < lastShown.current) return
      lastShown.current = load
      setRequests(list)
      if (load === lastLoad.current) setError('')
    } catch (e) {
      if (load === lastLoad.current) setError((e as Error).message)
    }
  }

  useEffect(() => {
    void reload()
    // A primeira mudança busca na hora; as que vêm coladas viram uma busca só. Uma por mudança derrubaria a rede do aparelho.
    let timer: ReturnType<typeof setTimeout> | undefined
    let more = false
    const onChange = () => {
      if (timer) return void (more = true)
      void reload()
      timer = setTimeout(() => {
        timer = undefined
        if (more) onChange()
      }, 300)
      more = false
    }
    const unsubscribe = api.subscribe(onChange, setLive)
    // O celular corta a conexão com a tela apagada.
    const onVisible = () => document.visibilityState === 'visible' && void reload()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      unsubscribe()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  // Busca que falhou e aparelho desativado não geram evento: sem isto, a tela ficaria parada.
  // A espera só recomeça quando a busca termina, para uma tentativa não atropelar a outra em rede lenta.
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const wait = () => {
      if (active) timer = setTimeout(() => void reload().then(wait), error ? 30_000 : 300_000)
    }
    wait()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [error])

  return { requests, live, error, reload }
}

/** Toca quando chega pedido que não estava na tela; na abertura fica quieto. */
export function useNewRequestAlert(requests: ReplenishmentRequest[] | undefined, soundOn: boolean) {
  const known = useRef<Set<string>>(null)
  useEffect(() => {
    if (!requests) return
    const fresh = known.current ? requests.filter((r) => r.status === 'pendente' && !known.current!.has(r.id)) : []
    // Soma, não troca: resposta atrasada pode omitir um pedido, e ele voltaria como novo.
    known.current = new Set([...(known.current ?? []), ...requests.map((r) => r.id)])
    if (fresh.length > 0 && soundOn) void playAlert()
  }, [requests, soundOn])
}
