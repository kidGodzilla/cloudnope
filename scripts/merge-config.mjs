// Takes the new wrangler.jsonc but keeps this install's own names and database.
// Usage: node merge-config.mjs <current> <new>
import { readFileSync, writeFileSync } from 'node:fs'

const [mine, theirs] = process.argv.slice(2)
const current = readFileSync(mine, 'utf8')
let next = readFileSync(theirs, 'utf8')
for (const key of ['name', 'database_name', 'database_id']) {
  const find = new RegExp(`("${key}"\\s*:\\s*)"([^"]*)"`)
  const value = current.match(find)?.[2]
  if (!value || !find.test(next)) throw new Error(`Can't find "${key}", so nothing was changed.`)
  next = next.replace(find, (_, start) => `${start}"${value}"`)
}
writeFileSync(mine, next)
