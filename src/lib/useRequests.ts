import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import type { ReplenishmentRequest } from './types'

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
