// Applies database changes, then deploys. Tells the dashboard where your copy lives, so it can link to the Update button.
import { execFileSync } from 'node:child_process'

const wrangler = (...args) => execFileSync('npx', ['wrangler', ...args], { stdio: 'inherit' })
let repo
try {
  // Only owner/name is kept. The full address can contain a password in build environments.
  repo = execFileSync('git', ['remote', 'get-url', 'origin'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    .match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]
} catch { /* Not a Git checkout. The dashboard explains the update in words instead. */ }
wrangler('d1', 'migrations', 'apply', 'DB', '--remote')
wrangler('deploy', ...(repo ? ['--var', `REPO:${repo}`, `BRANCH:${process.env.WORKERS_CI_BRANCH || 'main'}`] : []))
