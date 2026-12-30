// Applies database changes, then deploys. Tells the dashboard where your copy lives, so it can link to the Update button.
import { execFileSync } from 'node:child_process'
import { nextStep, ship } from './ship.mjs'

let repo
try {
  // Only owner/name is kept. The full address can contain a password in build environments.
  repo = execFileSync('git', ['remote', 'get-url', 'origin'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    .match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]
} catch { /* Not a Git checkout. The dashboard explains the update in words instead. */ }
execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote'], { stdio: 'inherit' })
nextStep(ship(repo ? ['--var', `REPO:${repo}`, `BRANCH:${process.env.WORKERS_CI_BRANCH || 'main'}`] : []))
