// Deploys, then ends the log with the one thing to do next. After the Deploy button, this log is all people see.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function ship(args = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cloudnope-')), out = join(dir, 'out.ndjson')
  try {
    execFileSync('npx', ['wrangler', 'deploy', ...args], { stdio: 'inherit', env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: out } })
    try {
      const targets = readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(e => e.type === 'deploy')?.targets ?? []
      const found = targets.map(t => String(t).match(/^(?:https:\/\/)?([\w-]+(?:\.[\w-]+)+)\/?(?: |$)/)?.[1]).filter(Boolean)
      const host = found.find(h => h.endsWith('.workers.dev')) ?? found[0]
      return host ? `https://${host}` : null
    } catch { return null } // The deploy itself worked.
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function nextStep(url) {
  const line = '='.repeat(64)
  console.log(`\n${line}\n\n  CloudNope is ready. Open your dashboard to finish:\n\n  👉  ${url ?? 'the workers.dev address shown above'}\n\n${line}\n`)
}
