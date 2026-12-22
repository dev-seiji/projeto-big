import { useEffect, useState, type ReactNode } from 'react'
import { Navigate, NavLink, Route, Routes } from 'react-router'
import { Button } from './components/ui/button'
import { api, isDemo } from './lib/api'
import { ownOutOfStock } from './lib/requests'
import { resumeSound, unlockSound, useSoundBlocked } from './lib/sound'
import type { Profile, Role } from './lib/types'
import { useNewRequestAlert, useRequests } from './lib/useRequests'
import { Admin } from './pages/Admin'
import { CanceledAlert, Estoque } from './pages/Estoque'
import { Historico } from './pages/Historico'
import { Login } from './pages/Login'
import { OutOfStockAlert, Solicitar } from './pages/Solicitar'

interface Page {
  path: string
  label: string
  roles: Role[]
}

/** A primeira página de cada perfil é a tela inicial dele. */
const PAGES: Page[] = [
  { path: '/estoque', label: 'Estoque', roles: ['estoquista', 'admin'] },
  { path: '/solicitar', label: 'Pedir', roles: ['vendedor', 'admin'] },
  { path: '/historico', label: 'Histórico', roles: ['vendedor', 'estoquista', 'admin'] },
  { path: '/admin', label: 'Aparelhos', roles: ['admin'] },
]

export function App() {
  // undefined = ainda conferindo a sessão salva
  const [profile, setProfile] = useState<Profile | null>()
  const [error, setError] = useState('')
  // Vale desde o toque em Entrar. O celular pode suspender o som com a tela apagada, e às vezes só um toque o traz de volta.
  // Na captura, para o som já estar liberado quando o botão tocado for tratado.
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && resumeSound()
    addEventListener('click', unlockSound, true)
    addEventListener('keydown', unlockSound, true)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      removeEventListener('click', unlockSound, true)
      removeEventListener('keydown', unlockSound, true)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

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
  // key: outra conta neste aparelho começa com a tela zerada
  return <Shell key={profile.id} profile={profile} onSignOut={() => setProfile(null)} />
}

/** Pedidos ao vivo e alertas ficam aqui para valer em qualquer tela, inclusive no histórico. */
function Shell({ profile, onSignOut }: { profile: Profile; onSignOut: () => void }) {
  const feed = useRequests()
  const [soundOn, setSoundOn] = useState(false)
  const [lost, setLost] = useState('')
  const soundBlocked = useSoundBlocked()
  useNewRequestAlert(profile.role === 'vendedor' ? undefined : feed.requests, soundOn)
  const pages = PAGES.filter((page) => page.roles.includes(profile.role))
  const screens: Record<string, ReactNode> = {
    '/estoque': <Estoque canCancel={profile.role === 'admin'} feed={feed} soundOn={soundOn} onSoundChange={setSoundOn} />,
    '/solicitar': <Solicitar profile={profile} feed={feed} onLost={setLost} />,
    '/historico': <Historico />,
    '/admin': <Admin profile={profile} />,
  }

  async function signOut() {
    await api.signOut()
    onSignOut()
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex flex-wrap items-center gap-x-5 gap-y-1 bg-primary px-4 py-2 text-primary-foreground">
        <strong className="text-lg">{profile.name}</strong>
        {isDemo && <span className="rounded-sm bg-tag px-2 text-foreground">Dados fictícios</span>}
        <nav className="order-last flex w-full flex-wrap gap-1 md:order-none md:w-auto">
          {pages.map(({ path, label }) => (
            <NavLink
              key={path}
              to={path}
              className="grid min-h-11 place-items-center px-3 outline-white focus-visible:outline-2 aria-[current=page]:font-semibold aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-8"
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <button type="button" onClick={signOut} className="ml-auto min-h-11 px-2 font-semibold outline-white focus-visible:outline-2">
          Sair
        </button>
      </header>
      {soundBlocked && (soundOn || profile.role === 'vendedor') && (
        <div role="status" className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-4 px-4 pt-4">
          <p className="font-semibold text-destructive">O navegador bloqueou o som dos avisos.</p>
          <Button variant="outline" onClick={unlockSound}>Ativar som</Button>
        </div>
      )}
      {profile.role !== 'estoquista' && feed.requests && (
        <OutOfStockAlert requests={ownOutOfStock(feed.requests, profile.id)} profileId={profile.id} soundOn={profile.role === 'vendedor'} />
      )}
      {profile.role === 'estoquista' && feed.requests && <CanceledAlert requests={feed.requests} profileId={profile.id} />}
      {lost && (
        <div role="alert" className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-4 px-4 pt-4">
          <p className="font-semibold text-destructive">{lost}</p>
          <Button variant="outline" onClick={() => setLost('')}>Entendi</Button>
        </div>
      )}
      <Routes>
        {pages.map(({ path }) => (
          <Route key={path} path={path} element={screens[path]} />
        ))}
        <Route path="*" element={<Navigate to={pages[0].path} replace />} />
      </Routes>
    </div>
  )
}
