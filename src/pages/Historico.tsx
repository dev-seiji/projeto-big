import { useEffect, useRef, useState } from 'react'
import { formatWhen, Photo, STATUS_STYLE, Tags } from '@/components/request'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { toCsv } from '@/lib/csv'
import { STATUS_LABEL } from '@/lib/requests'
import type { HistoryFilter, ReplenishmentRequest, RequestLog } from '@/lib/types'

/** AAAA-MM-DD no fuso do aparelho (o formato sueco é esse); toISOString daria o dia em UTC. */
const localDay = (date: Date) => date.toLocaleDateString('sv-SE')

function last30Days(): HistoryFilter {
  const start = new Date()
  start.setDate(start.getDate() - 29)
  return { from: localDay(start), to: localDay(new Date()), status: '', urgentOnly: false }
}

export function Historico() {
  const [filter, setFilter] = useState(last30Days)
  const [exporting, setExporting] = useState(false)
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)
  const invalid = Boolean(filter.from && filter.to && filter.from > filter.to)

  function change(fields: Partial<HistoryFilter>) {
    setFilter({ ...filter, ...fields })
    setMessage(null)
  }

  async function exportCsv() {
    setExporting(true)
    setMessage(null)
    try {
      const rows = await api.exportHistory(filter)
      if (rows.length > 0) download(toCsv(rows), `reposicao-${localDay(new Date())}.csv`)
      setMessage({
        error: false,
        text: rows.length === 0 ? 'Não há pedidos para exportar com esses filtros.'
          : rows.length === 1 ? '1 pedido exportado.' : `${rows.length} pedidos exportados.`,
      })
    } catch (e) {
      setMessage({ error: true, text: (e as Error).message })
    }
    setExporting(false)
  }

  return (
    <main className="mx-auto grid w-full max-w-5xl flex-1 content-start gap-6 p-4 md:grid-cols-[20rem_minmax(0,1fr)] md:gap-10 md:py-8">
      <section aria-labelledby="historico" className="grid min-w-0 content-start gap-4">
        <h1 id="historico" className="text-2xl font-bold">Histórico</h1>
        <fieldset disabled={exporting} className="grid min-w-0 grid-cols-2 gap-2">
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="from">De</Label>
            <Input id="from" type="date" max="9999-12-31" value={filter.from} onChange={(e) => change({ from: e.target.value })}
              aria-invalid={invalid} aria-describedby={invalid ? 'periodo-invalido' : undefined} />
          </div>
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="to">Até</Label>
            <Input id="to" type="date" max="9999-12-31" value={filter.to} onChange={(e) => change({ to: e.target.value })}
              aria-invalid={invalid} aria-describedby={invalid ? 'periodo-invalido' : undefined} />
          </div>
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="status">Status</Label>
            <select id="status" value={filter.status} onChange={(e) => change({ status: e.target.value as HistoryFilter['status'] })}
              className="h-12 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-lg">
              <option value="">Todos</option>
              {Object.entries(STATUS_LABEL).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
            </select>
          </div>
          <Button type="button" variant="outline" role="switch" aria-checked={filter.urgentOnly}
            onClick={() => change({ urgentOnly: !filter.urgentOnly })}
            className="self-end aria-checked:border-destructive aria-checked:bg-destructive aria-checked:text-white">
            {filter.urgentOnly && '✓ '}Só urgentes
          </Button>
        </fieldset>
        <Button type="button" variant="outline" disabled={exporting || invalid} onClick={exportCsv}>
          {exporting ? 'Gerando…' : 'Exportar CSV'}
        </Button>
        <p role="status" className={`font-semibold empty:hidden ${message?.error ? 'text-destructive' : 'text-done'}`}>{message?.text}</p>
      </section>

      <section aria-label="Pedidos encontrados" className="min-w-0">
        {invalid ? (
          <p id="periodo-invalido" role="alert" className="font-semibold text-destructive">
            A data “De” está depois da data “Até”. Corrija uma delas para ver os pedidos.
          </p>
        ) : (
          // A key recria a lista a cada filtro: a resposta atrasada do anterior cai no vazio.
          <Results key={JSON.stringify(filter)} filter={filter} />
        )}
      </section>
    </main>
  )
}

function Results({ filter }: { filter: HistoryFilter }) {
  const [rows, setRows] = useState<ReplenishmentRequest[]>([])
  /** Posição da próxima página, ou null quando acabou. */
  const [next, setNext] = useState<number | null>(0)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')

  async function load(offset: number) {
    setBusy(true)
    setError('')
    try {
      const page = await api.listHistory(filter, offset)
      // Pedido novo empurra os outros, e a página seguinte repete linhas que já estão na tela.
      setRows((shown) => [...shown, ...page.rows.filter((r) => !shown.some((s) => s.id === r.id))])
      setNext(page.hasMore ? offset + page.rows.length : null)
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(false)
  }
  // O filtro não muda durante a vida deste componente: a key dele é o próprio filtro.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void load(0), [])

  const empty = !busy && !error && rows.length === 0
  return (
    <>
      <p role="status" className="mb-3 empty:hidden">
        {busy ? 'Carregando pedidos…'
          : empty ? 'Nenhum pedido com esses filtros. Aumente o período ou tire algum filtro.'
          : rows.length > 0 && `Mostrando ${rows.length} ${rows.length === 1 ? 'pedido' : 'pedidos'}${next === null ? '' : ', há mais'}.`}
      </p>
      <ul className="grid grid-cols-1 gap-2">
        {rows.map((r) => <Row key={r.id} request={r} />)}
      </ul>
      {error && <p role="alert" className="mt-3 font-semibold text-destructive">{error}</p>}
      {next !== null && (rows.length > 0 || error) && (
        <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => load(next)}>
          {busy ? 'Carregando…' : error ? 'Tentar de novo' : 'Carregar mais'}
        </Button>
      )}
    </>
  )
}

function Row({ request: r }: { request: ReplenishmentRequest }) {
  return (
    <li className={`flex gap-3 border-l-8 bg-card p-3 ${STATUS_STYLE[r.status]}`}>
      {r.photo_url && <Photo path={r.photo_url} item={r.item_description} />}
      <div className="min-w-0 flex-1 break-words">
        <p className="text-lg leading-tight font-semibold">{r.requested_qty} × {r.item_description}</p>
        <p className="text-muted-foreground">
          {r.requester?.name}, {formatWhen(r.created_at)}{r.item_code && `, código ${r.item_code}`}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-2">
          <strong className={r.status === 'sem_estoque' ? 'text-destructive' : ''}>{STATUS_LABEL[r.status]}</strong>
          <Tags request={r} />
        </p>
        {r.assignee && <p>Atendido por: {r.assignee.name}</p>}
        {r.location_note && <p>Local: {r.location_note}</p>}
        {r.notes && <p>Observação: {r.notes}</p>}
        {r.stock_notes && <p>Observação do estoque: {r.stock_notes}</p>}
        {r.canceler && <p>Cancelado por: {r.canceler.name}, {formatWhen(r.completed_at!)}</p>}
        {r.cancel_reason && <p>Motivo do cancelamento: {r.cancel_reason}</p>}
        <Steps request={r} />
      </div>
    </li>
  )
}

function Steps({ request }: { request: ReplenishmentRequest }) {
  const [logs, setLogs] = useState<RequestLog[]>()
  const lastCall = useRef(0)
  const [error, setError] = useState('')

  function load() {
    setError('')
    const call = ++lastCall.current
    // Uma resposta atrasada não pode sobrescrever a mais nova.
    api.listLogs(request.id).then(
      (list) => call === lastCall.current && setLogs(list),
      (e: Error) => call === lastCall.current && setError(e.message),
    )
  }

  return (
    <details onToggle={(e) => e.currentTarget.open && load()}>
      <summary aria-label={`Ver passos de ${request.item_description}`} className="min-h-11 cursor-pointer content-center font-semibold text-primary">
        Ver passos
      </summary>
      {error ? (
        <div role="alert">
          <p className="font-semibold text-destructive">{error}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={load}>Tentar de novo</Button>
        </div>
      ) : !logs ? (
        <p role="status">Carregando passos…</p>
      ) : logs.length === 0 ? (
        <p>Nenhum passo registrado para este pedido.</p>
      ) : (
        <ol className="grid gap-2">
          {logs.map((log) => (
            <li key={log.id}>
              <strong>{STATUS_LABEL[log.to_status]}</strong>
              <span className="text-muted-foreground"> {formatWhen(log.created_at)}{log.actor && `, ${log.actor.name}`}</span>
              {log.note && <p>{log.note}</p>}
            </li>
          ))}
        </ol>
      )}
    </details>
  )
}

function download(content: string, name: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  // Revogar na hora cancela o download em alguns navegadores de celular.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
