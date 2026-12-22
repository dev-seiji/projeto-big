import { useEffect, useState } from 'react'
import { Navigate, NavLink, Route, Routes } from 'react-router'
import { Button } from './components/ui/button'
import { api, isDemo } from './lib/api'
import type { Profile, Role } from './lib/types'
import { Admin } from './pages/Admin'
import { Login } from './pages/Login'
import { Solicitar } from './pages/Solicitar'

const HOME: Record<Role, string> = { vendedor: '/solicitar', estoquista: '/estoque', admin: '/admin' }

export function App() {
  // undefined = ainda conferindo a sessão salva
  const [profile, setProfile] = useState<Profile | null>()
  const [error, setError] = useState('')

  function loadProfile() {
    setError('')
    api.currentProfile().then(setProfile, (e: Error) => setError(e.message))
  }
  useEffect(() => {
    if (profile === undefined) loadProfile()
  }, [profile])
  useEffect(
    () =>
      api.onSessionChange((id) => {
        if (!id) {
          setError('')
          setProfile(null)
        } else {
          // Outra conta entrou em outra aba: volta a undefined para recarregar o perfil.
          setProfile((current) => (current && current.id !== id ? undefined : current))
        }
      }),
    [],
  )

  if (error)
    return (
      <main className="grid min-h-dvh place-content-center justify-items-start gap-4 p-6">
        <p role="alert">{error}</p>
        <Button onClick={loadProfile}>Tentar de novo</Button>
      </main>
    )
  if (profile === undefined) return <p className="p-6">Abrindo…</p>
  if (profile === null) return <Login onSignIn={setProfile} />

  const home = HOME[profile.role]
  const canRequest = profile.role !== 'estoquista'

  async function signOut() {
    await api.signOut()
    setProfile(null)
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex flex-wrap items-center gap-x-5 gap-y-1 bg-primary px-4 py-2 text-primary-foreground">
        <strong className="text-lg">{profile.name}</strong>
        {isDemo && <span className="rounded-sm bg-tag px-2 text-foreground">Dados fictícios</span>}
        {profile.role === 'admin' && (
          <nav className="flex gap-1">
            {[['/admin', 'Aparelhos'], ['/solicitar', 'Pedir']].map(([to, label]) => (
              <NavLink
                key={to}
                to={to}
                className="grid min-h-11 place-items-center px-3 outline-white focus-visible:outline-2 aria-[current=page]:font-semibold aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-8"
              >
                {label}
              </NavLink>
            ))}
          </nav>
        )}
        <button type="button" onClick={signOut} className="ml-auto min-h-11 px-2 font-semibold outline-white focus-visible:outline-2">
          Sair
        </button>
      </header>
      <Routes>
        {canRequest && <Route path="/solicitar" element={<Solicitar key={profile.id} profile={profile} />} />}
        {profile.role === 'admin' && <Route path="/admin" element={<Admin profile={profile} />} />}
        {profile.role === 'estoquista' && (
          <Route path="/estoque" element={<p className="p-6 text-lg">A fila do estoque chega na próxima entrega.</p>} />
        )}
        <Route path="*" element={<Navigate to={home} replace />} />
      </Routes>
    </div>
  )
}
