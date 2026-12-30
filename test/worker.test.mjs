import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { start } from './mock.mjs'

const HOST = 'https://cloudnope.sam.workers.dev'
const open = []
after(() => Promise.all(open.map(m => m.mf.dispose())))

async function boot(options) {
  const m = await start(options)
  open.push(m)
  const headers = signed => ({ Origin: HOST, 'Content-Type': 'application/json', ...(signed && { 'Cf-Access-Jwt-Assertion': m.token() }) })
  m.get = async (path, jwt = m.token()) => m.mf.dispatchFetch(HOST + path, { redirect: 'manual', headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })
  m.post = async (name, body = {}, signed = true) => {
    const r = await m.mf.dispatchFetch(`${HOST}/api/${name}`, { method: 'POST', headers: headers(signed), body: JSON.stringify(body) })
    return { status: r.status, ...await r.json().catch(() => ({})) }
  }
  m.state = async () => (await m.get('/api/state')).json()
  m.fill = async () => { for (let i = 0; i < 30; i++) { const r = await m.post('sync'); assert.ok(!r.error, r.error); if (r.finished) return r } throw new Error('never finished') }
  m.rule = name => m.db.rules.find(r => r.name === `CloudNope: ${name}`)
  return m
}
async function ready(options) {
  const m = await boot(options)
  assert.equal((await m.post('lock', {}, false)).ok, true)
  await m.post('choice', { choice: 'balanced' })
  await m.fill()
  return m
}

test('locks itself to the owner before showing anything', async () => {
  const m = await boot()
  const page = await (await m.get('/', null)).text()
  assert.match(page, /s•••@example\.com/)
  assert.doesNotMatch(page, /sam@example/)
  assert.equal((await m.get('/api/state', null)).status, 404)
  assert.equal((await m.post('choice', { choice: 'balanced' }, false)).status, 404)
  await m.post('lock', {}, false)
  assert.deepEqual(m.db.apps[0].policies[0].include, [{ email: { email: 'sam@example.com' } }])
  assert.equal(m.db.apps[0].domain, 'cloudnope.sam.workers.dev')
  assert.equal(m.db.idps[0].type, 'onetimepin')
})

test('answers nothing without a valid sign-in', async () => {
  const m = await ready()
  for (const path of ['/', '/setup', '/api/state', '/icon.svg', '/manifest.webmanifest', '/nothing']) {
    const r = await m.get(path, null)
    assert.equal(r.status, 403, path)
    assert.equal(await r.text(), '')
  }
  const [head, body] = m.token().split('.')
  const bad = [m.token({ aud: ['other'] }), m.token({ exp: 1 }), m.token({ iss: 'https://evil.cloudflareaccess.com' }), `${head}.${body}.AAAA`, 'junk']
  for (const jwt of bad) assert.equal((await m.get('/api/state', jwt)).status, 403)
  assert.equal((await m.get('/api/state')).status, 200)
  assert.equal((await m.post('lock', {}, false)).status, 403)
  const other = await m.mf.dispatchFetch(`${HOST}/api/uninstall`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Cf-Access-Jwt-Assertion': m.token() } })
  assert.equal(other.status, 403)
})

test('explains when Zero Trust is off', async () => {
  const m = await boot()
  m.db.noZeroTrust = true
  assert.equal((await m.post('lock', {}, false)).code, 'zerotrust')
  m.db.noZeroTrust = false
  assert.equal((await m.post('lock', {}, false)).ok, true)
})

test('loads the lists in pieces within the Free limits, and only updates what changed', async () => {
  const m = await boot()
  await m.post('lock', {}, false)
  await m.post('choice', { choice: 'balanced' })
  for (let i = 0; i < 10; i++) {
    m.db.calls.length = 0
    const r = await m.post('sync')
    assert.ok(m.db.calls.length < 50, `${m.db.calls.length} requests`)
    if (r.finished) break
  }
  assert.equal(m.db.lists.length, 24)
  await m.d1.prepare("UPDATE slots SET hash = 'old' WHERE slot = 3").run()
  m.db.calls.length = 0
  await m.post('sync')
  assert.equal(m.db.calls.filter(c => /^(PUT|POST) .*lists/.test(c)).length, 1)
  assert.equal(m.db.lists.length, 24)
})

test('settles for what fits when the account runs out of lists', async () => {
  const m = await ready({ listLimit: 15 })
  assert.equal(m.db.lists.length, 15)
  await m.post('device/add', { name: 'Phone', kind: 'iphone' })
  assert.equal(m.rule('ads and trackers').traffic.match(/\$/g).length, 15)
  m.db.calls.length = 0
  assert.equal((await m.post('sync')).finished, true)
  assert.equal(m.db.calls.filter(c => c.startsWith('POST')).length, 0)
})

test('rules only touch CloudNope devices, and own rules work per device', async () => {
  const m = await ready()
  assert.equal(m.db.rules.length, 0)
  const a = await m.post('device/add', { name: 'Kid’s iPad', kind: 'iphone' }), b = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  assert.ok(m.rule('ads and trackers').traffic.startsWith(`dns.location in {"${a.id}" "${b.id}"} and (`))
  await m.post('custom', { domain: 'https://www.TikTok.com/foryou', action: 'block', device: a.id })
  assert.equal(m.rule('always block').traffic, `(dns.location in {"${a.id}"} and any(dns.domains[*] in {"www.tiktok.com"}))`)
  await m.post('custom', { domain: 'example.com', action: 'allow' })
  assert.ok(m.rule('always allow').precedence < m.rule('ads and trackers').precedence)
  assert.equal((await m.post('custom', { domain: 'x"} or true', action: 'allow' })).status, 400)
  await m.post('custom', { domain: 'example.com' })
  assert.equal(m.rule('always allow'), undefined)
  m.db.fail = 'PUT gateway/rules'
  assert.ok((await m.post('custom', { domain: 'example.org', action: 'block' })).error)
  assert.equal((await m.state()).custom.length, 1)
})

test('pauses, and wakes up by itself', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('pause', { minutes: 5 })
  assert.equal(m.rule('ads and trackers').enabled, false)
  await m.cron(1)
  assert.equal(m.rule('ads and trackers').enabled, false)
  await m.d1.prepare("UPDATE settings SET value = '5' WHERE key = 'paused'").run()
  await m.cron(1)
  assert.equal(m.rule('ads and trackers').enabled, true)
})

test('keeps history without double counting, and shows it', async () => {
  const m = await ready()
  const d = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.d1.prepare('UPDATE devices SET created = ?').bind(Date.now() - 3 * 3600000).run()
  m.addTraffic(m.db.locations.at(-1).name, 170)
  m.addTraffic('Office', 100)
  for (let i = 0; i < 6; i++) await m.cron(5)
  const real = m.db.traffic.filter(r => r.dimensions.locationName !== 'Office').reduce((s, r) => s + r.count, 0)
  const { total } = await m.d1.prepare('SELECT SUM(count) AS total FROM log').first()
  assert.equal(total, real)
  const s = await m.state()
  assert.equal(s.stats.hours.reduce((x, r) => x + r.count, 0), real)
  assert.ok(s.devices[0].last_seen)
  assert.deepEqual(s.problems, [])
  const rows = await (await m.get(`/api/log?show=blocked&device=${d.id}&q=doubleclick`)).json()
  assert.ok(rows.length && rows.every(r => r.blocked && r.domain === 'ad.doubleclick.net'))
  assert.equal((await (await m.get('/api/log?q=%25')).json()).length, 0)
})

test('says so when Cloudflare has no per-device logs', async () => {
  const m = await ready({ fields: ['queryName', 'resolverDecision', 'datetimeMinute'] })
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.cron(5)
  assert.match((await m.state()).problems[0], /don't include: location/)
})

test('makes Apple profiles, QR codes and router addresses', async () => {
  const m = await ready()
  const d = await m.post('device/add', { name: "Sam's Mac", kind: 'mac' })
  const profile = await (await m.get(`/profile?id=${d.id}`)).text()
  assert.match(profile, new RegExp(`https://${d.host}/dns-query`))
  assert.match(profile, /Sam&#39;s Mac/)
  assert.match(await (await m.get(`/qr?id=${d.id}`)).text(), /^<svg/)
  assert.equal((await m.post('device/add', { name: 'Home', kind: 'router', ip: '999.1.1.1' })).status, 400)
  assert.equal((await m.post('device/add', { name: 'Home', kind: 'router', ip: '203.0.113.7' })).ipv4, '172.64.36.1, 172.64.36.2')
  assert.deepEqual(m.db.locations.at(-1).networks, [{ network: '203.0.113.7/32' }])
})

test('uninstall removes only what CloudNope made', async () => {
  const m = await ready({ pieces: 45 })
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  m.db.rules.push({ id: 'r', name: 'Theirs' }); m.db.lists.push({ id: 'l', name: 'CloudNope notes' })
  let r
  do { m.db.calls.length = 0; r = await m.post('uninstall'); assert.ok(!r.error, r.error); assert.ok(m.db.calls.length < 50) } while (r.left)
  assert.deepEqual([m.db.rules, m.db.lists, m.db.locations].map(x => x.map(y => y.id)), [['r'], ['l'], ['theirs']])
  assert.equal((await m.state()).choice, null)
})
