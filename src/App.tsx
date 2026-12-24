import { Bell, BellOff, Volume2, VolumeX, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Navigate, NavLink, Route, Routes } from 'react-router'
import { Button } from './components/ui/button'
import { api, isDemo } from './lib/api'
import { disconnectPush, usePush, type PushState } from './lib/push'
import { ownOutOfStock } from './lib/requests'
import { playAlert, unlockSound, useSoundBlocked, wakeSound } from './lib/sound'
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

/** O que dizer quando a notificação não pode ser ligada por aqui. */
const PUSH_HELP: Partial<Record<PushState, string>> = {
  bloqueada: 'As notificações estão bloqueadas neste navegador. Libere nas configurações do site e abra o app de novo.',
  instalar: 'No iPhone, a notificação só funciona pelo ícone: toque em Compartilhar e em Adicionar à Tela de Início. Depois abra por ele.',
  'sem-suporte': 'Este navegador não tem notificação. O som e a tela continuam avisando.',
}

export function App() {
  // undefined = ainda conferindo a sessão salva
  const [profile, setProfile] = useState<Profile | null>()
  const [error, setError] = useState('')
  // Vale desde o toque em Entrar. O celular pode suspender o som com a tela apagada, e às vezes só um toque o traz de volta.
  // Na captura, para o som já estar liberado quando o botão tocado for tratado.
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && wakeSound()
    addEventListener('click', unlockSound, true)
    addEventListener('keydown', unlockSound, true)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      removeEventListener('click', unlockSound, true)
      removeEventListener('keydown', unlockSound, true)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  /** Conta da sessão aberta; undefined até o primeiro aviso. */
  const session = useRef<string | null>(undefined)
  function loadProfile() {
    setError('')
    api.currentProfile().then(
      (loaded) => {
        // A conta mudou em outra aba enquanto o perfil vinha: este já não vale.
        if (loaded && session.current !== undefined && session.current !== loaded.id) {
          if (session.current) loadProfile()
          else setProfile(null)
        } else setProfile(loaded)
      },
      (e: Error) => setError(e.message),
    )
  }
  useEffect(() => {
    if (profile === undefined) loadProfile()
  }, [profile])
  // Sem conta aberta: saiu, a sessão venceu ou o app abriu no login. Os avisos da conta anterior não podem continuar.
  // Repete na volta: sem internet, o navegador pode não ter conseguido cancelar.
  useEffect(() => {
    if (profile !== null) return
    const disconnect = () => void disconnectPush().catch(console.error)
    disconnect()
    addEventListener('online', disconnect)
    document.addEventListener('visibilitychange', disconnect)
    return () => {
      removeEventListener('online', disconnect)
      document.removeEventListener('visibilitychange', disconnect)
    }
  }, [profile])
  useEffect(
    () =>
      api.onSessionChange((id) => {
        session.current = id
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
  const [soundOn, setSoundOn] = useState(true)
  const [lost, setLost] = useState('')
  const push = usePush()
  const [pushHelp, setPushHelp] = useState('')
  const soundBlocked = useSoundBlocked()
  useNewRequestAlert(profile.role === 'vendedor' ? undefined : feed.requests, soundOn)
  const pages = PAGES.filter((page) => page.roles.includes(profile.role))
  const screens: Record<string, ReactNode> = {
    '/estoque': <Estoque canCancel={profile.role === 'admin'} feed={feed} />,
    '/solicitar': <Solicitar profile={profile} feed={feed} onLost={setLost} />,
    '/historico': <Historico />,
    '/admin': <Admin profile={profile} />,
  }

  const audible = soundOn && !soundBlocked
  function toggleSound() {
    if (!audible) {
      unlockSound()
      void playAlert()
    }
    setSoundOn(!audible)
  }

  async function togglePush() {
    setPushHelp('')
    await push.toggle().then(
      (state) => setPushHelp(PUSH_HELP[state] ?? ''),
      (e: Error) => setPushHelp(`A notificação não mudou. ${e.message}`),
    )
  }

  async function signOut() {
    // Com a conta ainda aberta, para o servidor também esquecer este aparelho. Sem internet, Sair não espera.
    await Promise.race([disconnectPush().catch(console.error), new Promise((done) => setTimeout(done, 3000))])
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
              className="grid min-h-11 place-items-center px-2 outline-white md:px-3 focus-visible:outline-2 aria-[current=page]:font-semibold aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-8"
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-x-2">
          <AlertButton label="Som" state={audible ? 'ligado' : soundOn ? 'bloqueado' : 'desligado'}
            on={audible} icons={[Volume2, VolumeX]} onClick={toggleSound} />
          <AlertButton label="Notificação" state={push.busy ? 'aguarde…' : push.state === 'ligada' ? 'ligada' : 'desligada'}
            on={push.state === 'ligada'} icons={[Bell, BellOff]} onClick={togglePush} disabled={push.busy} />
          <button type="button" onClick={signOut} className="min-h-11 px-2 font-semibold outline-white focus-visible:outline-2">
            Sair
          </button>
        </div>
      </header>
      {soundBlocked && soundOn && (
        <div role="status" className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-4 px-4 pt-4">
          <p className="font-semibold text-destructive">O navegador bloqueou o som dos avisos.</p>
          <Button variant="outline" onClick={unlockSound}>Ativar som</Button>
        </div>
      )}
      {profile.role !== 'estoquista' && feed.requests && (
        <OutOfStockAlert requests={ownOutOfStock(feed.requests, profile.id)} profileId={profile.id} soundOn={soundOn && profile.role === 'vendedor'} />
      )}
      {profile.role === 'estoquista' && feed.requests && <CanceledAlert requests={feed.requests} profileId={profile.id} />}
      {[[lost, setLost] as const, [pushHelp, setPushHelp] as const].map(([text, setText], i) => text && (
        <div key={i} role="alert" className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-4 px-4 pt-4">
          <p className="font-semibold text-destructive">{text}</p>
          <Button variant="outline" onClick={() => setText('')}>Entendi</Button>
        </div>
      ))}
      <Routes>
        {pages.map(({ path }) => (
          <Route key={path} path={path} element={screens[path]} />
        ))}
        <Route path="*" element={<Navigate to={pages[0].path} replace />} />
      </Routes>
    </div>
  )
}

/** Mostra se o aviso está ligado, em qualquer tela. Amarelo é o que pede atenção. */
function AlertButton({ label, state, on, icons: [On, Off], onClick, disabled }: {
  label: string
  state: string
  on: boolean
  icons: [LucideIcon, LucideIcon]
  onClick: () => void
  disabled?: boolean
}) {
  const Icon = on ? On : Off
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={`flex min-h-11 items-center gap-1.5 rounded-sm px-2 font-semibold outline-white focus-visible:outline-2 ${on ? '' : 'bg-tag text-foreground'}`}>
      <Icon aria-hidden className="size-5 shrink-0" />
      {/* No celular, em duas linhas, para caber ao lado de Sair. */}
      <span className="flex flex-col text-start text-sm leading-tight md:block md:text-base">
        <span>{label} </span>
        <span>{state}</span>
      </span>
    </button>
  )
}
