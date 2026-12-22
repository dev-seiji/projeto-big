import type { Api, Profile, ReplenishmentRequest } from './types'
import { toUsername } from './username'

/** Dados fictícios no navegador. Abas do mesmo navegador funcionam como aparelhos diferentes. */
const DB = 'demo-db'
const SESSION = 'demo-session'

interface DemoDb {
  users: Profile[]
  requests: ReplenishmentRequest[]
  photos: Record<string, string>
}

const id = () => Math.random().toString(36).slice(2) + Date.now().toString(36)
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

function seed(): DemoDb {
  const user = (name: string, role: Profile['role'], active = true): Profile => ({
    id: toUsername(name),
    name,
    username: toUsername(name),
    role,
    active,
    created_at: minutesAgo(10_000),
  })
  const users = [
    user('Balcão 1', 'vendedor'),
    user('Balcão 2', 'vendedor'),
    user('Depósito 1', 'estoquista'),
    user('Gerência', 'admin'),
    user('Celular antigo', 'vendedor', false),
  ]
  const request = (by: number, minutes: number, fields: Partial<ReplenishmentRequest>): ReplenishmentRequest => ({
    id: id(),
    item_description: '',
    item_code: null,
    photo_url: null,
    location_note: null,
    current_qty: null,
    requested_qty: 1,
    needs_label_and_price: false,
    priority: 'normal',
    notes: null,
    stock_notes: null,
    status: 'pendente',
    requested_by: users[by].id,
    assigned_to: null,
    created_at: minutesAgo(minutes),
    updated_at: minutesAgo(minutes),
    completed_at: null,
    requester: { name: users[by].name },
    ...fields,
  })
  return {
    users,
    photos: {},
    requests: [
      request(0, 4, { item_description: 'Luva nitrílica M', item_code: 'EX-204', requested_qty: 5, current_qty: 1, needs_label_and_price: true, priority: 'urgente' }),
      request(1, 12, { item_description: 'Fita isolante 20 m', requested_qty: 10, status: 'em_separacao' }),
      request(0, 35, { item_description: 'Parafuso sextavado 6 mm', item_code: 'EX-118', requested_qty: 100, status: 'sem_estoque', stock_notes: 'Chega na próxima semana' }),
      request(1, 90, { item_description: 'Trena 5 m', requested_qty: 3, status: 'entregue', completed_at: minutesAgo(70) }),
    ],
  }
}

export function createDemoApi(): Api {
  const listeners = new Set<() => void>()

  function read(): DemoDb {
    const saved = localStorage.getItem(DB)
    if (saved) return JSON.parse(saved)
    const db = seed()
    localStorage.setItem(DB, JSON.stringify(db))
    return db
  }

  function write(change: (db: DemoDb) => void) {
    const db = read()
    change(db)
    localStorage.setItem(DB, JSON.stringify(db))
    listeners.forEach((listener) => listener())
  }

  const me = () => read().users.find((u) => u.id === sessionStorage.getItem(SESSION) && u.active) ?? null

  return {
    currentProfile: async () => me(),

    async signIn(username) {
      const user = read().users.find((u) => u.username === toUsername(username))
      if (!user) throw new Error('Usuário ou senha incorretos.')
      if (!user.active) throw new Error('Este aparelho está desativado. Fale com o administrador.')
      sessionStorage.setItem(SESSION, user.id)
      return user
    },

    async signOut() {
      sessionStorage.removeItem(SESSION)
    },

    onSessionChange(onChange) {
      const onStorage = (event: StorageEvent) => event.key === DB && onChange(me()?.id ?? null)
      addEventListener('storage', onStorage)
      return () => removeEventListener('storage', onStorage)
    },

    listRequests: async () => read().requests.sort((a, b) => b.created_at.localeCompare(a.created_at)),

    async createRequest(request, photo) {
      const user = me()!
      const photo_url = photo && id()
      const src = photo && (await toDataUrl(photo))
      write((db) => {
        if (photo_url && src) db.photos[photo_url] = src
        const now = new Date().toISOString()
        db.requests.push({
          ...request,
          photo_url,
          stock_notes: null,
          status: 'pendente',
          requested_by: user.id,
          assigned_to: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
          requester: { name: user.name },
        })
      })
    },

    async cancelRequest(requestId) {
      write((db) => {
        const request = db.requests.find((r) => r.id === requestId)
        if (request?.status !== 'pendente') throw new Error('Não deu para cancelar: o estoque já pegou este pedido.')
        request.status = 'cancelada'
        request.updated_at = request.completed_at = new Date().toISOString()
      })
    },

    photoSrc: async (path) => read().photos[path],

    subscribe(onChange, onLive) {
      const onStorage = (event: StorageEvent) => event.key === DB && onChange()
      listeners.add(onChange)
      addEventListener('storage', onStorage)
      onLive(true)
      return () => {
        listeners.delete(onChange)
        removeEventListener('storage', onStorage)
      }
    },

    listUsers: async () => read().users.sort((a, b) => a.name.localeCompare(b.name)),

    async createUser({ name, username, role }) {
      write((db) => {
        if (db.users.some((u) => u.username === toUsername(username))) throw new Error('Já existe um aparelho com esse usuário.')
        db.users.push({ id: id(), name, username: toUsername(username), role, active: true, created_at: new Date().toISOString() })
      })
    },

    async setUserActive(userId, active) {
      write((db) => {
        db.users.find((u) => u.id === userId)!.active = active
      })
    },
  }
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}
