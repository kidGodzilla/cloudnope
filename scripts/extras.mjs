// Turns the links in blocklists.json into optional lists people can switch on.
// Anyone can propose a link, and what's behind it can change later, so nothing in it is trusted.
import { createHash } from 'node:crypto'
import { domainToASCII } from 'node:url'

export const DOMAIN = /^(?=.{4,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/
export const MAX = 1000 // Domains in one Gateway list.
const ROOMY = 950 // Room to grow, so tomorrow's update doesn't need another piece.
const MAX_BYTES = 5_000_000
const LICENCES = ['0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'GPL-2.0', 'GPL-3.0', 'ISC', 'MIT', 'MPL-2.0', 'Unlicense']

export const sha = s => createHash('sha256').update(s).digest('hex')

// A domain always lands in the same piece, so a daily update only touches the pieces that changed.
export function split(domains, pieces) {
  const buckets = Array.from({ length: pieces }, () => [])
  for (const d of domains) buckets[parseInt(sha(d).slice(0, 8), 16) % pieces].push(d)
  return { buckets, largest: Math.max(0, ...buckets.map(b => b.length)) }
}
export function pack(bucket) {
  const body = JSON.stringify(bucket.map(value => ({ value })))
  return { body, hash: sha(body).slice(0, 16) }
}

// No list may block these or anything under them. CloudNope can't work, or be switched off, without them.
const WHOLE = ['cloudflare.com', 'cloudflare-gateway.com', 'cloudflareaccess.com', 'cloudflareclient.com', 'workers.dev', 'cloudnope.com', 'github.com', 'githubusercontent.com']
// Nor these, though a tracker under one, like metrics.apple.com, is fair game. They cover signing in and updating.
const HOSTS = `
  cloudflare.net cdnjs.cloudflare.com github.io githubassets.com
  apple.com icloud.com appleid.apple.com idmsa.apple.com gsa.apple.com account.apple.com push.apple.com captive.apple.com ocsp.apple.com ocsp2.apple.com
  itunes.apple.com apps.apple.com gdmf.apple.com mesu.apple.com swscan.apple.com swdist.apple.com swcdn.apple.com updates.cdn-apple.com
  gateway.icloud.com setup.icloud.com mzstatic.com aaplimg.com apple-dns.net icloud-content.com
  google.com accounts.google.com myaccount.google.com play.google.com clients1.google.com clients2.google.com clients3.google.com clients4.google.com
  android.clients.google.com mtalk.google.com dl.google.com tools.google.com oauth2.googleapis.com play.googleapis.com update.googleapis.com www.googleapis.com
  ssl.gstatic.com fonts.gstatic.com connectivitycheck.gstatic.com googleusercontent.com gvt1.com recaptcha.net
  microsoft.com windows.com windows.net live.com office.com office.net office365.com sharepoint.com login.live.com account.live.com login.windows.net
  login.microsoftonline.com login.microsoft.com account.microsoft.com aadcdn.msauth.net aadcdn.msftauth.net logincdn.msauth.net logincdn.msftauth.net
  update.microsoft.com windowsupdate.microsoft.com download.windowsupdate.com delivery.mp.microsoft.com msftconnecttest.com msftncsi.com
`.trim().split(/\s+/)

// a.b.com gives a.b.com, b.com and com. Blocking any of them blocks a.b.com.
const chain = d => d.split('.').map((_, i, parts) => parts.slice(i).join('.'))
const ABOVE = new Set([...WHOLE, ...HOSTS].flatMap(d => chain(`www.${d}`)))
// True when blocking this would take down something everyone needs.
export const breaks = d => ABOVE.has(d)
export const isProtected = d => breaks(d) || chain(d).some(x => WHOLE.includes(x))

// https://github.com/publicsuffix/list/wiki/Format
export function readSuffixes(text) {
  const rules = new Set(text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).map(l => {
    const [, mark, name] = l.match(/^(\*\.|!)?(.*)$/)
    return (mark ?? '') + domainToASCII(name)
  }))
  if (rules.size < 5000) throw new Error('The public suffix list looks broken.')
  return d => !rules.has(`!${d}`) && (!d.includes('.') || rules.has(d) || rules.has(`*.${d}`) || rules.has(`*.${d.slice(d.indexOf('.') + 1)}`))
}

const READ = {
  domains: line => line.split(/\s+/).length === 1 && [line.replace(/^\*\./, '')],
  hosts: line => {
    const [ip, ...names] = line.split(/\s+/)
    return /^(0\.0\.0\.0|127\.0\.0\.1|::1?)$/.test(ip) && names
  },
  adblock: line => { const d = line.match(/^\|\|([^/^$*|]+)\^$/)?.[1]; return d && [d] },
}
const LOCAL = /^(localhost|local|broadcasthost|ip6-\S+|0\.0\.0\.0|127\.0\.0\.1|255\.255\.255\.255|::1?|(fe80|ff0\d)::\S*|localhost\.localdomain)$/

export function parse(text, format) {
  const found = new Set(), except = new Set()
  let bad = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = (format === 'adblock' ? raw : raw.replace(/#.*/, '')).trim()
    if (!line || (format === 'hosts' && LOCAL.test(line.split(/\s+/)[0]) && !READ.hosts(line))) continue
    const allowed = format === 'adblock' && line.match(/^@@\|\|([^/^$*|]+)\^/)?.[1]
    if (allowed) { except.add(domainToASCII(allowed)); continue }
    const names = READ[format](line)
    // Adblock lists are full of rules that aren't about domains, and those are simply left out.
    if (!names) { if (format !== 'adblock') bad++; continue }
    for (const name of names) {
      if (LOCAL.test(name)) continue
      const d = domainToASCII(name.toLowerCase().replace(/\.$/, ''))
      if (DOMAIN.test(d)) found.add(d); else bad++
    }
  }
  if (!found.size) throw new Error(`no domains found. Is it really in "${format}" format?`)
  if (bad > found.size / 10) throw new Error(`${bad} lines make no sense in "${format}" format`)
  return [...found].filter(d => !except.has(d))
}

// Leaves out what a list already blocks through a parent domain.
const uncovered = (domains, by = new Set(domains), from = 1) => domains.filter(d => !chain(d).slice(from).some(x => by.has(x)))

export async function download(url, fetcher = fetch) {
  const signal = AbortSignal.timeout(30000)
  for (let hop = 0; hop < 5; hop++) {
    if (new URL(url).protocol !== 'https:') throw new Error(`${url} isn't https`)
    const res = await fetcher(url, { redirect: 'manual', signal })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), url).href; continue }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const parts = []
    let size = 0
    for await (const part of res.body ?? []) {
      if ((size += part.length) > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES / 1e6} MB`)
      parts.push(part)
    }
    return Buffer.concat(parts).toString('utf8')
  }
  throw new Error('too many redirects')
}

// A mistake here is ours, not the source's, so it stops the whole build before anything is published.
export function checkRegistry(entries) {
  const seen = new Set(), https = s => { try { return new URL(s).protocol === 'https:' && !new URL(s).username } catch { return false } }
  if (!Array.isArray(entries)) throw new Error('blocklists.json: expected a list of entries')
  for (const e of entries) {
    const wrong = !/^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])$/.test(e.id) ? 'id: 2 to 20 lowercase letters, numbers or dashes'
      : seen.has(e.id) ? 'id: already used'
      : typeof e.title !== 'string' || !e.title.trim() || e.title.length > 30 ? 'title: up to 30 characters'
      : typeof e.about !== 'string' || !e.about.trim() || e.about.length > 100 ? 'about: one line, up to 100 characters'
      : !https(e.url) ? 'url: an https link'
      : !https(e.home) ? 'home: an https link'
      : !LICENCES.includes(e.licence) ? `licence: one of ${LICENCES.join(', ')}`
      : !Object.hasOwn(READ, e.format) ? `format: one of ${Object.keys(READ).join(', ')}`
      : Object.keys(e).length > 7 ? 'unknown field' : null
    if (wrong) throw new Error(`blocklists.json, ${e.id ?? 'entry without an id'}: ${wrong}`)
    seen.add(e.id)
  }
  return entries
}

// bases: the domains in each base list. room: how many Gateway lists the smallest one leaves free.
// published: reads a file from the last published version, or gives null when there is none.
export async function buildExtras({ entries, bases, room, suffixes, published, accept = [], fetcher }) {
  const files = new Map(), problems = [], notes = [], lists = [], skipped = []
  let before = []
  try { before = (await published('manifest.json'))?.lists ?? [] } catch (e) { problems.push(`last published version: ${e.message}`) }

  const make = (entry, domains, old) => {
    const sets = {}, made = new Map()
    for (const [base, has] of Object.entries(bases)) {
      const mine = uncovered(domains, has, 0).sort()
      let pieces = Math.ceil(mine.length / ROOMY)
      while (pieces && split(mine, pieces).largest > ROOMY) pieces++
      // Changing the number of pieces moves every domain, so only do it when it's worth it.
      const was = old?.sets[base]?.chunks.length
      if (was && pieces && was <= pieces + 1 && split(mine, was).largest <= MAX) pieces = was
      if (pieces > room) throw new Error(`too big. ${mine.length} domains need ${pieces} Gateway lists, and there is only room for ${room}`)
      const chunks = (pieces ? split(mine, pieces).buckets : []).filter(b => b.length).map(b => {
        const { body, hash } = pack(b)
        made.set(`${entry.id}/${hash}.json`, body)
        return hash
      })
      sets[base] = { count: mine.length, chunks }
    }
    return { sets, made }
  }

  for (const entry of entries) {
    const old = before.find(l => l.id === entry.id)
    let size, result
    try {
      if (!suffixes) throw new Error("the public suffix list didn't load, so it can't be checked")
      const all = parse(await download(entry.url, fetcher), entry.format)
      const safe = uncovered(all.filter(d => !isProtected(d) && !suffixes(d)))
      const dropped = all.filter(d => isProtected(d) || suffixes(d))
      if (dropped.length) notes.push(`${entry.id}: left out ${dropped.length} protected or shared: ${dropped.slice(0, 20).join(' ')}`)
      if (!safe.length) throw new Error('nothing left after the safety checks')
      size = safe.length
      if (old && !accept.includes(entry.id) && Math.abs(size - old.size) > 500 && (size > old.size * 2 || size < old.size / 2)) {
        throw new Error(`went from ${old.size} to ${size} domains. If that's right, run the workflow by hand and accept "${entry.id}"`)
      }
      result = make(entry, safe, old)
    } catch (e) {
      let kept = false
      if (old) {
        try {
          const last = new Set()
          for (const hash of new Set(Object.values(old.sets).flatMap(s => s.chunks))) {
            const piece = await published(`${entry.id}/${hash}.json`)
            if (!piece) throw new Error('missing piece')
            for (const { value } of piece) if (DOMAIN.test(value) && !isProtected(value) && !suffixes?.(value)) last.add(value)
          }
          size = old.size
          result = make(entry, uncovered([...last]), old)
          kept = true
        } catch { /* Nothing to fall back on. */ }
      }
      problems.push(`${entry.id}: ${e.message}. ${kept ? 'Kept the last good version' : 'Left out'}.`)
      // Tells dashboards to keep what they have, because the list isn't gone for good.
      if (!kept) { skipped.push(entry.id); continue }
    }
    for (const [path, body] of result.made) files.set(path, body)
    const { id, title, about, home, licence } = entry
    lists.push({ id, title, about, home, licence, size, sets: result.sets })
    notes.push(`${id}: ${size} domains, ${Object.entries(result.sets).map(([base, s]) => `${s.count} new in ${s.chunks.length} pieces with ${base}`).join(', ')}`)
  }
  files.set('manifest.json', JSON.stringify({ updated: new Date().toISOString(), lists, skipped }))
  return { files, problems, notes }
}
