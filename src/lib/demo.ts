import { dayRange } from './requests'
import type { Api, HistoryFilter, Profile, ReplenishmentRequest, RequestLog } from './types'
import { toUsername } from './username'

/** Dados fictícios no navegador. Abas do mesmo navegador funcionam como aparelhos diferentes. */
const DB = 'demo-db-3'
const SESSION = 'demo-session'

interface DemoDb {
  users: Profile[]
  requests: ReplenishmentRequest[]
  photos: Record<string, string>
  logs: (RequestLog & { request_id: string })[]
}

function addLog(db: DemoDb, request: ReplenishmentRequest, from: RequestLog['from_status'], actor: string, at: string) {
  db.logs.push({
    id: id(),
    request_id: request.id,
    from_status: from,
    to_status: request.status,
    note: request.status === 'cancelada' ? request.cancel_reason : request.stock_notes,
    created_at: at,
    actor: { name: actor },
  })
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
    canceled_by: null,
    cancel_reason: null,
    canceler: null,
    requester: { name: users[by].name },
    assignee: ['em_separacao', 'sem_estoque', 'entregue'].includes(fields.status ?? '') ? { name: users[2].name } : null,
    ...fields,
  })
  const db: DemoDb = {
    users,
    photos: {},
    logs: [],
    requests: [
      request(0, 4, { item_description: 'Luva nitrílica M', item_code: 'EX-204', requested_qty: 5, current_qty: 1, needs_label_and_price: true, priority: 'urgente' }),
      request(1, 12, { item_description: 'Fita isolante 20 m', requested_qty: 10, status: 'em_separacao' }),
      request(0, 35, { item_description: 'Parafuso sextavado 6 mm', item_code: 'EX-118', requested_qty: 100, status: 'sem_estoque', stock_notes: 'Chega na próxima semana' }),
      request(1, 90, { item_description: 'Trena 5 m', requested_qty: 3, status: 'entregue', completed_at: minutesAgo(70) }),
    ],
  }
  for (const r of db.requests) {
    addLog(db, { ...r, status: 'pendente', stock_notes: null }, null, r.requester!.name, r.created_at)
    if (r.assignee) addLog(db, r, 'pendente', r.assignee.name, r.completed_at ?? r.updated_at)
  }
  return db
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

  function history(filter: HistoryFilter) {
    const { start = '', end = '9' } = dayRange(filter)
    return read()
      .requests.filter(
        (r) =>
          r.created_at >= start &&
          r.created_at < end &&
          (!filter.status || r.status === filter.status) &&
          (!filter.urgentOnly || r.priority === 'urgente'),
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
  }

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
        const created: ReplenishmentRequest = {
          ...request,
          photo_url,
          stock_notes: null,
          status: 'pendente',
          requested_by: user.id,
          assigned_to: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
          canceled_by: null,
          cancel_reason: null,
          canceler: null,
          requester: { name: user.name },
          assignee: null,
        }
        db.requests.push(created)
        addLog(db, created, null, user.name, now)
      })
    },

    async cancelRequest({ id: requestId, status: expected }, reason) {
      const user = me()!
      write((db) => {
        const request = db.requests.find((r) => r.id === requestId)
        if (request?.status !== expected) throw new Error('Outro aparelho já mudou este pedido. Confira como ele está agora.')
        const now = new Date().toISOString()
        Object.assign(request, {
          status: 'cancelada', canceled_by: user.id, canceler: { name: user.name }, cancel_reason: reason, updated_at: now, completed_at: now,
        })
        addLog(db, request, expected, user.name, now)
      })
    },

    async updateStatus({ id: requestId, status: expected }, status, stockNotes) {
      const user = me()!
      write((db) => {
        const request = db.requests.find((r) => r.id === requestId)
        if (request?.status !== expected) throw new Error('Outro aparelho já mudou este pedido. Confira como ele está agora.')
        const now = new Date().toISOString()
        Object.assign(request, {
          status,
          stock_notes: stockNotes,
          assigned_to: user.id,
          assignee: { name: user.name },
          updated_at: now,
          completed_at: status === 'entregue' ? now : null,
        })
        addLog(db, request, expected, user.name, now)
      })
    },

    async listHistory(filter, offset) {
      const rows = history(filter).reverse()
      return { rows: rows.slice(offset, offset + 50), hasMore: rows.length > offset + 50 }
    },
    exportHistory: async (filter) => history(filter),
    listLogs: async (requestId) => read().logs.filter((log) => log.request_id === requestId),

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

    pushKey: async () => Promise.reject(new Error('Notificação não funciona com dados fictícios.')),
    savePush: async () => {},
    removePush: async () => {},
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
