import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api, isDemo } from '@/lib/api'
import type { Profile } from '@/lib/types'

export function Login({ onSignIn }: { onSignIn: (profile: Profile) => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      onSignIn(await api.signIn(String(form.get('username')), String(form.get('password'))))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center p-4">
      <form onSubmit={submit} className="grid w-full max-w-sm gap-4 border-t-8 border-t-primary bg-card p-6">
        <h1 className="text-3xl leading-tight font-bold">Reposição de estoque</h1>
        <div className="grid gap-2">
          <Label htmlFor="username">Aparelho</Label>
          <Input id="username" name="username" required autoComplete="username" autoCapitalize="none" placeholder="Ex.: Balcão 1" />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="password">Senha</Label>
          <Input id="password" name="password" type="password" required autoComplete="current-password" />
        </div>
        {error && <p role="alert" className="font-semibold text-destructive">{error}</p>}
        <Button size="lg" disabled={busy}>{busy ? 'Entrando…' : 'Entrar'}</Button>
        {isDemo && (
          <p className="text-muted-foreground">
            Demonstração: entre como balcao-1, balcao-2, deposito-1 ou gerencia, com qualquer senha.
          </p>
        )}
      </form>
    </main>
  )
}
