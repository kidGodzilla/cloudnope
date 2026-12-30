import { graphql, Problem } from './cloudflare.js'
import { get, set } from './store.js'

const DATASET = 'gatewayResolverQueriesAdaptiveGroups'
const MIN = 60000, DAY = 1440
const KEEP_DAYS = 30
const BLOCKED = new Set(['3', '6', '9'])
export const isBlocked = decision => BLOCKED.has(String(decision)) || /^block/i.test(String(decision))

// Cloudflare offers different fields and limits per plan, so ask instead of assuming.
async function discover(env) {
  const saved = await get(env, 'fields')
  if (saved && Date.now() - saved.at < 7 * DAY * MIN) return saved
  const data = await graphql(env, `query($a: string!) { viewer { accounts(filter: { accountTag: $a }) { settings { ${DATASET} {
    enabled availableFields maxPageSize notOlderThan maxDuration } } } } }`)
  const s = data?.settings?.[DATASET]
  if (!s?.enabled) throw new Problem('logs', "Cloudflare doesn't offer query logs on this account. Blocking still works.")
  const has = new Set((s.availableFields ?? []).map(f => f.replace(/^dimensions[_.{]?/, '').replace(/}$/, '')))
  const pick = (...names) => names.find(n => has.has(n))
  const fields = {
    at: Date.now(), page: Math.min(s.maxPageSize || 2000, 2000), oldest: s.notOlderThan || 86400, span: s.maxDuration || 86400,
    domain: pick('queryName', 'queryNameReversed'), location: pick('locationName', 'location', 'locationId'),
    decision: pick('resolverDecision'), policy: pick('policyName'), time: pick('datetimeMinute', 'datetimeFiveMinutes', 'datetime'),
  }
  const missing = ['domain', 'location', 'decision', 'time'].filter(k => !fields[k])
  if (missing.length) throw new Problem('logs', `Cloudflare's logs don't include: ${missing.join(', ')}. Blocking still works.`)
  await set(env, 'fields', fields)
  return fields
}

// Copies new queries into D1. Re-reads the last 15 minutes, because some arrive late.
export async function ingest(env) {
  const { results: devices } = await env.DB.prepare('SELECT * FROM devices').all()
  if (!devices.length) return
  const f = await discover(env)
  const now = Date.now()
  const state = await get(env, 'ingest') ?? { upTo: Math.min(...devices.map(d => d.created)), span: 3600000 }
  const from = Math.floor(Math.max(state.upTo - 15 * MIN, now - Math.min(f.oldest * 1000, DAY * MIN) + MIN) / MIN) * MIN
  const to = Math.min(from + 15 * MIN + Math.min(state.span, f.span * 1000 - 15 * MIN), now)
  const dims = [f.domain, f.location, f.decision, f.policy, f.time].filter(Boolean)
  const data = await graphql(env, `query($a: string!, $s: Time!, $e: Time!) { viewer { accounts(filter: { accountTag: $a }) { ${DATASET}(
    limit: ${f.page}, filter: { datetime_geq: $s, datetime_lt: $e }) { count dimensions { ${dims.join(' ')} } } } } }`,
    { s: new Date(from).toISOString(), e: new Date(to).toISOString() })
  const rows = data?.[DATASET] ?? []
  if (rows.length >= f.page && state.span > MIN) {
    // Too busy to fit in one page, so take a shorter slice next time.
    await set(env, 'ingest', { ...state, span: Math.max(MIN, state.span / 4) })
    if (to - from > 16 * MIN) return
  }

  const byPlace = new Map(devices.flatMap(d => [[d.location, d], [d.id, d]]))
  const merged = new Map(), seen = new Map()
  for (const { count, dimensions: d } of rows) {
    const device = byPlace.get(d[f.location])
    if (!device) continue
    let domain = String(d[f.domain] ?? '').toLowerCase().replace(/^\.|\.$/g, '')
    if (f.domain === 'queryNameReversed') domain = domain.split('.').reverse().join('.')
    const minute = Math.floor(Date.parse(d[f.time]) / MIN)
    if (!domain || !minute) continue
    const row = [minute, device.id, domain, isBlocked(d[f.decision]) ? 1 : 0, (f.policy && d[f.policy]) || '']
    const key = row.join('|')
    merged.set(key, [...row, (merged.get(key)?.[5] ?? 0) + count])
    seen.set(device.id, Math.max(seen.get(device.id) ?? 0, minute))
  }
  const firstHour = Math.floor(from / MIN / 60)
  await env.DB.batch([
    // Unchanged rows are skipped, which saves most of the Free plan's daily writes.
    env.DB.prepare(`INSERT INTO log SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
      json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]') FROM json_each(?) WHERE true
      ON CONFLICT DO UPDATE SET count = excluded.count WHERE count <> excluded.count`).bind(JSON.stringify([...merged.values()])),
    env.DB.prepare(`INSERT INTO hours SELECT minute / 60, device, blocked, SUM(count) FROM log WHERE minute >= ? GROUP BY 1, 2, 3
      ON CONFLICT DO UPDATE SET count = excluded.count WHERE count <> excluded.count`).bind(firstHour * 60),
    ...[...seen].map(([id, minute]) => env.DB.prepare('UPDATE devices SET last_seen = ?1 WHERE id = ?2 AND COALESCE(last_seen, 0) < ?1').bind(minute * MIN, id)),
  ])
  const span = rows.length >= f.page ? Math.max(MIN, state.span / 4) : Math.min(3600000, state.span * 2)
  await set(env, 'ingest', { upTo: to, span })
  await set(env, 'ingestedAt', now)
}

export const prune = env => env.DB.batch([
  env.DB.prepare('DELETE FROM log WHERE minute < ?').bind(Math.floor(Date.now() / MIN) - KEEP_DAYS * DAY),
  env.DB.prepare('DELETE FROM hours WHERE hour < ?').bind(Math.floor(Date.now() / MIN / 60) - 365 * 24),
])

export async function summary(env) {
  const now = Date.now(), hour = Math.floor(now / 3600000)
  const { results: hours } = await env.DB.prepare('SELECT * FROM hours WHERE hour > ? ORDER BY hour').bind(hour - 24).all()
  // Reads a whole day of rows, so it is reused for 30 minutes.
  let top = await get(env, 'top')
  const latest = await get(env, 'ingestedAt')
  if (latest && (!top || now - top.at > 30 * MIN || (!top.rows.length && latest > top.at))) {
    const { results: rows } = await env.DB.prepare(`SELECT domain, SUM(count) AS count FROM log WHERE minute > ? AND blocked = 1
      GROUP BY domain ORDER BY count DESC LIMIT 8`).bind(Math.floor(now / MIN) - DAY).all()
    top = { at: now, rows }
    await set(env, 'top', top)
  }
  return { hour, hours, top: top?.rows ?? [] }
}

export async function readLog(env, params) {
  const where = [], bind = []
  const add = (sql, ...values) => { where.push(sql); bind.push(...values) }
  const before = Number(params.get('before'))
  if (before) add('minute < ?', before)
  if (params.get('device')) add('device = ?', params.get('device'))
  if (params.get('show') === 'blocked') add('blocked = 1')
  if (params.get('show') === 'allowed') add('blocked = 0')
  const q = (params.get('q') ?? '').trim().toLowerCase().slice(0, 100)
  if (q) {
    // Searching reads every row, so it stays within the last 7 days.
    add('minute > ?', Math.floor(Date.now() / MIN) - 7 * DAY)
    add("domain LIKE ? ESCAPE '\\'", `%${q.replace(/[\\%_]/g, '\\$&')}%`)
  }
  const { results } = await env.DB.prepare(`SELECT * FROM log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY minute DESC LIMIT 100`).bind(...bind).all()
  return results
}
