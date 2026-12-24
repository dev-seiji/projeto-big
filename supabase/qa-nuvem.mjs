/**
 * Prepara o projeto de TESTE no Supabase e roda nele o mesmo QA do ambiente local.
 *
 *   npx supabase login            (uma vez, feito por você)
 *   node supabase/qa-nuvem.mjs    (pergunta antes de mudar o banco e a configuração)
 *   node supabase/qa-nuvem.mjs --yes
 *
 * As chaves são lidas da CLI na memória e passadas só ao processo dos testes: nada vai para
 * arquivo nem para a tela. Só aceita o projeto com o nome abaixo e sem nenhuma conta real, para nunca
 * atingir a produção. No fim, passando ou não, apaga toda conta `qa-` (até a criada à mão), com pedidos e fotos.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const PROJECT = 'restock-flow-teste'
const REGION = 'sa-east-1'
const folder = fileURLToPath(new URL('..', import.meta.url))
const yes = process.argv.includes('--yes') ? ' --yes' : ''

function stop(message) {
  console.error(message)
  process.exit(1)
}

/** shell: true porque no Windows o npx é um .cmd; por isso só entram valores já validados. */
function run(command, options = {}) {
  const { status, stdout } = spawnSync(command, { cwd: folder, shell: true, stdio: 'inherit', encoding: 'utf8', ...options })
  if (status !== 0) stop(`Parou em: ${command.replace(/ --.*/, '')}`)
  return stdout
}

function supabaseJson(args) {
  const parsed = JSON.parse(run(`npx supabase ${args} --output json`, { stdio: ['ignore', 'pipe', 'inherit'] }))
  return Array.isArray(parsed) ? parsed : (Object.values(parsed).find(Array.isArray) ?? [])
}

console.log('Procurando o projeto de teste. Se parar aqui, rode antes: npx supabase login')
const matches = supabaseJson('projects list').filter((p) => p.name === PROJECT)
if (matches.length !== 1) stop(`Esperava 1 projeto chamado ${PROJECT}, achei ${matches.length}.`)
const ref = matches[0].ref ?? matches[0].id
if (!/^[a-z]{20}$/.test(ref)) stop('A CLI devolveu um identificador de projeto inesperado.')
if (matches[0].region !== REGION) stop(`O projeto está em ${matches[0].region}, não em ${REGION}.`)

const keys = supabaseJson(`projects api-keys --reveal --remote=${ref}`)
const key = (type, legacyName) =>
  (keys.find((k) => k.type === type) ?? keys.find((k) => k.name === legacyName))?.api_key ??
  stop(`Não achei a chave ${type} do projeto.`)
const url = `https://${ref}.supabase.co`
const root = createClient(url, key('secret', 'service_role'), { auth: { persistSession: false } })

/** Contas do projeto; para tudo se alguma não for do QA. */
async function testAccounts() {
  const { data, error } = await root.auth.admin.listUsers({ perPage: 1000 })
  if (error || data.users.length === 1000) stop('Não deu para conferir todas as contas do projeto.')
  if (data.users.some((user) => !user.email?.startsWith('qa-'))) stop('Este projeto tem contas que não são de teste. O QA só roda num projeto vazio.')
  return data.users
}
await testAccounts()

// Sempre com o alvo explícito, sem `link`, para não deixar a pasta vinculada a este projeto.
run(`npx supabase db push --remote=${ref}${yes}`)
run(`npx supabase config push --remote=${ref}${yes}`)
run(`npx supabase functions deploy admin-users push --use-api --remote=${ref}${yes}`)

const tests = spawnSync('npx vitest run supabase/tests/qa.test.ts --reporter=verbose', {
  cwd: folder,
  shell: true,
  stdio: 'inherit',
  env: {
    ...process.env,
    QA_SUPABASE_URL: url,
    QA_PUBLISHABLE_KEY: key('publishable', 'anon'),
    QA_SECRET_KEY: key('secret', 'service_role'),
  },
})

// As fotos saem pela API do Storage: apagar a linha no banco deixaria o arquivo para trás.
const photos = root.storage.from('request-photos')
for (const { id } of await testAccounts()) {
  const { data, error } = await photos.list(id, { limit: 1000 })
  if (error) stop('Não deu para listar as fotos de teste.')
  if (data.length === 0) continue
  if ((await photos.remove(data.map((file) => `${id}/${file.name}`))).error) stop('Não deu para apagar as fotos de teste.')
}
run(`npx supabase db query --file supabase/qa-limpeza.sql --remote=${ref}${yes}`)
// Conta criada sem perfil, se o teste parou no meio: o SQL não a enxerga.
for (const { id } of await testAccounts()) await root.auth.admin.deleteUser(id)
if ((await testAccounts()).length > 0) stop('A limpeza não apagou todas as contas de teste.')
console.log(tests.status === 0 ? 'QA na nuvem passou, e os dados de teste foram apagados.' : 'QA na nuvem falhou. Os dados de teste foram apagados.')
process.exit(tests.status ?? 1)
