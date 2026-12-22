/**
 * Abre o app ligado ao Supabase local de teste, no PC e em celulares do mesmo Wi-Fi.
 * Tudo é fictício e some ao fechar. As senhas são geradas a cada execução.
 */
import { randomInt } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { createInterface } from 'node:readline'
import { createClient } from '@supabase/supabase-js'
import { createServer } from 'vite'
import { toEmail, toUsername } from '../../src/lib/username.ts'
import { startLocalSupabase } from './local-supabase.ts'

// A senha só aparece num terminal interativo, para nunca cair num arquivo de log.
if (!process.stdout.isTTY) throw new Error('Rode `npm run local` direto no terminal, sem redirecionar a saída.')

// HOST=... escolhe o endereço quando o PC tem mais de uma rede.
const host =
  process.env.HOST ??
  Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(address.address))
    ?.address ??
  '127.0.0.1'

const supabase = await startLocalSupabase({ host })
const auth = { persistSession: false, autoRefreshToken: false }
const root = createClient(supabase.url, supabase.secretKey, { auth })
const password = String(randomInt(10_000_000, 100_000_000))

const devices = [['Balcão 1', 'vendedor'], ['Balcão 2', 'vendedor'], ['Depósito 1', 'estoquista'], ['Gerência', 'admin']]
for (const [name, role] of devices) {
  const username = toUsername(name)
  const { data, error } = await root.auth.admin.createUser({ email: toEmail(name), password, email_confirm: true })
  if (error) throw error
  const profile = await root.from('profiles').insert({ id: data.user.id, name, username, role })
  if (profile.error) throw profile.error
}

const stock = createClient(supabase.url, supabase.publishableKey, { auth })
const { error } = await stock.auth.signInWithPassword({ email: toEmail('Depósito 1'), password })
if (error) throw error

process.env.VITE_SUPABASE_URL = supabase.url
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = supabase.publishableKey
// O servidor fica aberto no Wi-Fi: entrega só o app, não os outros arquivos da pasta.
const app = await createServer({ server: { host, fs: { allow: ['src', 'public', 'node_modules'] } } })
await app.listen()

console.log(`
Abra no PC ou no celular (mesmo Wi-Fi): ${app.resolvedUrls?.network[0] ?? app.resolvedUrls?.local[0]}
Usuários: ${devices.map(([name]) => toUsername(name)).join(', ')}
Senha desta execução: ${password}

Enter: o estoque marca "Acabou" no pedido aberto mais recente (testa o aviso e o som).
Ctrl+C: encerra e apaga tudo.
`)

createInterface({ input: process.stdin }).on('line', async () => {
  const { data } = await stock
    .from('replenishment_requests')
    .select('id, item_description')
    .in('status', ['pendente', 'em_separacao'])
    .order('created_at', { ascending: false })
    .limit(1)
  if (!data?.length) return console.log('Nenhum pedido aberto. Envie um pelo app primeiro.')
  const { error } = await stock
    .from('replenishment_requests')
    .update({ status: 'sem_estoque', stock_notes: 'Teste do aviso' })
    .eq('id', data[0].id)
  console.log(error ? `Falhou: ${error.message}` : `Marcado como "Acabou": ${data[0].item_description}`)
})
