import { cf, Problem } from './cloudflare.js'
import { get, set, unset, withLock } from './store.js'

const SOURCE = 'https://raw.githubusercontent.com/kidGodzilla/cloudnope/lists'
const BATCH = 10 // Each list takes two requests, and the Free plan allows 50 per run.
const DAY = 86400000
const PREFIX = 'CloudNope'

export const CHOICES = {
  balanced: { title: 'Balanced', about: 'Blocks ads and trackers, and rarely breaks anything.', credit: 'OISD Small' },
  strong: { title: 'Strong', about: 'Adds scam shops and the tracking built into phones, TVs and Windows. You may need to allow something now and then.', credit: 'OISD Small + HaGeZi' },
}

async function manifest(env, choice) {
  const saved = await get(env, 'manifest')
  if (saved?.choice === choice && Date.now() - saved.at < DAY / 4) return saved
  const res = await fetch(`${SOURCE}/${choice}/manifest.json`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    if (saved?.choice === choice) return saved
    throw new Problem('lists', "Couldn't download the blocklist. CloudNope will keep trying.")
  }
  const { count, chunks, updated } = await res.json()
  const fresh = { choice, count, chunks, updated, at: Date.now() }
  await set(env, 'manifest', fresh)
  return fresh
}

async function saveList(env, slot, listId, hash, choice) {
  const res = await fetch(`${SOURCE}/${choice}/${hash}.json`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    // The lists were republished since we read the index, so read it again next time.
    await unset(env, 'manifest')
    throw new Problem('lists', 'The blocklist just changed. Trying again.')
  }
  // Passed through as text: parsing it would use up the Free plan's CPU time.
  const name = `${PREFIX} ${String(slot + 1).padStart(3, '0')}`
  const body = `{"name":"${name}","type":"DOMAIN","items":${await res.text()}}`
  let id = listId
  if (id) {
    try { await cf(env, 'PUT', `gateway/lists/${id}`, body) } catch (e) { if (e.status !== 404) throw e; id = null }
  }
  if (!id) {
    try {
      id = (await cf(env, 'POST', 'gateway/lists', body)).id
    } catch (e) {
      if (e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500) throw e
      const left = (await cf(env, 'GET', 'gateway/lists') ?? []).find(l => l.name === name)
      if (!left) throw new Problem('full', e.message)
      id = left.id
      await cf(env, 'PUT', `gateway/lists/${id}`, body)
    }
  }
  await env.DB.prepare('INSERT INTO slots VALUES (?1, ?2, ?3) ON CONFLICT (slot) DO UPDATE SET list_id = ?2, hash = ?3')
    .bind(slot, id, hash).run()
}

const readSlots = async env => (await env.DB.prepare('SELECT * FROM slots ORDER BY slot').all()).results

// Does a small piece of work each call. The setup page and the timer both keep calling it until it's done.
export const syncLists = env => withLock(env, async () => {
  const choice = await get(env, 'choice')
  if (!choice) return { done: 0, total: 0 }
  const { chunks, count } = await manifest(env, choice)
  let slots = await readSlots(env)
  const have = new Map(slots.map(s => [s.slot, s]))
  const full = await get(env, 'full')
  const limit = full && Date.now() - full.at < DAY ? full.slots : Infinity
  const todo = chunks.map((hash, slot) => ({ hash, slot })).filter(c => have.get(c.slot)?.hash !== c.hash && (have.has(c.slot) || c.slot < limit))

  let hitLimit = false
  const batch = todo.slice(0, BATCH)
  for (let i = 0; i < batch.length && !hitLimit; i += 5) {
    const part = await Promise.allSettled(batch.slice(i, i + 5).map(c => saveList(env, c.slot, have.get(c.slot)?.list_id, c.hash, choice)))
    const errors = part.filter(p => p.status === 'rejected').map(p => p.reason)
    const other = errors.find(e => e.code !== 'full')
    if (other) throw other
    hitLimit = errors.length > 0
  }
  slots = await readSlots(env)
  if (hitLimit) {
    if (!slots.length) throw new Problem('full', 'Your Cloudflare account has no room for more Gateway lists.')
    await set(env, 'full', { slots: Math.max(...slots.map(s => s.slot)) + 1, at: Date.now() })
  } else if (full && limit === Infinity) await unset(env, 'full')

  const finished = hitLimit || todo.length <= BATCH
  if (finished) {
    const extra = slots.filter(s => s.slot >= chunks.length)
    const use = slots.filter(s => s.slot < chunks.length).map(s => s.list_id).join()
    if (await get(env, 'applied') !== use) { await applyRules(env); await set(env, 'applied', use) }
    for (const s of extra.slice(0, BATCH)) {
      await cf(env, 'DELETE', `gateway/lists/${s.list_id}`).catch(e => { if (e.status !== 404) throw e })
      await env.DB.prepare('DELETE FROM slots WHERE slot = ?').bind(s.slot).run()
    }
  }
  const done = slots.filter(s => chunks[s.slot] === s.hash).length
  return { done, total: chunks.length, domains: Math.round(count * done / chunks.length), count, finished, full: hitLimit || limit !== Infinity }
})

const quoted = list => list.map(x => JSON.stringify(x)).join(' ')

// Every rule names CloudNope's own locations, so anything else on this Gateway account is left alone.
export async function applyRules(env) {
  const [devices, custom, slots, paused, saved] = await Promise.all([
    env.DB.prepare('SELECT id FROM devices').all().then(r => r.results.map(d => d.id)),
    env.DB.prepare('SELECT * FROM custom').all().then(r => r.results),
    readSlots(env), get(env, 'paused'), get(env, 'manifest'),
  ])
  const at = ids => `dns.location in {${quoted(ids)}}`
  const own = action => {
    const parts = []
    for (const device of new Set(custom.filter(c => c.action === action).map(c => c.device))) {
      if (device && !devices.includes(device)) continue
      const domains = custom.filter(c => c.action === action && c.device === device).map(c => c.domain)
      parts.push(`(${at(device ? [device] : devices)} and any(dns.domains[*] in {${quoted(domains)}}))`)
    }
    return parts.join(' or ')
  }
  const lists = slots.filter(s => !saved || s.slot < saved.chunks.length).map(s => `any(dns.domains[*] in $${s.list_id})`)
  const blocking = !(paused > Date.now())
  const want = [
    { name: `${PREFIX}: always allow`, action: 'allow', precedence: 9101, enabled: true, traffic: devices.length && own('allow') },
    { name: `${PREFIX}: always block`, action: 'block', precedence: 9102, enabled: blocking, traffic: devices.length && own('block') },
    { name: `${PREFIX}: ads and trackers`, action: 'block', precedence: 9103, enabled: blocking, traffic: devices.length && lists.length && `${at(devices)} and (${lists.join(' or ')})` },
  ]
  const existing = await cf(env, 'GET', 'gateway/rules') ?? []
  for (const { traffic, ...rule } of want) {
    const old = existing.find(r => r.name === rule.name)
    const body = { ...rule, traffic, filters: ['dns'], description: 'Managed by CloudNope' }
    if (!traffic) { if (old) await cf(env, 'DELETE', `gateway/rules/${old.id}`) }
    else if (old) await cf(env, 'PUT', `gateway/rules/${old.id}`, body)
    else await cf(env, 'POST', 'gateway/rules', body)
  }
}

export async function pause(env, minutes) {
  await set(env, 'paused', minutes ? Date.now() + minutes * 60000 : 0)
  await applyRules(env)
}

export async function resumeIfDue(env) {
  const until = await get(env, 'paused')
  if (until && until <= Date.now()) { await applyRules(env); await set(env, 'paused', 0) }
}

export async function addDevice(env, { name, kind, ip }) {
  const taken = new Set((await cf(env, 'GET', 'gateway/locations') ?? []).map(l => l.name))
  let location = `${PREFIX} ${name}`
  for (let n = 2; taken.has(location); n++) location = `${PREFIX} ${name} ${n}`
  const router = kind === 'router'
  const made = await cf(env, 'POST', 'gateway/locations', {
    name: location, client_default: false, ecs_support: false,
    ...(router && { networks: [{ network: `${ip}/32` }] }),
    endpoints: { doh: { enabled: true }, dot: { enabled: true }, ipv4: { enabled: router }, ipv6: { enabled: false } },
  })
  const device = {
    id: made.id, name, location, kind, host: `${made.doh_subdomain}.cloudflare-gateway.com`,
    ipv4: router ? [made.ipv4_destination, made.ipv4_destination_backup].filter(Boolean).join(', ') : null, created: Date.now(),
  }
  await env.DB.prepare('INSERT INTO devices (id, name, location, kind, host, ipv4, created) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(...Object.values(device)).run()
  await applyRules(env)
  return device
}

export async function removeDevice(env, id) {
  const device = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first()
  if (!device) return
  await env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(id).run()
  try {
    await applyRules(env)
    await cf(env, 'DELETE', `gateway/locations/${id}`).catch(e => { if (e.status !== 404) throw e })
  } catch (e) {
    await env.DB.prepare('INSERT OR IGNORE INTO devices VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(...Object.values(device)).run()
    throw e
  }
  await env.DB.prepare('DELETE FROM custom WHERE device = ?').bind(id).run()
}

// Also finds anything left behind by an earlier install. Works in pieces, like syncLists.
export const uninstall = env => withLock(env, async () => {
  await unset(env, 'choice')
  let budget = 30, left = 0
  const devices = new Set((await env.DB.prepare('SELECT id FROM devices').all()).results.map(d => d.id))
  const ours = { rules: r => r.name.startsWith(`${PREFIX}: `), lists: l => /^CloudNope \d{3}$/.test(l.name), locations: l => devices.has(l.id) }
  for (const kind of ['rules', 'lists', 'locations']) {
    const found = (await cf(env, 'GET', `gateway/${kind}`) ?? []).filter(ours[kind])
    for (const item of found.slice(0, budget)) await cf(env, 'DELETE', `gateway/${kind}/${item.id}`)
    left += Math.max(0, found.length - budget)
    budget = Math.max(0, budget - found.length)
    if (left) return { left }
  }
  await env.DB.batch(['devices', 'slots', 'custom', 'log', 'hours'].map(t => env.DB.prepare(`DELETE FROM ${t}`)))
  await env.DB.prepare("DELETE FROM settings WHERE key NOT IN ('access', 'account', 'lock')").run()
  return { left: 0 }
})
