// Installs or updates CloudNope from a terminal, without connecting GitHub to Cloudflare. Safe to run again.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const NAME = 'cloudnope', CONFIG = 'wrangler.local.jsonc'
const TOKEN = JSON.parse(readFileSync('package.json', 'utf8')).cloudflare.bindings.CLOUDNOPE_TOKEN.description.match(/\((https:[^)]+)\)/)[1]
const run = (args, options) => execFileSync('npx', ['wrangler', ...args], { stdio: 'inherit', ...options })
const read = args => JSON.parse(run(args, { stdio: ['inherit', 'pipe', 'inherit'] }).toString())

try {
  if (!read(['whoami', '--json']).loggedIn) throw new Error()
} catch { run(['login']) }

const find = () => read(['d1', 'list', '--json']).find(d => d.name === NAME)?.uuid
let id = find()
if (!id) {
  run(['d1', 'create', NAME])
  id = find()
}
if (!id) throw new Error('The database was not created.')
writeFileSync(CONFIG, readFileSync('wrangler.jsonc', 'utf8').replace('00000000-0000-0000-0000-000000000000', id))

const config = ['--config', CONFIG]
run(['d1', 'migrations', 'apply', 'DB', '--remote', ...config], { env: { ...process.env, CI: 'true' } })
run(['deploy', ...config])

// Wrangler asks for these itself and hides what you type.
const have = read(['secret', 'list', '--format', 'json', ...config]).map(s => s.name)
if (!have.includes('OWNER_EMAIL')) {
  console.log('\nYour email. Only this address can open your dashboard.')
  run(['secret', 'put', 'OWNER_EMAIL', ...config])
}
if (!have.includes('CLOUDNOPE_TOKEN')) {
  console.log(`\nCreate your token here. The permissions are filled in. Then paste it below.\n${TOKEN}\n`)
  run(['secret', 'put', 'CLOUDNOPE_TOKEN', ...config])
}
console.log('\nDone. Open the workers.dev address shown above.')
