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

const listName = slot => `${PREFIX} ${String(slot + 1).padStart(3, '0')}`
const LIST = /^CloudNope (\d{3})$/

// Two installs on one account would keep undoing each other's work. Each one signs its rules,
// and stops when it finds someone else's.
async function installId(env) {
  const saved = await get(env, 'install')
  if (saved) return saved
  await env.DB.prepare("INSERT OR IGNORE INTO settings VALUES ('install', ?)").bind(JSON.stringify(crypto.randomUUID().slice(0, 8))).run()
  return get(env, 'install')
}
const signature = id => `Managed by CloudNope (${id})`

async function ourRules(env) {
  const rules = (await cf(env, 'GET', 'gateway/rules') ?? []).filter(r => r.name?.startsWith(`${PREFIX}: `))
  const mine = signature(await installId(env))
  if (rules.some(r => r.description !== mine)) {
    throw new Problem('other', 'Another CloudNope manages this Cloudflare account, so this one has stopped making changes.')
  }
  return rules
}

async function saveList(env, slot, listId, hash, choice) {
  const res = await fetch(`${SOURCE}/${choice}/${hash}.json`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    // The lists were republished since we read the index, so read it again next time.
    await unset(env, 'manifest')
    throw new Problem('lists', 'The blocklist just changed. Trying again.')
  }
  // Passed through as text: parsing it would use up the Free plan's CPU time.
  const body = `{"name":"${listName(slot)}","type":"DOMAIN","items":${await res.text()}}`
  let id = listId
  if (id) {
    try { await cf(env, 'PUT', `gateway/lists/${id}`, body) } catch (e) { if (e.status !== 404) throw e; id = null }
  }
  if (!id) {
    try {
      id = (await cf(env, 'POST', 'gateway/lists', body)).id
    } catch (e) {
      if (e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500) throw e
      throw new Problem('full', e.message)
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
  if (batch.length) await ourRules(env)
  // Reuse lists left by an interrupted run or an earlier install.
  const known = new Map(slots.map(s => [s.slot, s.list_id]))
  if (batch.some(c => !known.has(c.slot))) {
    for (const l of await cf(env, 'GET', 'gateway/lists') ?? []) {
      const slot = Number(l.name?.match(LIST)?.[1]) - 1
      if (slot >= 0 && !known.has(slot)) known.set(slot, l.id)
    }
  }
  for (let i = 0; i < batch.length && !hitLimit; i += 5) {
    const part = await Promise.allSettled(batch.slice(i, i + 5).map(c => saveList(env, c.slot, known.get(c.slot), c.hash, choice)))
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

// Cloudflare's own threat categories: botnets, cryptomining, malware, phishing and scams.
// https://developers.cloudflare.com/cloudflare-one/traffic-controls/domain-categories/#category-and-subcategory-ids
// Changing these reaches existing installs by itself.
const DANGER = '80 83 117 131 191'
// https://www.cloudflare.com/plans/zero-trust-services/
const FREE_PLACES = 3
const DANGER_RULE = `${PREFIX}: dangerous sites`

// True when Cloudflare says no, rather than being busy or not accepting the token.
const refused = e => /access to this feature/i.test(e.message)
  || (e.status >= 400 && e.status < 500 && ![401, 404, 408, 409, 425, 429].includes(e.status) && !/authentic|authoriz/i.test(e.message))

export function dangerState({ danger, dangerDone, dangerRefused }) {
  const no = danger !== false && dangerRefused?.for === DANGER ? dangerRefused.message : null
  return { on: danger !== false && !no, refused: no, waiting: dangerDone !== DANGER }
}

// True after an update, or when Cloudflare was too busy to answer last time.
export const dangerDue = async env => await get(env, 'dangerDone') !== DANGER && !!await get(env, 'choice')

export async function setDanger(env, on) {
  const [before, no] = [await get(env, 'danger'), await get(env, 'dangerRefused')]
  await set(env, 'danger', on)
  await unset(env, 'dangerRefused')
  try { await applyRules(env) } catch (e) {
    await set(env, 'danger', before ?? true)
    if (no) await set(env, 'dangerRefused', no)
    throw e
  }
}

// Not every account may have this, so a failure here never stops the other rules.
async function applyDanger(env, existing, body) {
  const [old, ...extra] = existing.filter(r => r.name === DANGER_RULE)
  const drop = r => cf(env, 'DELETE', `gateway/rules/${r.id}`).catch(e => { if (e.status !== 404) throw e })
  try {
    for (const r of extra) await drop(r)
    if (body.traffic) {
      try {
        if (old) await cf(env, 'PUT', `gateway/rules/${old.id}`, body)
        else await cf(env, 'POST', 'gateway/rules', body)
      } catch (e) {
        if (!refused(e)) throw e
        await set(env, 'dangerRefused', { for: DANGER, message: e.message })
        if (old) await drop(old)
      }
    } else if (old) await drop(old)
    await set(env, 'dangerDone', DANGER)
  } catch {
    // The timer tries again.
    await unset(env, 'dangerDone')
  }
}

const quoted = list => list.map(x => JSON.stringify(x)).join(' ')

// Every rule names CloudNope's own locations, so anything else on this Gateway account is left alone.
export async function applyRules(env) {
  const [devices, custom, slots, paused, saved, danger, no] = await Promise.all([
    env.DB.prepare('SELECT id FROM devices').all().then(r => r.results.map(d => d.id)),
    env.DB.prepare('SELECT * FROM custom').all().then(r => r.results),
    readSlots(env), get(env, 'paused'), get(env, 'manifest'), get(env, 'danger'), get(env, 'dangerRefused'),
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
    { name: `${PREFIX}: ads and trackers`, action: 'block', precedence: 9104, enabled: blocking, traffic: devices.length && lists.length && `${at(devices)} and (${lists.join(' or ')})` },
  ]
  const existing = await ourRules(env), description = signature(await installId(env))
  for (const { traffic, ...rule } of want) {
    const old = existing.find(r => r.name === rule.name)
    const body = { ...rule, traffic, filters: ['dns'], description }
    if (!traffic) { if (old) await cf(env, 'DELETE', `gateway/rules/${old.id}`) }
    else if (old) await cf(env, 'PUT', `gateway/rules/${old.id}`, body)
    else await cf(env, 'POST', 'gateway/rules', body)
  }
  // Last, because older versions kept the ads rule at 9103.
  await applyDanger(env, existing, {
    name: DANGER_RULE, action: 'block', precedence: 9103, enabled: blocking, filters: ['dns'], description,
    traffic: devices.length && danger !== false && no?.for !== DANGER && `${at(devices)} and any(dns.security_category[*] in {${DANGER}})`,
    // Otherwise a match on where the domain points could beat "always allow".
    rule_settings: { ignore_cname_category_matches: true },
  })
}

export async function pause(env, minutes) {
  const before = await get(env, 'paused') ?? 0
  await set(env, 'paused', minutes ? Date.now() + minutes * 60000 : 0)
  try { await applyRules(env) } catch (e) { await set(env, 'paused', before); throw e }
}

export async function resumeIfDue(env) {
  const until = await get(env, 'paused')
  if (until && until <= Date.now()) { await applyRules(env); await set(env, 'paused', 0) }
}

const place = ({ location, kind, home_ip: ip }) => {
  const router = kind === 'router'
  return {
    name: location, client_default: false, ecs_support: false,
    networks: router && ip ? [{ network: `${ip}/32` }] : [],
    // A router's IPv6 address belongs to it alone, so it keeps working when the home's own address changes.
    endpoints: { doh: { enabled: true }, dot: { enabled: true }, ipv4: { enabled: !!(router && ip) }, ipv6: { enabled: router } },
  }
}

const COLUMNS = ['id', 'name', 'location', 'kind', 'host', 'ipv4', 'ipv6', 'home_ip', 'request', 'created', 'last_seen']
const save = (env, device) => env.DB.prepare(`INSERT OR REPLACE INTO devices (${COLUMNS.join()}) VALUES (${COLUMNS.map(() => '?').join()})`)
  .bind(...COLUMNS.map(c => device[c] ?? null)).run()

// What Cloudflare tells us about a location, as a device.
const describe = l => ({
  id: l.id, location: l.name, host: `${l.doh_subdomain}.cloudflare-gateway.com`, ipv6: l.endpoints?.ipv6?.enabled ? l.ip : null,
  ipv4: l.endpoints?.ipv4?.enabled ? [l.ipv4_destination, l.ipv4_destination_backup].filter(Boolean).join(', ') : null,
  home_ip: l.networks?.[0]?.network?.replace('/32', '') ?? null,
})

export async function addDevice(env, { name, kind, ip, request }) {
  const devices = (await env.DB.prepare('SELECT * FROM devices').all()).results
  const again = request && devices.find(d => d.request === request)
  if (!again) {
    const places = await cf(env, 'GET', 'gateway/locations') ?? []
    const used = new Set(devices.map(d => d.location))
    let location = `${PREFIX} ${name}`
    for (let n = 2; used.has(location); n++) location = `${PREFIX} ${name} ${n}`
    let body = place({ location, kind, home_ip: ip })
    // One we made but never saved, because the connection dropped.
    const left = places.find(l => l.name === location)
    const make = () => left ? cf(env, 'PUT', `gateway/locations/${left.id}`, body) : cf(env, 'POST', 'gateway/locations', body)
    let made
    try { made = await make() } catch (e) {
      // A home address can be refused for its own reasons, so that one is tried again below.
      const noAccess = /access to this feature/i.test(e.message)
      if (!left && places.length >= FREE_PLACES && (noAccess || (!ip && refused(e)))) throw new Problem('full', e.message, e.status)
      if (noAccess) throw new Problem('plan', e.message, e.status)
      // Cloudflare may refuse a home address it can't verify. The router's own addresses work without it.
      if (!ip || e.status < 400 || e.status >= 500 || [401, 403, 429].includes(e.status)) throw e
      body = place({ location, kind })
      made = await make()
    }
    if (devices.length) await unset(env, 'needsPlan')
    await save(env, { ...describe({ ...body, ...made }), name, kind, request, created: Date.now() })
  }
  await applyRules(env)
  return env.DB.prepare('SELECT * FROM devices WHERE request IS ?1 ORDER BY created DESC LIMIT 1').bind(request ?? null).first()
}

export async function moveHome(env, device, ip) {
  if (device.home_ip === ip) return
  const next = { ...device, home_ip: ip }
  const body = place(next)
  const made = await cf(env, 'PUT', `gateway/locations/${device.id}`, body)
  await save(env, { ...next, ipv4: describe({ ...body, ...made }).ipv4 ?? device.ipv4 })
}

export async function removeDevice(env, id) {
  const device = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first()
  if (!device) return
  await env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(id).run()
  try {
    await applyRules(env)
    await cf(env, 'DELETE', `gateway/locations/${id}`).catch(e => { if (e.status !== 404) throw e })
  } catch (e) {
    await save(env, device)
    throw e
  }
  await env.DB.prepare('DELETE FROM custom WHERE device = ?').bind(id).run()
}

// Looks for an earlier install, so its devices don't quietly lose their blocking.
export async function findEarlier(env) {
  const [rules, places] = await Promise.all([cf(env, 'GET', 'gateway/rules'), cf(env, 'GET', 'gateway/locations')])
  const devices = (places ?? []).filter(l => l.name?.startsWith(`${PREFIX} `)).map(l => l.name.slice(PREFIX.length + 1))
  return devices.length || rules?.some(r => r.name?.startsWith(`${PREFIX}: `)) ? { devices } : null
}

export async function takeOver(env) {
  const [rules, places, lists] = await Promise.all(['rules', 'locations', 'lists'].map(k => cf(env, 'GET', `gateway/${k}`)))
  for (const l of (places ?? []).filter(l => l.name?.startsWith(`${PREFIX} `))) {
    if (await env.DB.prepare('SELECT 1 FROM devices WHERE id = ?').bind(l.id).first()) continue
    const router = l.endpoints?.ipv4?.enabled || l.endpoints?.ipv6?.enabled
    await save(env, { ...describe(l), name: l.name.slice(PREFIX.length + 1), kind: router ? 'router' : 'person', created: Date.now() })
  }
  // Keep the old lists blocking until the new ones are in.
  const old = (lists ?? []).filter(l => LIST.test(l.name))
  if (old.length) {
    await env.DB.batch(old.map(l => env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?, '')").bind(Number(l.name.match(LIST)[1]) - 1, l.id)))
  }
  const description = signature(await installId(env))
  for (const { id, name, action, precedence, enabled, filters, traffic } of (rules ?? []).filter(r => r.name?.startsWith(`${PREFIX}: `))) {
    // applyRules makes this one again, if Cloudflare allows it.
    if (name === DANGER_RULE) await cf(env, 'DELETE', `gateway/rules/${id}`)
    else await cf(env, 'PUT', `gateway/rules/${id}`, { name, action, precedence, enabled, filters, traffic, description })
  }
  await applyRules(env)
}

// Works in pieces, like syncLists.
export const uninstall = env => withLock(env, async () => {
  await ourRules(env)
  await unset(env, 'choice')
  let budget = 30, left = 0
  const devices = new Set((await env.DB.prepare('SELECT id FROM devices').all()).results.map(d => d.id))
  const ours = { rules: r => r.name.startsWith(`${PREFIX}: `), lists: l => LIST.test(l.name), locations: l => devices.has(l.id) }
  for (const kind of ['rules', 'lists', 'locations']) {
    const found = (await cf(env, 'GET', `gateway/${kind}`) ?? []).filter(ours[kind])
    for (const item of found.slice(0, budget)) await cf(env, 'DELETE', `gateway/${kind}/${item.id}`)
    left += Math.max(0, found.length - budget)
    budget = Math.max(0, budget - found.length)
    if (left) return { left }
  }
  await env.DB.batch(['devices', 'slots', 'custom', 'log', 'hours'].map(t => env.DB.prepare(`DELETE FROM ${t}`)))
  await env.DB.prepare("DELETE FROM settings WHERE key NOT IN ('access', 'account', 'lock', 'install')").run()
  return { left: 0 }
})
