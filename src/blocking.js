import { cf, Problem } from './cloudflare.js'
import { get, getAll, set, unset, withLock } from './store.js'

const SOURCE = 'https://raw.githubusercontent.com/kidGodzilla/cloudnope/lists'
const BATCH = 10 // Each list takes two requests, and the Free plan allows 50 per run.
const DAY = 86400000
const PREFIX = 'CloudNope'
// What a Free account can hold, including lists that aren't ours.
const FREE_LISTS = 100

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
const extraName = (extra, piece) => `${PREFIX} extra ${extra} ${piece + 1}`
const EXTRA = /^CloudNope extra ([a-z0-9-]+) (\d+)$/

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

// Loads one published piece into one Gateway list, and gives that list's ID.
async function saveList(env, { path, name, listId, index }) {
  const res = await fetch(`${SOURCE}/${path}.json`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    // The lists were republished since we read the index, so read it again next time.
    await unset(env, index)
    throw new Problem('lists', 'The blocklist just changed. Trying again.')
  }
  // Passed through as text: parsing it would use up the Free plan's CPU time.
  const body = `{"name":"${name}","type":"DOMAIN","items":${await res.text()}}`
  if (listId) {
    try { await cf(env, 'PUT', `gateway/lists/${listId}`, body); return listId } catch (e) { if (e.status !== 404) throw e }
  }
  try {
    return (await cf(env, 'POST', 'gateway/lists', body)).id
  } catch (e) {
    if (e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500) throw e
    throw new Problem('full', e.message)
  }
}

async function saveSlot(env, slot, listId, hash, choice) {
  const id = await saveList(env, { path: `${choice}/${hash}`, name: listName(slot), listId, index: 'manifest' })
  await env.DB.prepare('INSERT INTO slots VALUES (?1, ?2, ?3) ON CONFLICT (slot) DO UPDATE SET list_id = ?2, hash = ?3')
    .bind(slot, id, hash).run()
}

const readSlots = async env => (await env.DB.prepare('SELECT * FROM slots ORDER BY slot').all()).results
const readExtras = async env => (await env.DB.prepare('SELECT * FROM extras ORDER BY extra, piece').all()).results
const dropList = (env, id) => cf(env, 'DELETE', `gateway/lists/${id}`).catch(e => { if (e.status !== 404) throw e })

// Does a small piece of work each call. The setup page and the timer both keep calling it until it's done.
export const syncLists = env => withLock(env, async () => {
  const choice = await get(env, 'choice')
  if (!choice) return { done: 0, total: 0 }
  const { chunks, count } = await manifest(env, choice)
  let slots = await readSlots(env)
  const progress = () => {
    const done = slots.filter(s => chunks[s.slot] === s.hash).length
    return { done, total: chunks.length, domains: Math.round(count * done / chunks.length), count }
  }
  if (await makeRoom(env)) return { ...progress(), finished: false, full: false }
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
    const part = await Promise.allSettled(batch.slice(i, i + 5).map(c => saveSlot(env, c.slot, known.get(c.slot), c.hash, choice)))
    const errors = part.filter(p => p.status === 'rejected').map(p => p.reason)
    const other = errors.find(e => e.code !== 'full')
    if (other) throw other
    hitLimit = errors.length > 0
  }
  slots = await readSlots(env)
  if (hitLimit && (await readExtras(env)).length) {
    // The base list comes first, so extras give up their lists. That takes a run of its own.
    await set(env, 'makeRoom', Math.max(1, chunks.length - slots.filter(s => s.slot < chunks.length).length))
    return { ...progress(), finished: false, full: false }
  }
  if (hitLimit) {
    if (!slots.length) throw new Problem('full', 'Your Cloudflare account has no room for more Gateway lists.')
    await set(env, 'full', { slots: Math.max(...slots.map(s => s.slot)) + 1, at: Date.now() })
  } else if (full && limit === Infinity) await unset(env, 'full')

  const finished = hitLimit || todo.length <= BATCH, surplus = slots.filter(s => s.slot >= chunks.length)
  if (finished) {
    const use = slots.filter(s => s.slot < chunks.length).map(s => s.list_id).join()
    if (await get(env, 'applied') !== use) { await applyRules(env); await set(env, 'applied', use) }
    for (const s of surplus.slice(0, BATCH)) {
      await dropList(env, s.list_id)
      await env.DB.prepare('DELETE FROM slots WHERE slot = ?').bind(s.slot).run()
    }
  }
  // Extras wait until the base list has nothing left to do, which also keeps each run small.
  const settled = finished && (batch.length || surplus.length ? !await extrasDue(env) : await syncExtras(env, choice, progress().done === chunks.length))
  return { ...progress(), finished: settled, full: hitLimit || limit !== Infinity }
})

/* Extras: optional lists on top of the base list. blocklists.json says which exist. */

export const extrasOn = settings => Object.keys(settings).filter(k => k.startsWith('extra:')).map(k => k.slice(6))

// The build already left out what each base list blocks, so there's one version per base list.
async function extrasIndex(env, choice, saved) {
  if (saved?.choice === choice && Date.now() - saved.at < DAY / 4) return saved
  const old = saved?.choice === choice ? saved : null
  const res = await fetch(`${SOURCE}/extras/manifest.json`, { signal: AbortSignal.timeout(15000) }).catch(() => null)
  if (!res?.ok) return old
  const { lists, skipped } = await res.json()
  const fresh = {
    choice, at: Date.now(), skipped: skipped ?? [],
    lists: lists.filter(l => /^[a-z0-9-]+$/.test(l.id) && l.sets[choice]).map(({ id, title, about, sets }) => ({ id, title, about, ...sets[choice] })),
  }
  await set(env, 'extrasIndex', fresh)
  return fresh
}

// Which lists should be blocking: still switched on, and still part of the published version.
function liveExtras(rows, on, index) {
  return rows.filter(({ extra, piece, hash }) => {
    if (hash === 'out' || !on.includes(extra)) return false
    const list = index?.lists.find(l => l.id === extra)
    // Without a published version to compare with, keep what's there.
    return list ? piece < list.chunks.length : !index || index.skipped.includes(extra)
  })
}

const extrasDue = async env => !!await env.DB.prepare(
  "SELECT 1 FROM settings WHERE key LIKE 'extra:%' UNION ALL SELECT 1 FROM extras LIMIT 1").first()

async function removeExtras(env, rows) {
  for (const r of rows) {
    await dropList(env, r.list_id)
    await env.DB.prepare('DELETE FROM extras WHERE extra = ? AND piece = ?').bind(r.extra, r.piece).run()
  }
}

async function makeRoom(env) {
  const need = await get(env, 'makeRoom')
  if (!need) return false
  const rows = await readExtras(env)
  // Finish what an interrupted run started before picking more.
  const out = [...rows.filter(r => r.hash === 'out'), ...rows.filter(r => r.hash !== 'out').reverse()].slice(0, Math.min(need, BATCH))
  if (out.length) {
    await ourRules(env)
    await env.DB.batch(out.map(r => env.DB.prepare("UPDATE extras SET hash = 'out' WHERE extra = ? AND piece = ?").bind(r.extra, r.piece)))
    // Cloudflare won't delete a list that a rule still uses.
    await applyRules(env)
    await removeExtras(env, out)
  }
  await unset(env, 'makeRoom')
  return true
}

// Gives true once there's nothing left to do.
async function syncExtras(env, choice, baseDone) {
  let rows = await readExtras(env)
  const settings = await getAll(env), on = extrasOn(settings)
  if (!on.length && !rows.length) return true
  const index = await extrasIndex(env, choice, settings.extrasIndex)
  const has = (extra, piece) => rows.find(r => r.extra === extra && r.piece === piece && r.hash !== 'out')
  const tryNew = baseDone && !(Date.now() - settings.extrasFull < DAY)
  const todo = (index?.lists ?? []).filter(l => on.includes(l.id))
    .flatMap(l => l.chunks.map((hash, piece) => ({ extra: l.id, piece, hash, row: has(l.id, piece) })))
    .filter(c => c.row?.hash !== c.hash && (c.row || tryNew))

  const batch = todo.slice(0, BATCH / 2)
  let hitLimit = false
  if (batch.length) {
    await ourRules(env)
    // Reuse lists left by an interrupted run.
    const known = new Map()
    if (batch.some(c => !c.row)) for (const l of await cf(env, 'GET', 'gateway/lists') ?? []) known.set(l.name, l.id)
    const part = await Promise.allSettled(batch.map(async ({ extra, piece, hash, row }) => {
      const name = extraName(extra, piece)
      const id = await saveList(env, { path: `extras/${extra}/${hash}`, name, listId: row?.list_id ?? known.get(name), index: 'extrasIndex' })
      await env.DB.prepare('INSERT INTO extras VALUES (?1, ?2, ?3, ?4) ON CONFLICT (extra, piece) DO UPDATE SET list_id = ?3, hash = ?4')
        .bind(extra, piece, id, hash).run()
    }))
    const errors = part.filter(p => p.status === 'rejected').map(p => p.reason)
    const other = errors.find(e => e.code !== 'full')
    if (other) throw other
    hitLimit = errors.length > 0
    if (hitLimit) await set(env, 'extrasFull', Date.now())
    rows = await readExtras(env)
  }
  // The next run goes on with updating what's already in.
  if (hitLimit || todo.length > batch.length) return false

  const live = liveExtras(rows, on, index), use = live.map(r => r.list_id).join()
  if ((settings.extrasApplied ?? '') !== use) { await applyRules(env); await set(env, 'extrasApplied', use) }
  const gone = rows.filter(r => !live.includes(r))
  if (batch.length) return !gone.length
  await removeExtras(env, gone.slice(0, BATCH))
  return gone.length <= BATCH
}

export async function setExtra(env, id, on) {
  const settings = await getAll(env)
  if (on) {
    const index = await extrasIndex(env, settings.choice, settings.extrasIndex)
    if (!settings.choice || !index?.lists.some(l => l.id === id)) throw new Problem('input', 'That list no longer exists.')
  }
  // One setting per list, so two quick taps can't undo each other.
  const key = `extra:${id}`, put = yes => yes ? set(env, key, true) : unset(env, key)
  await put(on)
  await unset(env, 'extrasFull')
  // Off is instant. syncLists deletes the lists afterwards.
  if (!on && (await readExtras(env)).some(r => r.extra === id)) {
    try { await applyRules(env) } catch (e) { await put(settings[key]); throw e }
    await unset(env, 'extrasApplied')
  }
}

export async function readExtrasState(env) {
  const { choice, manifest: base, ...settings } = await getAll(env)
  if (!choice) return { lists: [], room: null, full: false }
  const [index, rows, slots, all] = await Promise.all([
    extrasIndex(env, choice, settings.extrasIndex), readExtras(env), readSlots(env), cf(env, 'GET', 'gateway/lists').catch(() => null),
  ])
  const on = extrasOn(settings)
  const lists = (index?.lists ?? []).map(({ id, title, about, count, chunks }) => {
    const loaded = rows.filter(r => r.extra === id && r.hash === chunks[r.piece]).length
    const mine = on.includes(id)
    return { id, title, about, count, on: mine, lists: chunks.length, loaded, domains: chunks.length ? Math.round(count * loaded / chunks.length) : 0 }
  })
  // Lists the base still has to add are spoken for, and so are those of extras still loading.
  const baseLeft = base?.choice === choice ? base.chunks.filter((_, slot) => !slots.some(s => s.slot === slot)).length : 0
  const loading = lists.filter(l => l.on).reduce((sum, l) => sum + l.lists - l.loaded, 0)
  const full = Date.now() - settings.extrasFull < DAY || (baseLeft > 0 && Date.now() - settings.full?.at < DAY)
  const free = all && (full ? 0 : Math.max(0, FREE_LISTS - all.length - baseLeft - loading))
  return { lists, room: free, full }
}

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

// A pause is a rule that lets everything through and that Cloudflare itself ends on time,
// so blocking comes back even if this Worker is down by then.
const PAUSE_RULE = `${PREFIX}: pause`

const quoted = list => list.map(x => JSON.stringify(x)).join(' ')

// Every rule names CloudNope's own locations, so anything else on this Gateway account is left alone.
export async function applyRules(env) {
  const [devices, custom, slots, extraRows, settings] = await Promise.all([
    env.DB.prepare('SELECT id FROM devices').all().then(r => r.results.map(d => d.id)),
    env.DB.prepare('SELECT * FROM custom').all().then(r => r.results),
    readSlots(env), readExtras(env), getAll(env),
  ])
  const { paused, manifest: saved, danger, dangerRefused: no } = settings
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
  const extras = liveExtras(extraRows, extrasOn(settings), settings.extrasIndex).map(r => `any(dns.domains[*] in $${r.list_id})`)
  const pausing = paused > Date.now() && devices.length > 0
  const want = blocking => [
    { name: `${PREFIX}: always allow`, action: 'allow', precedence: 9101, enabled: true, traffic: devices.length && own('allow') },
    { name: `${PREFIX}: always block`, action: 'block', precedence: 9102, enabled: blocking, traffic: devices.length && own('block') },
    { name: `${PREFIX}: ads and trackers`, action: 'block', precedence: 9104, enabled: blocking, traffic: devices.length && lists.length && `${at(devices)} and (${lists.join(' or ')})` },
    { name: `${PREFIX}: extras`, action: 'block', precedence: 9105, enabled: blocking, traffic: devices.length && extras.length && `${at(devices)} and (${extras.join(' or ')})` },
  ]
  const existing = await ourRules(env), description = signature(await installId(env))
  const put = async ({ traffic, ...rule }) => {
    const at = existing.findIndex(r => r.name === rule.name), old = existing[at]
    const body = { ...rule, traffic, filters: ['dns'], description }
    if (traffic) {
      if (old) await cf(env, 'PUT', `gateway/rules/${old.id}`, body)
      else existing.push({ ...body, id: (await cf(env, 'POST', 'gateway/rules', body)).id })
    } else if (old) {
      await cf(env, 'DELETE', `gateway/rules/${old.id}`)
      existing.splice(at, 1)
    }
  }
  for (const rule of want(true)) await put(rule)
  // After the others, so a failure above never leaves a pause nobody asked for.
  let blocking = true
  try {
    await put({ name: PAUSE_RULE, action: 'allow', precedence: 9100, enabled: true, traffic: pausing && at(devices),
      ...pausing && { expiration: { expires_at: new Date(paused).toISOString() } } })
  } catch (e) {
    if (!pausing || !refused(e)) throw e
    // No expiring rules on this account, so switch blocking off. The timer switches it back on.
    blocking = false
    await put({ name: PAUSE_RULE, traffic: null })
    for (const rule of want(false)) await put(rule)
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
  // Extras stay switched on too.
  const extras = (lists ?? []).map(l => ({ id: l.id, at: l.name?.match(EXTRA) })).filter(l => l.at)
  if (extras.length) {
    await env.DB.batch(extras.flatMap(({ id, at: [, extra, piece] }) => [
      env.DB.prepare("INSERT OR IGNORE INTO extras VALUES (?, ?, ?, '')").bind(extra, piece - 1, id),
      env.DB.prepare("INSERT OR IGNORE INTO settings VALUES (?, 'true')").bind(`extra:${extra}`),
    ]))
  }
  const description = signature(await installId(env))
  for (const { id, name, action, precedence, enabled, filters, traffic } of (rules ?? []).filter(r => r.name?.startsWith(`${PREFIX}: `))) {
    // applyRules makes these again when they're needed. Without its end time, a pause would last forever.
    if (name === DANGER_RULE || name === PAUSE_RULE) await cf(env, 'DELETE', `gateway/rules/${id}`)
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
  const ours = { rules: r => r.name.startsWith(`${PREFIX}: `), lists: l => LIST.test(l.name) || EXTRA.test(l.name), locations: l => devices.has(l.id) }
  for (const kind of ['rules', 'lists', 'locations']) {
    const found = (await cf(env, 'GET', `gateway/${kind}`) ?? []).filter(ours[kind])
    for (const item of found.slice(0, budget)) await cf(env, 'DELETE', `gateway/${kind}/${item.id}`)
    left += Math.max(0, found.length - budget)
    budget = Math.max(0, budget - found.length)
    if (left) return { left }
  }
  await env.DB.batch(['devices', 'slots', 'extras', 'custom', 'log', 'hours'].map(t => env.DB.prepare(`DELETE FROM ${t}`)))
  await env.DB.prepare("DELETE FROM settings WHERE key NOT IN ('access', 'account', 'lock', 'install')").run()
  return { left: 0 }
})
