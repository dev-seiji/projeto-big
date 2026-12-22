import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import type { Profile, Role } from '@/lib/types'
import { toUsername } from '@/lib/username'

const ROLE_LABEL: Record<Role, string> = { vendedor: 'Loja', estoquista: 'Estoque', admin: 'Administrador' }

export function Admin({ profile }: { profile: Profile }) {
  const [users, setUsers] = useState<Profile[]>()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)

  const [listError, setListError] = useState('')
  const status = useRef<HTMLParagraphElement>(null)

  async function load() {
    try {
      setUsers(await api.listUsers())
      setListError('')
    } catch (e) {
      setListError((e as Error).message)
    }
  }
  useEffect(() => void load(), [])
  // Com muitos aparelhos, quem toca no fim da lista não veria a resposta lá em cima.
  useEffect(() => {
    if (message) status.current?.scrollIntoView({ block: 'nearest' })
  }, [message])

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true)
    setMessage(null)
    try {
      await action()
      setMessage({ error: false, text: done })
      await load()
      return true
    } catch (e) {
      setMessage({ error: true, text: (e as Error).message })
      // A ação pode ter sido gravada e só a resposta se perdido.
      void load()
      return false
    } finally {
      setBusy(false)
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const user = {
      name: name.trim(),
      username: toUsername(name),
      password: String(data.get('password')),
      role: data.get('role') as Role,
    }
    if (!user.username) return setMessage({ error: true, text: 'O nome precisa ter letras ou números.' })
    if (await run(() => api.createUser(user), `${user.name} já pode entrar com o usuário ${user.username}.`)) {
      form.reset()
      setName('')
    }
  }

  function toggle(user: Profile) {
    if (user.active && !confirm(`Desativar ${user.name}? O aparelho perde o acesso na hora.`)) return
    void run(() => api.setUserActive(user.id, !user.active), `${user.name} foi ${user.active ? 'desativado' : 'reativado'}.`)
  }

  return (
    <main className="mx-auto grid w-full max-w-5xl content-start gap-8 p-4 md:grid-cols-[20rem_minmax(0,1fr)] md:gap-10 md:py-8">
      <form onSubmit={create}>
        <fieldset disabled={busy} className="grid min-w-0 content-start gap-4">
          <h1 className="text-2xl font-bold">Cadastrar aparelho</h1>
          <div className="grid gap-2">
            <Label htmlFor="name">Nome do aparelho</Label>
            <Input id="name" required maxLength={40} autoComplete="off" placeholder="Ex.: Balcão 3" value={name} onChange={(e) => setName(e.target.value)} />
            {toUsername(name) && <p className="text-muted-foreground">Usuário para entrar: {toUsername(name)}</p>}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="role">Onde fica</Label>
            <select id="role" name="role" className="h-12 rounded-lg border border-input bg-card px-3 text-lg">
              {Object.entries(ROLE_LABEL).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
            </select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-password">Senha (mínimo de 8 caracteres)</Label>
            <Input id="new-password" name="password" type="password" required minLength={8} maxLength={72} autoComplete="new-password" />
          </div>
          <Button size="lg">Cadastrar aparelho</Button>
        </fieldset>
      </form>

      <section aria-labelledby="aparelhos">
        <h2 id="aparelhos" className="mb-3 text-2xl font-bold">Aparelhos</h2>
        <p ref={status} role="status" className={`mb-3 font-semibold empty:hidden ${message?.error ? 'text-destructive' : 'text-done'}`}>{message?.text}</p>
        {listError && (
          <div role="alert" className="mb-3">
            <p className="font-semibold text-destructive">{listError}</p>
            <Button variant="outline" size="sm" className="mt-2" onClick={load}>Tentar de novo</Button>
          </div>
        )}
        <ul className="divide-y bg-card">
          {users?.map((user) => (
            <li key={user.id} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1">
                <p className="text-lg font-semibold">{user.name}</p>
                <p className="text-muted-foreground">
                  {user.username}, {ROLE_LABEL[user.role]}{!user.active && ', desativado'}
                </p>
              </div>
              {user.id !== profile.id && (
                <Button variant="outline" disabled={busy} onClick={() => toggle(user)}
                  aria-label={`${user.active ? 'Desativar' : 'Reativar'} ${user.name}`}>
                  {user.active ? 'Desativar' : 'Reativar'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </main>
  )
}
