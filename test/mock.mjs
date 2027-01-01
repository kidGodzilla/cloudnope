// A pretend Cloudflare: runs the real Worker in workerd and answers every outgoing request itself.
import { readdirSync, readFileSync } from 'node:fs'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const b64 = x => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url')
const DOMAINS = ['ad.doubleclick.net', 'app-measurement.com', 'graph.facebook.com', 'metrics.icloud.com', 'sdk.appsflyer.com']
const FINE = ['icloud.com', 'github.com', 'wikipedia.org', 'open.spotify.com', 'maps.apple.com', 'cdn.jsdelivr.net', 'news.ycombinator.com']

export async function start({ account = null, host = '', email = 'sam@example.com', listLimit = 100, pieces = 24, strongPieces = pieces, fields, port = 0 } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const db = account ?? { rules: [], lists: [], locations: [{ id: 'theirs', name: 'Office' }], apps: [], idps: [], org: null, traffic: [], calls: [], fail: null, upstream: '0.2.0', id: 0 }
  const chunk = i => JSON.stringify([{ value: `ads${i}.example.com` }, { value: `track${i}.example.net` }])
  const hashed = text => createHash('sha256').update(text).digest('hex').slice(0, 16)
  const hashes = count => Array.from({ length: count }, (_, i) => hashed(chunk(i)))
  const chunks = hashes(pieces), every = hashes(Math.max(pieces, strongPieces))
  // What the build publishes for one extra list. A new version changes every piece.
  const extra = (id, pieces, { title = id, about = `About ${id}`, count = pieces * 850, version = 1 } = {}) => ({ id, title, about, home: 'https://example.com', licence: 'MIT', size: count,
    sets: Object.fromEntries(['balanced', 'strong'].map(base => [base, { count, chunks: Array.from({ length: pieces }, (_, i) => hashed([id, i, version, base].join())) }])) })
  db.extras ??= { updated: new Date().toISOString(), skipped: [], lists: [
    extra('social', 1, { title: 'Social media', about: 'Facebook, Instagram, TikTok, X, WhatsApp, Twitch and more.', count: 583 }),
    extra('gambling', 5, { title: 'Gambling', about: 'Betting sites, casinos and poker.', count: 4385 }),
    extra('bypass', 4, { title: 'Other DNS services', about: 'Stops apps and browsers from going around CloudNope.', count: 3556 }),
  ] }
  const ok = result => Response.json({ success: true, errors: [], result })
  const no = (status, message) => Response.json({ success: false, errors: [{ code: 1, message }] }, { status })

  async function outside(request) {
    const url = new URL(request.url), { method } = request
    db.calls.push(`${method} ${url.pathname}`)
    if (url.pathname.endsWith('/main/package.json')) return Response.json({ version: db.upstream })
    if (url.hostname === 'raw.githubusercontent.com') {
      const file = url.pathname.split('/').pop(), hash = file.replace('.json', '')
      if (url.pathname.includes('/lists/extras/')) {
        if (db.extras === 'gone') return new Response('', { status: 404 })
        if (file === 'manifest.json') return Response.json(db.extras)
        const list = db.extras.lists.find(l => url.pathname.includes(`/extras/${l.id}/`))
        return Object.values(list?.sets ?? {}).some(s => s.chunks.includes(hash)) ? Response.json([{ value: `${hash}.example.org` }]) : new Response('', { status: 404 })
      }
      if (file === 'manifest.json') return Response.json({ count: 71168, updated: new Date().toISOString(), chunks: url.pathname.includes('/strong/') ? hashes(strongPieces) : chunks })
      const i = every.indexOf(hash)
      return i < 0 ? new Response('', { status: 404 }) : new Response(chunk(i))
    }
    if (url.hostname === 'sam.cloudflareaccess.com') return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] })
    if (url.hostname !== 'api.cloudflare.com') return new Response('unexpected host', { status: 500 })
    if (request.headers.get('Authorization') !== 'Bearer good') return no(401, 'Invalid API Token')
    const path = url.pathname.replace('/client/v4/', '').replace('accounts/acc/', '')
    const body = method === 'POST' || method === 'PUT' ? await request.json() : null
    if (db.fail && `${method} ${path}`.startsWith(db.fail)) return no(400, 'Pretend failure')
    if (path === 'accounts') return ok([{ id: 'acc' }])
    // Word for word what a real account says, for everything until Zero Trust is on.
    if (db.noZeroTrust && /^(access|gateway)/.test(path) && (db.noZeroTrust === 'manual' || `${method} ${path}` !== 'POST access/organizations')) {
      return no(403, "access.api.error.not_enabled: Access is not enabled. Visit the Access dashboard at https://dash.cloudflare.com/ and click the 'Enable Access' button.")
    }
    if (path === 'gateway') return ok({ id: 'gw' })
    if (path === 'graphql') return graphql(body)
    if (path === 'access/organizations') {
      if (method === 'POST') { db.noZeroTrust = false; db.org = { auth_domain: 'sam.cloudflareaccess.com' } }
      return db.org ? ok(db.org) : no(404, 'not found')
    }
    const [area, kind, item] = path.split('/')
    if (kind === 'locations' && db.pickyAboutIps && body?.networks?.length) return no(400, 'Source IP must match your own')
    const set = { 'gateway/rules': 'rules', 'gateway/lists': 'lists', 'gateway/locations': 'locations', 'access/apps': 'apps', 'access/identity_providers': 'idps' }[`${area}/${kind}`]
    if (set === 'rules' && body) {
      if (db.danger && body.traffic.includes('dns.security_category')) return db.danger === 'drop' ? new Response('', { status: 522 }) : no(...db.danger)
      if (db.noExpiry && body.expiration) return no(...db.noExpiry)
      if (db.rules.some(r => r.id !== item && r.precedence === body.precedence)) return no(400, 'Precedence is already in use')
    }
    if (method === 'GET') return ok(db[set].length ? db[set] : null)
    if (method === 'DELETE') {
      if (set === 'lists' && db.rules.some(r => r.traffic?.includes(`$${item})`))) return no(400, 'List is in use by a rule')
      db[set] = db[set].filter(x => x.id !== item); return ok({ id: item })
    }
    if (method === 'PUT') {
      const old = db[set].find(x => x.id === item)
      if (!old) return no(404, 'not found')
      return ok(Object.assign(old, body))
    }
    if (set === 'locations' && db.locations.length >= (db.locationLimit ?? 250)) return no(401, 'This account does not have access to this feature.')
    if (set === 'lists' && db.lists.length >= listLimit) return no(400, 'Maximum number of lists reached')
    const made = { ...body, id: `${set}-${++db.id}` }
    if (set === 'locations') Object.assign(made, { doh_subdomain: `sub${db.id}`, ipv4_destination: '172.64.36.1', ipv4_destination_backup: '172.64.36.2', ip: `2a06:98c1:54::${db.id}` })
    if (set === 'apps') made.aud = `aud-${db.id}`
    db[set].push(made)
    return ok(made)
  }

  function graphql({ query, variables }) {
    const name = 'gatewayResolverQueriesAdaptiveGroups'
    if (query.includes('settings')) {
      const available = fields ?? ['queryName', 'locationName', 'resolverDecision', 'policyName', 'datetimeMinute']
      return Response.json({ data: { viewer: { accounts: [{ settings: { [name]: { enabled: true, availableFields: ['count', ...available.map(f => `dimensions_${f}`)], maxPageSize: 10000, notOlderThan: 86400, maxDuration: 86400 } } }] } }, errors: null })
    }
    const rows = db.traffic.filter(r => r.dimensions.datetimeMinute >= variables.s && r.dimensions.datetimeMinute < variables.e)
    return Response.json({ data: { viewer: { accounts: [{ [name]: rows }] } }, errors: null })
  }

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: 'dist/index.js', contents: readFileSync('dist/index.js', 'utf8') },
      ...[...readFileSync('dist/index.js', 'utf8').matchAll(/from "\.\/([^"]+\.(?:html|svg))"/g)].map(m => ({ type: 'Text', path: `dist/${m[1]}`, contents: readFileSync(`dist/${m[1]}`, 'utf8') })),
    ],
    modulesRoot: 'dist', compatibilityDate: '2026-12-01', port, d1Databases: { DB: 'db' },
    bindings: { CLOUDNOPE_TOKEN: 'good', OWNER_EMAIL: email, REPO: 'sam/cloudnope' }, outboundService: outside, name: 'cloudnope',
  }))
  const d1 = await mf.getD1Database('DB')
  const sql = readdirSync('migrations').sort().map(f => readFileSync(`migrations/${f}`, 'utf8')).join('\n').replace(/--.*$/gm, '')
  await d1.batch(sql.split(';').map(s => s.trim()).filter(Boolean).map(s => d1.prepare(s)))

  const token = (claims = {}) => {
    const now = Math.floor(Date.now() / 1000)
    const text = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ aud: [(db.apps.find(a => host.endsWith(`/${a.domain}`)) ?? db.apps[0])?.aud], iss: 'https://sam.cloudflareaccess.com', email, exp: now + 3600, nbf: now - 5, ...claims })}`
    return `${text}.${sign('sha256', Buffer.from(text), privateKey).toString('base64url')}`
  }
  const cron = async minute => (await mf.getWorker()).scheduled({ scheduledTime: new Date(minute * 60000), cron: '* * * * *' })

  // Fills in a believable day for the demo and the tests.
  function addTraffic(location, minutes, seed = 1) {
    const now = Math.floor(Date.now() / 60000)
    for (let m = 1; m < minutes; m += 1 + (m * seed) % 4) {
      const busy = 1 + Math.round(4 * Math.abs(Math.sin((m / 1440) * Math.PI * 1.7 + seed)))
      const bad = (m * seed) % 7 < 2, from = bad ? DOMAINS : FINE
      db.traffic.push({ count: busy, dimensions: { queryName: from[(m * 13 + seed) % from.length], locationName: location, resolverDecision: bad ? 9 : 5, policyName: bad ? 'CloudNope: ads and trackers' : '', datetimeMinute: new Date((now - m) * 60000).toISOString().replace('.000', '') } })
    }
  }
  return { mf, db, d1, token, cron, addTraffic, chunks, extra }
}
