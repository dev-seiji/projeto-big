/**
 * Prepara o projeto de TESTE no Supabase e roda nele o mesmo QA do ambiente local.
 *
 *   npx supabase login            (uma vez, feito por você)
 *   node supabase/qa-nuvem.mjs    (mostra cada mudança e pergunta antes de aplicar)
 *   node supabase/qa-nuvem.mjs --yes
 *
 * As chaves são lidas da CLI na memória e passadas só ao processo dos testes: nada vai para
 * arquivo nem para a tela. Só aceita o projeto com o nome abaixo, para nunca atingir a produção.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = 'restock-flow-teste'
const REGION = 'sa-east-1'
const root = fileURLToPath(new URL('..', import.meta.url))
const yes = process.argv.includes('--yes') ? ' --yes' : ''

function stop(message) {
  console.error(message)
  process.exit(1)
}

/** shell: true porque no Windows o npx é um .cmd; por isso só entram valores já validados. */
function run(command, options = {}) {
  const { status, stdout } = spawnSync(command, { cwd: root, shell: true, stdio: 'inherit', encoding: 'utf8', ...options })
  if (status !== 0) stop(`Parou em: ${command.replace(/ --.*/, '')}`)
  return stdout
}

function supabaseJson(args) {
  const parsed = JSON.parse(run(`npx supabase ${args} --output json`, { stdio: ['ignore', 'pipe', 'ignore'] }))
  return Array.isArray(parsed) ? parsed : (Object.values(parsed).find(Array.isArray) ?? [])
}

console.log('Procurando o projeto de teste. Se parar aqui, rode antes: npx supabase login')
const matches = supabaseJson('projects list').filter((p) => p.name === PROJECT)
if (matches.length !== 1) stop(`Esperava 1 projeto chamado ${PROJECT}, achei ${matches.length}.`)
const ref = matches[0].ref ?? matches[0].id
if (!/^[a-z]{20}$/.test(ref)) stop('A CLI devolveu um identificador de projeto inesperado.')
if (matches[0].region !== REGION) stop(`O projeto está em ${matches[0].region}, não em ${REGION}.`)

// Sempre com o alvo explícito, sem `link`, para não deixar a pasta vinculada a este projeto.
run(`npx supabase db push --remote=${ref}${yes}`)
run(`npx supabase config push --remote=${ref}${yes}`)
run(`npx supabase functions deploy admin-users --use-api --remote=${ref}`)

const keys = supabaseJson(`projects api-keys --reveal --remote=${ref}`)
const key = (type, legacyName) =>
  (keys.find((k) => k.type === type) ?? keys.find((k) => k.name === legacyName))?.api_key ??
  stop(`Não achei a chave ${type} do projeto.`)

run('npx vitest run supabase/tests/qa.test.ts --reporter=verbose', {
  env: {
    ...process.env,
    QA_SUPABASE_URL: `https://${ref}.supabase.co`,
    QA_PUBLISHABLE_KEY: key('publishable', 'anon'),
    QA_SECRET_KEY: key('secret', 'service_role'),
  },
})
