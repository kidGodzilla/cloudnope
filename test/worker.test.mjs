import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { start } from './mock.mjs'

const HOST = 'https://cloudnope.sam.workers.dev'
const open = []
after(() => Promise.all(open.map(m => m.mf.dispose())))

async function boot({ host = HOST, ...options } = {}) {
  const m = await start({ ...options, host })
  open.push(m)
  const headers = signed => ({ Origin: host, 'Content-Type': 'application/json', ...(signed && { 'Cf-Access-Jwt-Assertion': m.token() }) })
  m.get = async (path, jwt = m.token()) => m.mf.dispatchFetch(host + path, { redirect: 'manual', headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })
  m.post = async (name, body = {}, signed = true) => {
    const r = await m.mf.dispatchFetch(`${host}/api/${name}`, { method: 'POST', headers: headers(signed), body: JSON.stringify(body) })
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
  m.db.noZeroTrust = 'manual'
  assert.equal((await m.post('lock', {}, false)).code, 'zerotrust')
  m.db.noZeroTrust = false
  assert.equal((await m.post('lock', {}, false)).ok, true)
})

test('switches Zero Trust on by itself when Cloudflare allows it', async () => {
  const m = await boot()
  m.db.noZeroTrust = true
  assert.equal((await m.post('lock', {}, false)).ok, true)
  assert.equal(m.db.apps.length, 1)
  // That skips Cloudflare's own plan screen, so setup has to ask.
  assert.equal((await m.state()).needsPlan, true)
  await m.post('planned')
  assert.equal((await m.state()).needsPlan, false)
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
  assert.equal(m.db.calls.filter(c => /^(POST|PUT)/.test(c)).length, 0)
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
  await m.post('custom', { domain: 'example.com', action: 'allow' })
  const before = Date.now()
  await m.post('pause', { minutes: 5 })
  // Cloudflare ends it, so blocking comes back even if the Worker is down.
  const nap = m.rule('pause'), ends = Date.parse(nap.expiration.expires_at)
  assert.ok(ends >= before + 300000 && ends <= Date.now() + 300000)
  assert.deepEqual([nap.action, nap.enabled, nap.filters], ['allow', true, ['dns']])
  assert.equal(nap.traffic, `dns.location in {"${m.db.locations.at(-1).id}"}`)
  assert.ok(m.db.rules.every(r => r === nap || (r.enabled && r.precedence > nap.precedence)))
  await m.cron(1)
  assert.ok(m.rule('pause'))
  // Someone added during a pause joins it, and it still ends on time.
  const phone = await m.post('device/add', { name: 'Phone', kind: 'iphone' })
  assert.ok(m.rule('pause').traffic.includes(phone.id))
  assert.equal(Date.parse(m.rule('pause').expiration.expires_at), ends)
  await m.d1.prepare("UPDATE settings SET value = '5' WHERE key = 'paused'").run()
  await m.cron(1)
  assert.equal(m.rule('pause'), undefined)
  await m.post('pause', { minutes: 5 })
  await m.post('pause', { minutes: 0 })
  assert.equal(m.rule('pause'), undefined)
  assert.equal((await m.state()).paused, 0)
})

test('a pause still works where rules cannot expire, and a failed one leaves nothing behind', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  m.db.noExpiry = [503, 'Unavailable']
  assert.ok((await m.post('pause', { minutes: 5 })).error)
  assert.equal((await m.state()).paused, 0)
  assert.ok(!m.rule('pause') && m.db.rules.every(r => r.enabled))
  m.db.noExpiry = [403, 'This account does not have access to this feature.']
  assert.ok(!(await m.post('pause', { minutes: 5 })).error)
  assert.ok(!m.rule('pause') && m.db.rules.length === 2 && m.db.rules.every(r => !r.enabled))
  await m.cron(1)
  assert.ok(m.db.rules.every(r => !r.enabled))
  await m.d1.prepare("UPDATE settings SET value = '5' WHERE key = 'paused'").run()
  await m.cron(1)
  assert.ok(m.db.rules.every(r => r.enabled))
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
  assert.match(profile, /<key>PayloadScope<\/key><string>System<\/string>/)
  assert.match(profile, /<string>NeverConnect<\/string><key>Domains<\/key><array><string>ts\.net<\/string>/)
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

test('follows a home whose address changes', async () => {
  const m = await ready()
  const d = await m.post('device/add', { name: 'Home', kind: 'router', ip: '203.0.113.7' })
  assert.match(d.ipv6, /^2a06:/)
  const at = () => m.db.locations.at(-1).networks[0].network
  const r = await m.mf.dispatchFetch(`${HOST}/api/device/home`, { method: 'POST', headers: { Origin: HOST, 'Cf-Access-Jwt-Assertion': m.token(), 'CF-Connecting-IP': '203.0.113.9' }, body: JSON.stringify({ id: d.id }) })
  assert.equal(r.status, 200)
  assert.equal(at(), '203.0.113.9/32')
  assert.deepEqual(m.db.locations.at(-1).endpoints.ipv6, { enabled: true })
  const bare = await m.post('device/add', { name: 'Cabin', kind: 'router' })
  assert.ok(bare.ipv6 && !bare.ipv4)
  m.db.pickyAboutIps = true
  const picky = await m.post('device/add', { name: 'Flat', kind: 'router', ip: '203.0.113.50' })
  assert.ok(picky.ipv6 && !picky.ipv4 && !picky.home_ip)
  assert.equal((await m.post('device/home', { id: d.id, ip: '203.0.113.51' })).code, 'cloudflare')
  assert.equal((await m.state()).devices[0].home_ip, '203.0.113.9')
})

test('adding a device twice by accident makes one device', async () => {
  const m = await ready()
  const add = { name: 'Mac', kind: 'mac', request: 'abc' }
  const [a, b] = [await m.post('device/add', add), await m.post('device/add', add)]
  assert.equal(a.id, b.id)
  // Made in Cloudflare, but the reply never arrived.
  await m.d1.prepare('DELETE FROM devices').run()
  assert.equal((await m.post('device/add', { ...add, request: 'def' })).id, a.id)
  assert.equal(m.db.locations.length, 2)
  assert.notEqual((await m.post('device/add', { ...add, request: 'ghi' })).id, a.id)
})

test('a reinstall takes over the old devices without a gap, and the old one stands down', async () => {
  const old = await ready()
  const phone = await old.post('device/add', { name: 'Phone', kind: 'iphone' })
  await old.post('pause', { minutes: 30 })
  const fresh = await boot({ account: old.db, host: 'https://nope-2.sam.workers.dev' })
  await fresh.post('lock', {}, false)
  assert.deepEqual((await fresh.state()).earlier, { devices: ['Phone'] })
  await fresh.post('takeover')
  assert.equal(fresh.rule('pause'), undefined)
  await old.d1.prepare("DELETE FROM settings WHERE key = 'paused'").run()
  assert.equal(old.db.rules.length, 2)
  assert.ok(fresh.rule('dangerous sites'))
  assert.equal(fresh.rule('ads and trackers').traffic.match(/\$/g).length, 24)
  await fresh.post('choice', { choice: 'balanced' })
  await fresh.fill()
  assert.equal(old.db.lists.length, 24)
  const s = await fresh.state()
  assert.deepEqual([s.devices[0].id, s.devices[0].host, s.earlier], [phone.id, phone.host, null])
  assert.match((await old.post('pause', { minutes: 5 })).error ?? '', /Another CloudNope/)
  assert.equal((await old.state()).paused, 0)
  assert.match((await old.post('uninstall')).error ?? '', /Another CloudNope/)
  assert.equal(fresh.rule('ads and trackers').enabled, true)
})

test('an interrupted install reuses its own lists', async () => {
  const m = await ready()
  await m.d1.prepare('DELETE FROM slots WHERE slot > 4').run()
  await m.fill()
  assert.equal(m.db.lists.length, 24)
})

test('says when an update is ready', async () => {
  const m = await ready()
  await m.cron(184)
  assert.equal((await m.state()).latest, null)
  m.db.upstream = '0.10.0'
  await m.cron(184)
  const s = await m.state()
  assert.equal(s.latest, '0.10.0')
  assert.equal(s.update.run, 'https://github.com/sam/cloudnope/actions/workflows/update.yml')
  const add = new URL(s.update.add)
  assert.equal(add.pathname, '/sam/cloudnope/new/main')
  assert.match(add.searchParams.get('value'), /scripts\/update\.sh/)
  assert.ok(s.update.add.length < 2000)
  // The button doesn't wait for the timer.
  m.db.upstream = '0.11.0'
  assert.ok(!(await m.post('update/check')).error)
  assert.equal((await m.state()).latest, '0.11.0')
  m.db.upstream = 'nonsense'
  assert.match((await m.post('update/check')).error, /check for updates/)
  assert.equal((await m.state()).latest, '0.11.0')
})

test('an update keeps this install’s names and database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloudnope-')), mine = join(dir, 'mine.jsonc')
  try {
    writeFileSync(mine, '{"name":"my-nope","d1_databases":[{"binding":"DB","database_name":"my-db","database_id":"1234"}]}')
    execFileSync('node', ['scripts/merge-config.mjs', mine, 'wrangler.jsonc'])
    const merged = readFileSync(mine, 'utf8')
    for (const s of ['"name": "my-nope"', '"database_name": "my-db"', '"database_id": "1234"', '"crons"']) assert.ok(merged.includes(s), s)
    writeFileSync(mine, '{}')
    assert.throws(() => execFileSync('node', ['scripts/merge-config.mjs', mine, 'wrangler.jsonc'], { stdio: 'ignore' }))
    assert.equal(readFileSync(mine, 'utf8'), '{}')
  } finally { rmSync(dir, { recursive: true }) }
})

test('the terminal install makes one database, asks for secrets once, and can run again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloudnope-'))
  try {
    for (const f of ['package.json', 'wrangler.jsonc', 'scripts']) cpSync(f, join(dir, f), { recursive: true })
    writeFileSync(join(dir, 'state.json'), '{"dbs":[],"secrets":[],"calls":[]}')
    writeFileSync(join(dir, 'npx'), `#!/usr/bin/env node
import fs from 'node:fs'
const s = JSON.parse(fs.readFileSync('state.json')), a = process.argv.slice(3), is = t => a.join(' ').startsWith(t)
s.calls.push(a.join(' '))
if (is('whoami')) console.log('{"loggedIn":true}')
if (is('d1 list')) console.log(JSON.stringify(s.dbs))
if (is('d1 create')) s.dbs.push({ name: a[2], uuid: 'made-1' })
if (is('deploy')) fs.writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, '{"type":"wrangler-session"}\\n' + JSON.stringify({ type: 'deploy', targets: ['schedule: * * * * *', 'https://cloudnope.sam.workers.dev'] }) + '\\n')
if (is('secret list')) console.log(JSON.stringify(s.secrets))
if (is('secret put')) s.secrets.push({ name: a[2] })
fs.writeFileSync('state.json', JSON.stringify(s))
`)
    chmodSync(join(dir, 'npx'), 0o755)
    const go = () => execFileSync(process.execPath, ['scripts/setup.mjs'], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).toString()
    assert.match(go(), /permissionGroupKeys/)
    assert.match(go().split('\n').slice(-6).join('\n'), /👉  https:\/\/cloudnope\.sam\.workers\.dev/)
    const deploy = execFileSync(process.execPath, ['scripts/deploy.mjs'], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).toString()
    assert.match(deploy, /👉  https:\/\/cloudnope\.sam\.workers\.dev/)
    const s = JSON.parse(readFileSync(join(dir, 'state.json')))
    assert.equal(s.dbs.length, 1)
    assert.deepEqual(s.secrets.map(x => x.name), ['OWNER_EMAIL', 'CLOUDNOPE_TOKEN'])
    assert.equal(s.calls.filter(c => c.startsWith('deploy --config wrangler.local.jsonc')).length, 2)
    assert.match(readFileSync(join(dir, 'wrangler.local.jsonc'), 'utf8'), /"database_id": "made-1"/)
  } finally { rmSync(dir, { recursive: true }) }
})

test('the updater brings in a new version, commits once, and keeps the copy’s own files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloudnope-')), copy = join(dir, 'copy')
  const sh = (cmd, cwd = copy) => execFileSync('bash', ['-c', cmd], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GITHUB_STEP_SUMMARY: join(dir, 'summary') } }).toString()
  const items = 'src migrations scripts test docs package.json package-lock.json README.md LICENSE .gitignore .dev.vars.example wrangler.jsonc'
  try {
    sh('git init -q --bare origin.git && git init -q -b main copy && mkdir new', dir)
    for (const f of items.split(' ')) for (const to of ['copy', 'new']) cpSync(f, join(dir, to, f), { recursive: true })
    writeFileSync(join(copy, 'wrangler.jsonc'), readFileSync('wrangler.jsonc', 'utf8').replace('"name": "cloudnope"', '"name": "mine"'))
    writeFileSync(join(copy, 'src/old.js'), '')
    writeFileSync(join(copy, 'notes.txt'), 'mine')
    sh('git add -A && git -c user.name=a -c user.email=a@b.c commit -qm first && git remote add origin ../origin.git && git push -qu origin main')
    for (let i = 0; i < 2; i++) sh('cp -R ../new .new && bash .new/scripts/update.sh')
    assert.equal(sh('git rev-list --count origin/main').trim(), '2')
    const files = sh('git ls-tree -r --name-only origin/main')
    assert.ok(files.includes('notes.txt') && !files.includes('src/old.js') && !files.includes('.new'))
    assert.match(sh('git show origin/main:wrangler.jsonc'), /"name": "mine"/)
    assert.match(readFileSync(join(dir, 'summary'), 'utf8'), /Updated to .*\nAlready up to date/s)
  } finally { rmSync(dir, { recursive: true }) }
})

test('explains a refused second device and leaves the first one blocking', async () => {
  const m = await ready()
  m.db.locationLimit = 2
  const first = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  const before = m.rule('ads and trackers').traffic
  assert.equal((await m.post('device/add', { name: 'Phone', kind: 'iphone' })).code, 'plan')
  const s = await m.state()
  assert.deepEqual(s.devices.map(d => d.id), [first.id])
  assert.ok(s.devices[0].created)
  assert.equal(m.rule('ads and trackers').traffic, before)
})

test('tests the device with an ad domain that every list blocks', async () => {
  const m = await ready()
  const page = await m.get('/')
  const host = /fetch\(`https:\/\/([^/]+)\/favicon/.exec(await page.text())[1]
  const blocked = /const TEST = '([^']+)'/.exec(readFileSync('scripts/build-lists.mjs', 'utf8'))[1]
  assert.ok(host === blocked || host.endsWith(`.${blocked}`))
  assert.ok(page.headers.get('Content-Security-Policy').includes(`https://${host}`))
})

const NO = [403, 'This account does not have access to this feature.']
const tries = m => m.db.calls.filter(c => /^(POST|PUT) .*gateway\/rules/.test(c)).length

test('blocks dangerous sites from the first device, even before a blocklist loads', async () => {
  const m = await boot()
  await m.post('lock', {}, false)
  assert.equal(m.db.rules.length, 0)
  const d = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  assert.equal(m.db.rules.length, 1)
  const { id, description, ...rule } = m.rule('dangerous sites')
  assert.match(description, /^Managed by CloudNope \(/)
  assert.deepEqual(rule, {
    name: 'CloudNope: dangerous sites', action: 'block', precedence: 9103, enabled: true, filters: ['dns'],
    traffic: `dns.location in {"${d.id}"} and any(dns.security_category[*] in {80 83 117 131 191})`,
    rule_settings: { ignore_cname_category_matches: true },
  })
  assert.deepEqual((await m.state()).danger, { on: true, refused: null, waiting: false })
  await m.post('device/remove', { id: d.id })
  assert.equal(m.db.rules.length, 0)
})

test('an update brings the dangerous sites rule to an existing install, once', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  // As older versions left it.
  m.db.rules = m.db.rules.filter(r => r.name !== 'CloudNope: dangerous sites')
  m.rule('ads and trackers').precedence = 9103
  await m.d1.prepare("DELETE FROM settings WHERE key LIKE 'danger%'").run()
  m.db.calls.length = 0
  await m.cron(1)
  assert.ok(m.rule('dangerous sites').enabled)
  assert.ok(m.db.calls.length < 50)
  assert.ok(m.rule('dangerous sites').precedence < m.rule('ads and trackers').precedence)
  const before = tries(m)
  for (let i = 2; i < 12; i++) await m.cron(i)
  assert.equal(tries(m), before)
  assert.deepEqual((await m.state()).problems, [])
})

test('dangerous sites can be switched off and on, and the choice sticks', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('danger', { on: false })
  assert.equal(m.rule('dangerous sites'), undefined)
  assert.ok(m.rule('ads and trackers').enabled)
  assert.equal((await m.state()).danger.on, false)
  for (let i = 1; i < 6; i++) await m.cron(i)
  await m.post('device/add', { name: 'Phone', kind: 'iphone' })
  assert.equal(m.rule('dangerous sites'), undefined)
  await m.post('danger', { on: true })
  assert.equal(m.rule('dangerous sites').enabled, true)
  m.db.fail = 'PUT gateway/rules'
  assert.ok((await m.post('danger', { on: false })).error)
  assert.equal((await m.state()).danger.on, true)
})

test('always allow beats dangerous sites, and pausing covers both', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('custom', { domain: 'example.com', action: 'allow' })
  assert.ok(m.rule('always allow').precedence < m.rule('dangerous sites').precedence)
  await m.post('pause', { minutes: 5 })
  assert.deepEqual(m.db.rules.map(r => [r.name, r.enabled]).sort(), [
    ['CloudNope: ads and trackers', true], ['CloudNope: always allow', true], ['CloudNope: dangerous sites', true], ['CloudNope: pause', true]])
  assert.ok(m.db.rules.every(r => r.precedence >= m.rule('pause').precedence))
  await m.d1.prepare("UPDATE settings SET value = '5' WHERE key = 'paused'").run()
  await m.cron(2)
  assert.equal(m.db.rules.length, 3)
  assert.ok(m.db.rules.every(r => r.enabled))
})

test('when Cloudflare refuses the dangerous sites rule, everything else works and it stops asking', async () => {
  const m = await boot()
  m.db.danger = NO
  await m.post('lock', {}, false)
  await m.post('choice', { choice: 'balanced' })
  const d = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  assert.ok(d.id && !d.error)
  await m.fill()
  assert.equal(m.rule('ads and trackers').enabled, true)
  assert.ok(!(await m.post('custom', { domain: 'example.com', action: 'block' })).error)
  assert.ok(m.rule('always block'))
  for (const minutes of [5, 0]) {
    assert.ok(!(await m.post('pause', { minutes })).error)
    assert.equal(!m.rule('pause'), !minutes)
  }
  assert.ok((await m.post('device/add', { name: 'Phone', kind: 'iphone' })).id)
  const s = await m.state()
  assert.deepEqual(s.danger, { on: false, refused: NO[1], waiting: false })
  assert.deepEqual(s.problems, [])
  // Changing something else doesn't ask again either.
  m.db.danger = null
  m.db.calls.length = 0
  for (let i = 1; i < 12; i++) await m.cron(i)
  assert.equal(tries(m), 0)
  await m.post('custom', { domain: 'example.org', action: 'block' })
  assert.equal(m.rule('dangerous sites'), undefined)
  m.db.danger = NO
  await m.post('danger', { on: true })
  assert.equal((await m.state()).danger.refused, NO[1])
  m.db.danger = null
  await m.post('danger', { on: true })
  assert.ok(m.rule('dangerous sites'))
  assert.deepEqual((await m.state()).danger, { on: true, refused: null, waiting: false })
})

test('a rule that is refused later is removed, so a pause is never half done', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  m.db.danger = NO
  assert.ok(!(await m.post('pause', { minutes: 5 })).error)
  assert.deepEqual(m.db.rules.map(r => r.name), ['CloudNope: ads and trackers', 'CloudNope: pause'])
  assert.equal((await m.state()).danger.refused, NO[1])
})

for (const [what, trouble] of [['a busy', [429, 'Rate limited']], ['a broken', [503, 'Unavailable']], ['a silent', 'drop'], ['a token-refusing', [403, 'Authentication error']]]) {
  test(`dangerous sites recovers from ${what} Cloudflare`, async () => {
    const m = await ready()
    m.db.danger = trouble
    assert.ok((await m.post('device/add', { name: 'Mac', kind: 'mac' })).id)
    assert.ok(m.rule('ads and trackers'))
    assert.deepEqual((await m.state()).danger, { on: true, refused: null, waiting: true })
    await m.cron(1)
    assert.equal(m.rule('dangerous sites'), undefined)
    // The lists still get their turn.
    m.db.lists.pop()
    await m.d1.prepare('DELETE FROM slots WHERE slot = 23').run()
    await m.cron(2)
    assert.equal(m.db.lists.length, 24)
    m.db.danger = null
    await m.cron(3)
    assert.ok(m.rule('dangerous sites'))
    assert.equal((await m.state()).danger.waiting, false)
  })
}

test('taking over works when Cloudflare no longer allows the dangerous sites rule', async () => {
  const old = await ready()
  await old.post('device/add', { name: 'Phone', kind: 'iphone' })
  const fresh = await boot({ account: old.db, host: 'https://nope-3.sam.workers.dev' })
  await fresh.post('lock', {}, false)
  old.db.danger = NO
  assert.ok(!(await fresh.post('takeover')).error)
  assert.deepEqual(old.db.rules.map(r => r.name), ['CloudNope: ads and trackers'])
  assert.equal((await fresh.state()).danger.refused, NO[1])
})

test('uninstall removes the dangerous sites rule and forgets the setting', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  assert.ok(m.rule('dangerous sites'))
  while ((await m.post('uninstall')).left);
  assert.equal(m.db.rules.length, 0)
  for (let i = 1; i < 6; i++) await m.cron(i)
  assert.equal(m.db.rules.length, 0)
  assert.equal((await m.d1.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'danger%'").first()).n, 0)
})

test('history keeps the name of the rule that blocked a dangerous site', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.d1.prepare('UPDATE devices SET created = ?').bind(Date.now() - 3600000).run()
  m.db.traffic.push({ count: 1, dimensions: { queryName: 'phishing.testcategory.com', locationName: 'CloudNope Mac', resolverDecision: 3, policyName: 'CloudNope: dangerous sites', datetimeMinute: new Date(Math.floor(Date.now() / 60000 - 5) * 60000).toISOString().replace('.000', '') } })
  await m.cron(5)
  const [row] = await (await m.get('/api/log?show=blocked')).json()
  assert.deepEqual([row.domain, row.blocked, row.policy], ['phishing.testcategory.com', 1, 'CloudNope: dangerous sites'])
})

test('adds the device once a plan is picked, and says when all three addresses are used', async () => {
  const m = await ready()
  m.db.locationLimit = 1
  const phone = { name: 'Phone', kind: 'iphone', request: 'r1' }
  assert.equal((await m.post('device/add', phone)).code, 'plan')
  m.db.locationLimit = 3
  assert.ok((await m.post('device/add', phone)).id)
  assert.ok((await m.post('device/add', { name: 'Mac', kind: 'mac' })).id)
  assert.equal((await m.post('device/add', { name: 'TV', kind: 'android' })).code, 'full')
  assert.equal((await m.post('device/add', { name: 'Home', kind: 'router', ip: '203.0.113.7' })).code, 'full')
  assert.equal((await m.state()).devices.length, 2)
})

test('one person covers many devices, and can be renamed without losing anything', async () => {
  const m = await ready()
  const d = await m.post('device/add', { name: 'M5 MacBook Pro', kind: 'mac' })
  const kids = await m.post('device/add', { name: 'Kids', kind: 'person' }), rule = m.rule('ads and trackers').traffic
  assert.equal((await m.post('device/rename', { id: d.id, name: 'kids' })).code, 'input')
  assert.equal((await m.post('device/rename', { id: d.id, name: ' ' })).code, 'input')
  await m.post('device/rename', { id: d.id, name: 'James' })
  const james = (await m.state()).devices.find(x => x.id === d.id)
  assert.deepEqual([james.name, james.kind, james.host, james.location], ['James', 'person', d.host, d.location])
  assert.equal(m.rule('ads and trackers').traffic, rule)
  // History still finds its way to the new name.
  await m.d1.prepare('UPDATE devices SET created = ?').bind(Date.now() - 3600000).run()
  m.addTraffic(d.location, 30)
  await m.post('refresh')
  const s = await m.state()
  assert.ok(s.devices.find(x => x.id === d.id).last_seen)
  assert.equal(s.devices.find(x => x.id === kids.id).last_seen, null)
  assert.match(await (await m.get(`/profile?id=${d.id}`)).text(), /CloudNope \(James\)/)
  // The home keeps its type, because its setup differs.
  const home = await m.post('device/add', { name: 'Home', kind: 'router' })
  await m.post('device/rename', { id: home.id, name: 'Flat' })
  assert.deepEqual((await m.state()).devices.filter(x => x.kind === 'router').map(x => x.name), ['Flat'])
})

const extras = async m => (await m.get('/api/extras')).json()
const row = async (m, id) => (await extras(m)).lists.find(l => l.id === id)
const changes = m => m.db.calls.filter(c => /^(POST|PUT|DELETE) .*gateway/.test(c))
const names = m => m.db.lists.map(l => l.name)

test('extras switch on and off within the Free limits, and block for everyone', async () => {
  const m = await ready()
  const d = await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('custom', { domain: 'example.com', action: 'allow' })
  const before = m.rule('ads and trackers').traffic
  const s = await extras(m)
  assert.equal(s.room, 76)
  assert.deepEqual(s.lists[1], { id: 'gambling', title: 'Gambling', about: 'Betting sites, casinos and poker.', count: 4385, on: false, lists: 5, loaded: 0, domains: 0 })
  assert.equal(m.rule('extras'), undefined)
  await m.post('extra', { id: 'gambling', on: true })
  await m.post('extra', { id: 'bypass', on: true })
  for (let i = 0; i < 10; i++) {
    m.db.calls.length = 0
    const r = await m.post('sync')
    assert.ok(m.db.calls.length < 50, `${m.db.calls.length} requests`)
    if (r.finished) break
  }
  assert.equal(m.db.lists.length, 33)
  assert.equal(m.rule('ads and trackers').traffic, before)
  const { traffic, precedence, enabled, action } = m.rule('extras')
  assert.ok(traffic.startsWith(`dns.location in {"${d.id}"} and (`))
  assert.deepEqual([traffic.match(/\$/g).length, enabled, action], [9, true, 'block'])
  assert.ok(precedence > m.rule('always allow').precedence)
  assert.deepEqual([(await row(m, 'gambling')).domains, (await extras(m)).room], [4385, 67])
  // Nothing left to do, so nothing is sent.
  m.db.calls.length = 0
  await m.fill()
  assert.deepEqual(changes(m), [])
  // Off stops blocking at once. The lists go right after.
  await m.post('extra', { id: 'gambling', on: false })
  assert.equal(m.rule('extras').traffic.match(/\$/g).length, 4)
  await m.fill()
  assert.equal(m.db.lists.length, 28)
  assert.ok(!names(m).some(x => x.includes('gambling')))
  await m.post('extra', { id: 'bypass', on: false })
  assert.equal(m.rule('extras'), undefined)
  await m.fill()
  assert.equal(m.db.lists.length, 24)
  assert.equal((await m.post('extra', { id: 'nothing', on: true })).code, 'input')
})

test('an existing install notices nothing when extras arrive', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  const lists = structuredClone(m.db.lists), rules = structuredClone(m.db.rules)
  // The index is stale, as it would be by the time of an update.
  await m.d1.prepare("DELETE FROM settings WHERE key = 'manifest'").run()
  m.db.calls.length = 0
  for (let i = 1; i < 12; i++) await m.cron(i)
  assert.deepEqual(changes(m), [])
  assert.ok(!m.db.calls.some(c => c.includes('/extras/')))
  assert.deepEqual([m.db.lists, m.db.rules], [lists, rules])
})

test('pausing pauses extras, and a refused switch goes back', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('extra', { id: 'social', on: true })
  await m.fill()
  await m.post('pause', { minutes: 5 })
  assert.ok(m.rule('pause').precedence < m.rule('extras').precedence)
  await m.post('pause', { minutes: 0 })
  assert.ok(!m.rule('pause') && m.rule('extras').enabled)
  m.db.fail = 'PUT gateway/rules'
  assert.ok((await m.post('extra', { id: 'social', on: false })).error)
  m.db.fail = null
  assert.equal((await row(m, 'social')).on, true)
  // Off and on again before the lists are gone.
  await m.post('extra', { id: 'social', on: false })
  await m.post('extra', { id: 'social', on: true })
  await m.fill()
  assert.equal(m.rule('extras').traffic.match(/\$/g).length, 1)
  assert.equal(m.db.lists.length, 25)
})

test('extras use what fits, say so, and stop asking', async () => {
  const m = await ready({ listLimit: 27 })
  m.db.lists.push(...Array.from({ length: 73 }, (_, i) => ({ id: `t${i}`, name: `Theirs ${i}` })))
  assert.equal((await extras(m)).room, 3)
  m.db.lists = m.db.lists.filter(l => !l.name.startsWith('Theirs'))
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('extra', { id: 'gambling', on: true })
  await m.fill()
  assert.equal(m.db.lists.length, 27)
  assert.equal(m.rule('extras').traffic.match(/\$/g).length, 3)
  const s = await extras(m)
  assert.deepEqual([s.room, s.full, s.lists[1].loaded, s.lists[1].domains], [0, true, 3, 2631])
  m.db.calls.length = 0
  await m.fill()
  assert.deepEqual(changes(m), [])
  assert.equal((await m.state()).lists.done, 24)
  // Making room by switching one off lets another in right away.
  await m.post('extra', { id: 'gambling', on: false })
  await m.fill()
  await m.post('extra', { id: 'social', on: true })
  await m.fill()
  assert.equal((await row(m, 'social')).loaded, 1)
})

test('the base list pushes extras out when it needs the room', async () => {
  const m = await ready({ listLimit: 30, strongPieces: 28 })
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  await m.post('extra', { id: 'gambling', on: true })
  await m.fill()
  assert.equal(m.db.lists.length, 29)
  await m.post('choice', { choice: 'strong' })
  for (let i = 0; i < 30; i++) {
    m.db.calls.length = 0
    const r = await m.post('sync')
    assert.ok(!r.error, r.error)
    assert.ok(m.db.calls.length < 50, `${m.db.calls.length} requests`)
    if (r.finished) break
    assert.ok(i < 29)
  }
  const s = await m.state()
  assert.deepEqual([s.lists.done, s.lists.total, s.lists.full], [28, 28, false])
  assert.equal(m.rule('ads and trackers').traffic.match(/\$/g).length, 28)
  assert.equal(m.rule('extras').traffic.match(/\$/g).length, 2)
  assert.equal((await row(m, 'gambling')).loaded, 2)
  assert.equal(m.db.lists.length, 30)
  // Going back frees lists, and the rest returns.
  await m.post('choice', { choice: 'balanced' })
  await m.fill()
  assert.deepEqual([m.db.lists.length, (await row(m, 'gambling')).loaded], [29, 5])
})

test('no extras while the base list itself doesn’t fit', async () => {
  const m = await ready({ listLimit: 15 })
  await m.post('extra', { id: 'social', on: true })
  await m.fill()
  assert.ok(names(m).every(x => /^CloudNope \d{3}$/.test(x)))
  assert.deepEqual([(await extras(m)).room, (await row(m, 'social')).loaded], [0, 0])
})

test('extras follow the published version, shrink cleanly, and survive a bad day', async () => {
  const m = await ready()
  await m.post('device/add', { name: 'Mac', kind: 'mac' })
  for (const id of ['gambling', 'social']) await m.post('extra', { id, on: true })
  await m.fill()
  const later = () => m.d1.prepare("UPDATE settings SET value = json_set(value, '$.at', 0) WHERE key = 'extrasIndex'").run()
  const count = () => [m.rule('extras').traffic.match(/\$/g).length, m.db.lists.length]
  const published = m.db.extras
  const [social] = published.lists
  // Its source is down, or the index itself is: keep what's there.
  for (const bad of ['gone', { ...published, lists: [social], skipped: ['gambling'] }]) {
    m.db.extras = bad
    await later(); m.db.calls.length = 0
    await m.fill()
    assert.deepEqual([count(), changes(m)], [[6, 30], []])
  }
  m.db.extras = { ...published, lists: [social, m.extra('gambling', 3, { version: 2 })] }
  await later()
  await m.fill()
  assert.deepEqual(count(), [4, 28])
  // Taken out of the registry for good.
  m.db.extras = { ...published, lists: [social] }
  await later()
  await m.fill()
  assert.deepEqual(count(), [1, 25])
  assert.deepEqual((await m.state()).problems, [])
})

test('an interrupted extra reuses its own lists', async () => {
  const m = await ready()
  await m.post('extra', { id: 'gambling', on: true })
  await m.fill()
  await m.d1.prepare('DELETE FROM extras WHERE piece > 1').run()
  await m.fill()
  assert.equal(m.db.lists.length, 29)
})

test('a reinstall takes extras over, and uninstall removes them', async () => {
  const old = await ready()
  await old.post('device/add', { name: 'Phone', kind: 'iphone' })
  await old.post('extra', { id: 'gambling', on: true })
  await old.fill()
  old.db.lists.push({ id: 'l', name: 'CloudNope extra notes' })
  const fresh = await boot({ account: old.db, host: 'https://nope-4.sam.workers.dev' })
  await fresh.post('lock', {}, false)
  await fresh.post('takeover')
  assert.equal(fresh.rule('extras').traffic.match(/\$/g).length, 5)
  await fresh.post('choice', { choice: 'balanced' })
  await fresh.fill()
  assert.equal(old.db.lists.length, 30)
  assert.equal(fresh.rule('extras').traffic.match(/\$/g).length, 5)
  assert.deepEqual([(await row(fresh, 'gambling')).on, (await row(fresh, 'gambling')).loaded], [true, 5])
  let r
  do { r = await fresh.post('uninstall'); assert.ok(!r.error, r.error) } while (r.left)
  assert.deepEqual([old.db.rules, old.db.lists.map(l => l.id), old.db.locations.map(l => l.id)], [[], ['l'], ['theirs']])
  const left = await fresh.d1.prepare("SELECT (SELECT COUNT(*) FROM extras) + (SELECT COUNT(*) FROM settings WHERE key LIKE 'extra%') AS n").first()
  assert.equal(left.n, 0)
})

test('settings work before any extras are published', async () => {
  const m = await ready()
  m.db.extras = 'gone'
  assert.deepEqual(await extras(m), { lists: [], room: 76, full: false })
})
