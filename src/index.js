import qrcode from 'qrcode-generator'
import page from './ui/app.html'
import icon from './ui/icon.svg'
import { lock, lockState, owners, signedIn } from './access.js'
import {
  addDevice, applyRules, CHOICES, dangerDue, dangerState, findEarlier, moveHome, pause, readExtrasState, removeDevice, resumeIfDue, setDanger, setExtra, syncLists, takeOver, uninstall,
} from './blocking.js'
import { Problem } from './cloudflare.js'
import { ingest, prune, readLog, summary } from './history.js'
import { get, getAll, set, unset } from './store.js'
import { updateLinks } from './update.js'
import { version } from '../package.json'

const LATEST = 'https://raw.githubusercontent.com/kidGodzilla/cloudnope/main/package.json'
// Everything but 'router' is a person, whose devices all share one address. Older versions stored the device type.
const KINDS = ['person', 'iphone', 'mac', 'android', 'windows', 'browser', 'router']
const SAFE = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex',
}
const reply = (data, status = 200) => Response.json(data, { status, headers: SAFE })
const xml = s => s.replace(/[<>&'"]/g, c => `&#${c.charCodeAt(0)};`)

function html(boot) {
  const nonce = crypto.randomUUID()
  const data = JSON.stringify(boot).replaceAll('<', '\\u003c')
  return new Response(page.replaceAll('%NONCE%', nonce).replace('"%BOOT%"', () => data), {
    headers: {
      ...SAFE, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; manifest-src 'self'; connect-src 'self' https://pagead2.googlesyndication.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  })
}

function cleanDomain(value) {
  let s = String(value ?? '').trim().toLowerCase().replace(/^\*\./, '')
  try { s = new URL(s.includes('://') ? s : `https://${s}`).hostname } catch { s = '' }
  if (!/^(?=.{4,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(s)) throw new Problem('input', "That doesn't look like a domain.")
  return s
}

function cleanIp(value) {
  const parts = String(value ?? '').trim().split('.')
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p) && Number(p) < 256)) {
    throw new Problem('input', "Enter your home's public IPv4 address, like 203.0.113.7.")
  }
  return parts.map(Number).join('.')
}

const visitorIp = request => { const ip = request.headers.get('CF-Connecting-IP') ?? ''; return ip.includes('.') ? ip : '' }

const newer = (a, b) => {
  const [x, y] = [a, b].map(v => String(v).split('.').map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

async function checkVersion(env) {
  const res = await fetch(LATEST, { signal: AbortSignal.timeout(10000) })
  const latest = res.ok && (await res.json()).version
  if (!/^\d+\.\d+\.\d+$/.test(latest)) throw new Problem('update', "Couldn't check for updates. Try again in a minute.")
  await set(env, 'latest', latest)
}

const cleanName = text => {
  const name = String(text ?? '').replace(/[^\p{L}\p{N} '’()._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40)
  if (!name) throw new Problem('input', 'Enter a name.')
  return name
}

const findDevice = async (env, id) => {
  const device = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id ?? '').first()
  if (!device) throw new Problem('input', 'That one no longer exists.', 404)
  return device
}

// macOS refuses DNS settings unless they apply to the whole Mac, with a misleading error about a VPN.
// Tailscale answers its own ts.net names, so those never go to CloudNope.
function profile(device) {
  const uuids = [crypto.randomUUID(), crypto.randomUUID()]
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
<key>DNSSettings</key><dict><key>DNSProtocol</key><string>HTTPS</string><key>ServerURL</key><string>https://${xml(device.host)}/dns-query</string></dict>
<key>OnDemandRules</key><array>
<dict><key>Action</key><string>EvaluateConnection</string><key>ActionParameters</key><array><dict><key>DomainAction</key><string>NeverConnect</string><key>Domains</key><array><string>ts.net</string><string>*.ts.net</string></array></dict></array></dict>
<dict><key>Action</key><string>Connect</string></dict>
</array>
<key>PayloadDisplayName</key><string>CloudNope DNS</string>
<key>PayloadIdentifier</key><string>com.cloudnope.dns.${xml(device.id)}.settings</string>
<key>PayloadType</key><string>com.apple.dnsSettings.managed</string>
<key>PayloadUUID</key><string>${uuids[0]}</string><key>PayloadVersion</key><integer>1</integer>
</dict></array>
<key>PayloadDescription</key><string>Sends this device's DNS lookups to your own Cloudflare account, which blocks ads and trackers.</string>
<key>PayloadDisplayName</key><string>CloudNope (${xml(device.name)})</string>
<key>PayloadIdentifier</key><string>com.cloudnope.dns.${xml(device.id)}</string>
<key>PayloadScope</key><string>System</string>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadUUID</key><string>${uuids[1]}</string><key>PayloadVersion</key><integer>1</integer>
</dict></plist>`
  return new Response(plist, {
    headers: { ...SAFE, 'Content-Type': 'application/x-apple-aspen-config', 'Content-Disposition': 'attachment; filename="CloudNope.mobileconfig"' },
  })
}

async function state(env, request) {
  const [settings, devices, custom, slots, stats] = await Promise.all([
    getAll(env),
    env.DB.prepare('SELECT * FROM devices ORDER BY created').all().then(r => r.results),
    env.DB.prepare('SELECT domain, device, action FROM custom ORDER BY created DESC').all().then(r => r.results),
    env.DB.prepare('SELECT slot, hash FROM slots').all().then(r => r.results),
    summary(env),
  ])
  const chunks = settings.manifest?.chunks ?? []
  const done = slots.filter(s => chunks[s.slot] === s.hash).length
  const earlier = settings.choice || devices.length ? null : await findEarlier(env).catch(() => null)
  return {
    choice: settings.choice ?? null, choices: CHOICES, onboarded: !!settings.onboarded, celebrated: !!settings.celebrated,
    paused: settings.paused > Date.now() ? settings.paused : 0, ingestedAt: settings.ingestedAt ?? null,
    lists: { done, total: chunks.length, count: settings.manifest?.count ?? 0, full: !!settings.full, updated: settings.manifest?.updated ?? null },
    danger: dangerState(settings), needsPlan: !!settings.needsPlan,
    problems: Object.values(settings.problems ?? {}), devices, custom, stats, ip: visitorIp(request), earlier,
    version, latest: settings.latest && newer(settings.latest, version) ? settings.latest : null, update: updateLinks(env),
  }
}

const actions = {
  choice: async (env, body) => {
    if (!Object.hasOwn(CHOICES, body.choice)) throw new Problem('input', 'Pick a blocklist.')
    await set(env, 'choice', body.choice)
    await unset(env, 'extrasFull')
  },
  sync: env => syncLists(env),
  takeover: env => takeOver(env),
  onboarded: env => set(env, 'onboarded', true),
  planned: env => unset(env, 'needsPlan'),
  celebrated: env => set(env, 'celebrated', true),
  'device/add': async (env, body) => {
    const name = cleanName(body.name)
    if (!KINDS.includes(body.kind)) throw new Problem('input', 'Pick a device type.')
    const ip = body.kind === 'router' && body.ip ? cleanIp(body.ip) : null
    return addDevice(env, { name, kind: body.kind, ip, request: typeof body.request === 'string' ? body.request.slice(0, 40) : null })
  },
  'device/rename': async (env, body) => {
    const device = await findDevice(env, body.id), name = cleanName(body.name)
    const taken = await env.DB.prepare('SELECT 1 FROM devices WHERE id <> ? AND lower(name) = lower(?)').bind(device.id, name).first()
    if (taken) throw new Problem('input', `${name} is already here.`)
    // The name in Cloudflare stays, because it is how history is matched.
    await env.DB.prepare("UPDATE devices SET name = ?, kind = CASE kind WHEN 'router' THEN kind ELSE 'person' END WHERE id = ?").bind(name, device.id).run()
  },
  'device/home': async (env, body, request) => {
    const device = await findDevice(env, body.id)
    if (device.kind !== 'router') throw new Problem('input', 'Only a whole-home device needs this.')
    await moveHome(env, device, cleanIp(body.ip || visitorIp(request)))
  },
  'device/remove': (env, body) => removeDevice(env, String(body.id)),
  custom: async (env, body) => {
    const domain = cleanDomain(body.domain), device = body.device ? (await findDevice(env, body.device)).id : ''
    const old = await env.DB.prepare('SELECT * FROM custom WHERE domain = ? AND device = ?').bind(domain, device).first()
    const put = action => action
      ? env.DB.prepare('INSERT INTO custom VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO UPDATE SET action = ?3').bind(domain, device, action, old?.created ?? Date.now()).run()
      : env.DB.prepare('DELETE FROM custom WHERE domain = ? AND device = ?').bind(domain, device).run()
    await put(['allow', 'block'].includes(body.action) ? body.action : null)
    // If Cloudflare refuses, don't show a change that never happened.
    try { await applyRules(env) } catch (e) { await put(old?.action); throw e }
    return { domain }
  },
  pause: (env, body) => pause(env, Math.min(Math.max(Number(body.minutes) || 0, 0), 1440)),
  danger: (env, body) => setDanger(env, body.on === true),
  extra: (env, body) => setExtra(env, String(body.id), body.on === true),
  refresh: async env => {
    if (Date.now() - (await get(env, 'refreshedAt') ?? 0) < 15000) return
    await set(env, 'refreshedAt', Date.now())
    await run(env, 'logs', () => ingest(env))
  },
  'update/check': env => checkVersion(env).catch(e => {
    throw e instanceof Problem ? e : new Problem('update', "Couldn't reach GitHub to check. Try again in a minute.")
  }),
  uninstall: env => uninstall(env),
}

// Background errors are kept so the dashboard can show them, and cleared once the job works again.
async function run(env, name, job) {
  let problem
  try { await job() } catch (e) { problem = e.message; console.error(name, e.message) }
  const problems = await get(env, 'problems') ?? {}
  if (problems[name] === problem) return
  if (problem) problems[name] = problem; else delete problems[name]
  await set(env, 'problems', problems)
}

const failure = e => {
  if (!(e instanceof Problem)) console.error(e.stack)
  return reply({ error: e instanceof Problem ? e.message : 'Something went wrong. Try again.', code: e.code ?? 'unknown' }, e.code === 'input' ? 400 : 502)
}

async function handle(request, env) {
  const url = new URL(request.url), path = url.pathname
  const post = request.method === 'POST'
  if (post && request.headers.get('Origin') !== url.origin) return reply({ error: 'Wrong origin.' }, 403)

  const access = await lockState(env)
  if (!access) {
    if (post && path === '/api/lock') { await lock(env, url.host); return reply({ ok: true }) }
    if (!post && (path === '/' || path === '/setup')) {
      const [first] = owners(env)
      return html({ locked: false, email: first ? first.replace(/^(.).*@/, '$1•••@') : null })
    }
    return reply({ error: 'Not set up yet.' }, 404)
  }
  if (!await signedIn(request, access)) return new Response(null, { status: 403, headers: SAFE })

  if (post) {
    const name = path.slice(5)
    if (!path.startsWith('/api/') || !Object.hasOwn(actions, name)) return reply({ error: 'Not found.' }, 404)
    return reply(await actions[name](env, await request.json().catch(() => ({})) ?? {}, request) ?? { ok: true })
  }
  switch (path) {
    case '/':
    case '/setup': return html({ locked: true })
    case '/api/state': return reply(await state(env, request))
    case '/api/extras': return reply(await readExtrasState(env))
    case '/api/log': return reply(await readLog(env, url.searchParams))
    case '/profile': return profile(await findDevice(env, url.searchParams.get('id')))
    case '/qr': {
      const device = await findDevice(env, url.searchParams.get('id'))
      const qr = qrcode(0, 'M')
      const kind = url.searchParams.get('kind')
      qr.addData(`${url.origin}/setup#device=${device.id}${KINDS.includes(kind) ? `&kind=${kind}` : ''}`)
      qr.make()
      return new Response(qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true }), { headers: { ...SAFE, 'Content-Type': 'image/svg+xml' } })
    }
    case '/icon.svg': return new Response(icon, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=86400' } })
    case '/manifest.webmanifest': return Response.json({
      name: 'CloudNope', short_name: 'CloudNope', start_url: '/', display: 'standalone', background_color: '#8fd3ff', theme_color: '#8fd3ff',
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
    }, { headers: SAFE })
  }
  return reply({ error: 'Not found.' }, 404)
}

export default {
  fetch: (request, env) => handle(request, env).catch(failure),
  async scheduled({ scheduledTime }, env) {
    if (!await lockState(env)) return
    const minute = Math.floor(scheduledTime / 60000)
    await run(env, 'pause', () => resumeIfDue(env))
    // One heavy job per run, to stay inside the Free plan's limits.
    if (minute % 1440 === 182) await run(env, 'cleanup', () => prune(env))
    else if (minute % 180 === 4) await checkVersion(env).catch(() => {})
    else if (minute % 5 === 0) await run(env, 'logs', () => ingest(env))
    else if (minute % 2 && await dangerDue(env)) await run(env, 'lists', () => applyRules(env))
    else await run(env, 'lists', () => syncLists(env))
  },
}
