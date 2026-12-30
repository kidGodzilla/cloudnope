#!/usr/bin/env node
// Can Gateway + GraphQL power a per-device query log on this account?
// Creates two DNS locations, one list and one rule, all named cloudnope-probe-*, then deletes them.
import { writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const API = 'https://api.cloudflare.com/client/v4'
const PREFIX = 'cloudnope-probe-'
const DOMAIN = 'example.com'
const DATASET = 'gatewayResolverQueriesAdaptiveGroups'
const args = new Set(process.argv.slice(2))
const FAST = process.env.PROBE_FAST ? 0.001 : 1
const results = { ranAt: new Date().toISOString() }
let token, account, stopping = false, cleaning

const TOKEN_LINK = 'https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=' +
  encodeURIComponent(JSON.stringify([{ key: 'teams', type: 'edit' }, { key: 'account_analytics', type: 'read' }])) +
  '&name=cloudnope-probe'

const echo = on => { if (process.stdin.isTTY) execSync(`stty ${on ? '' : '-'}echo`, { stdio: ['inherit', 'ignore', 'ignore'] }) }

async function ask(question, hidden) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false })
  try {
    if (hidden) echo(false)
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
    if (hidden) { echo(true); console.log() }
  }
}

async function api(method, path, body) {
  if (stopping && method === 'POST') throw new Error('Interrupted')
  const res = await fetch(`${API}/accounts/${account}/gateway/${path}`, {
    method, signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false) {
    throw new Error(`${method} ${path.split('/')[0]}: HTTP ${res.status} ${(json.errors ?? []).map(e => `${e.code} ${e.message}`).join('; ')}`)
  }
  return json.result
}

async function gql(query, variables = {}) {
  const res = await fetch(`${API}/graphql`, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.errors?.length) throw new Error(`GraphQL: HTTP ${res.status} ${(json.errors ?? []).map(e => e.message).join('; ')}`)
  return json.data
}

// Deletes by name prefix, so it also catches leftovers from an earlier run.
function cleanup() {
  return cleaning ??= (async () => {
    const failed = []
    for (const kind of ['rules', 'lists', 'locations']) {
      for (let pass = 0; pass < 10; pass++) {
        const ours = ((await api('GET', kind)) ?? []).filter(x => x.name?.startsWith(PREFIX))
        if (!ours.length) break
        let deleted = 0
        for (const x of ours) {
          try { await api('DELETE', `${kind}/${x.id}`); deleted++ } catch (e) { if (pass === 9) failed.push(`${x.name}: ${e.message}`) }
        }
        if (!deleted) await sleep(2000 * FAST)
      }
    }
    if (failed.length) throw new Error(failed.join('\n'))
    console.log('Cleaned up: no cloudnope-probe-* items left.')
  })()
}

function dnsQuery(name) {
  const labels = name.split('.').flatMap(l => [l.length, ...Buffer.from(l)])
  return Buffer.from([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1])
}

function readAnswers(buf) {
  let p = 12
  const skip = () => { while (buf[p]) { if (buf[p] >= 192) { p += 2; return } p += buf[p] + 1 } p++ }
  skip(); p += 4
  const ips = []
  for (let i = 0; i < buf.readUInt16BE(6); i++) {
    skip()
    const type = buf.readUInt16BE(p), len = buf.readUInt16BE(p + 8)
    p += 10
    if (type === 1) ips.push([...buf.subarray(p, p + 4)].join('.'))
    p += len
  }
  return { rcode: buf[3] & 15, ips }
}

async function lookup(location) {
  try {
    const res = await fetch(`https://${location.doh_subdomain}.cloudflare-gateway.com/dns-query?dns=${dnsQuery(DOMAIN).toString('base64url')}`, {
      headers: { Accept: 'application/dns-message' }, signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return `HTTP ${res.status}`
    const { rcode, ips } = readAnswers(Buffer.from(await res.arrayBuffer()))
    if (ips.includes('0.0.0.0')) return 'blocked'
    return rcode === 0 && ips.length ? 'allowed' : `rcode ${rcode}, no address`
  } catch (e) { return e.message }
}

async function testSchema() {
  const { __schema } = await gql('{ __schema { types { name fields { name } } } }')
  const type = __schema.types.find(t => /gatewayresolverqueriesadaptivegroupsdimensions$/i.test(t.name))
  results.dimensions = type?.fields?.map(f => f.name) ?? []
  console.log(`Dimensions: ${results.dimensions.join(', ') || 'none found'}`)

  const data = await gql(`query($a: string!) { viewer { accounts(filter: { accountTag: $a }) { settings { ${DATASET} {
    enabled maxDuration maxNumberOfFields maxPageSize notOlderThan } } } } }`, { a: account })
  results.settings = data.viewer.accounts[0]?.settings?.[DATASET] ?? null
  console.log('Limits:', results.settings)
}

async function testPerDevice() {
  const run = Date.now().toString(36)
  const endpoints = { doh: { enabled: true }, dot: { enabled: true }, ipv4: { enabled: false }, ipv6: { enabled: false } }
  const make = n => api('POST', 'locations', { name: `${PREFIX}${run}-${n}`, client_default: false, endpoints })
  const blocked = await make('blocked'), allowed = await make('allowed')
  const list = await api('POST', 'lists', { name: `${PREFIX}${run}-list`, type: 'DOMAIN', items: [{ value: DOMAIN }] })
  await api('POST', 'rules', {
    name: `${PREFIX}${run}-rule`, action: 'block', enabled: true, filters: ['dns'],
    traffic: `any(dns.domains[*] in $${list.id}) and dns.location in {"${blocked.id}"}`,
  })
  console.log('Created two locations. Waiting for the rule to apply (up to 3 min)...')

  const start = new Date(Date.now() - 60000).toISOString()
  let seen
  for (let i = 0; i < 36 && !stopping; i++) {
    seen = { blocked: await lookup(blocked), allowed: await lookup(allowed) }
    if (seen.blocked === 'blocked' && seen.allowed === 'allowed') break
    await sleep(5000 * FAST)
  }
  results.dns = seen
  results.perDeviceRules = seen?.blocked === 'blocked' && seen?.allowed === 'allowed'
  console.log(`Per-device rule works: ${results.perDeviceRules ? 'yes' : `no (${JSON.stringify(seen)})`}`)
  await testLog(blocked, allowed, start)
}

async function testLog(blocked, allowed, start) {
  const pick = (...names) => names.find(n => results.dimensions.includes(n))
  const f = {
    domain: pick('queryName', 'queryNameReversed'),
    location: pick('locationName', 'locationId', 'locationID', 'location'),
    decision: pick('resolverDecision'),
    policy: pick('policyName', 'policyId', 'policyID'),
    time: pick('datetimeMinute', 'datetime', 'datetimeFiveMinutes'),
  }
  results.fields = f
  results.missing = Object.keys(f).filter(k => !f[k])
  if (!f.domain || !f.location) return
  const value = f.domain === 'queryName' ? DOMAIN : DOMAIN.split('.').reverse().join('.')
  const query = `query($a: string!, $s: Time!) { viewer { accounts(filter: { accountTag: $a }) { ${DATASET}(
    limit: 1000, filter: { datetime_geq: $s, ${f.domain}: "${value}" }) { count dimensions { ${Object.values(f).filter(Boolean).join(' ')} } } } } }`

  console.log('Waiting for lookups to reach GraphQL (up to 10 min)...')
  const began = Date.now()
  const at = l => r => [l.name, l.id, l.id.replaceAll('-', '')].includes(r.dimensions[f.location])
  for (let i = 0; i < 40 && !stopping; i++) {
    const rows = (await gql(query, { a: account, s: start })).viewer.accounts[0]?.[DATASET] ?? []
    const a = rows.filter(at(blocked)), b = rows.filter(at(allowed))
    if (a.length && b.length) {
      results.logDelaySeconds = Math.round((Date.now() - began) / 1000)
      results.sampleRows = { blocked: a.slice(0, 3), allowed: b.slice(0, 3) }
      console.log(JSON.stringify(results.sampleRows, null, 2))
      return
    }
    await sleep(15000 * FAST)
  }
}

async function testListLimits() {
  const domains = n => Array.from({ length: n }, (_, i) => ({ value: `d${i}.example.com` }))
  const attempt = async (n, name) => {
    try { await api('POST', 'lists', { name: PREFIX + name, type: 'DOMAIN', items: domains(n) }); return 'accepted' } catch (e) { return e.message }
  }
  results.entries = { 1000: await attempt(1000, 'size-1000'), 1001: await attempt(1001, 'size-1001') }
  console.log('Entries per list:', results.entries)
  let total = (await api('GET', 'lists') ?? []).length
  console.log(`Creating lists until refused, stopping at 301 (now ${total})...`)
  while (total < 301 && !stopping) {
    const r = await attempt(1, `count-${total}`)
    if (r !== 'accepted') { results.listLimitError = r; break }
    total++
  }
  results.listsReached = total
  console.log(`Lists reached: ${total}. ${results.listLimitError ?? 'No refusal.'}`)
}

process.on('SIGINT', async () => {
  if (stopping) return
  stopping = true
  echo(true)
  if (!token || !account) process.exit(130)
  console.log('\nStopping and cleaning up...')
  await sleep(1000 * FAST)
  try { await cleanup() } catch (e) { console.error(`Cleanup failed. Run with --cleanup.\n${e.message}`) }
  process.exit(130)
})

token = process.env.CLOUDFLARE_API_TOKEN
if (!token) {
  console.log(`Create a token here (permissions prefilled):\n${TOKEN_LINK}\n`)
  token = await ask('Paste token (hidden): ', true)
}
account = process.env.CLOUDFLARE_ACCOUNT_ID || await ask('Account ID (the 32 characters after dash.cloudflare.com/): ')
if (!/^[0-9a-f]{32}$/i.test(account)) { console.error('That is not an account ID.'); process.exit(1) }

let failed = false
try {
  if (!args.has('--cleanup')) {
    results.existing = {}
    for (const kind of ['locations', 'lists', 'rules']) results.existing[kind] = (await api('GET', kind) ?? []).length
    console.log('Already on this account:', results.existing)
    await testSchema()
    await testPerDevice()
    if (args.has('--list-limits')) await testListLimits()
  }
} catch (e) {
  if (!stopping) { failed = true; results.error = e.message; console.error(e.message) }
} finally {
  try { await cleanup() } catch (e) { failed = true; console.error(`Cleanup failed. Run again with --cleanup.\n${e.message}`) }
}

if (!stopping && !args.has('--cleanup')) {
  results.verdict = failed ? 'INCOMPLETE'
    : results.perDeviceRules && results.sampleRows && !results.missing.length ? 'GO'
    : results.missing?.length ? `NO-GO as designed: GraphQL lacks ${results.missing.join(', ')}`
    : 'UNCLEAR: see results.json'
  writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n')
  console.log(`\n${results.verdict}\nSaved probe/results.json (no token or account ID).`)
}
process.exitCode = failed ? 1 : 0
