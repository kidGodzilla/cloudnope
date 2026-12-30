// Splits public blocklists into ready-to-upload pieces of under 1,000 domains.
// With --check, a problem in an extra list fails the run. Pull requests use that.
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { breaks, buildExtras, checkRegistry, DOMAIN, download, MAX, pack, readSuffixes, split } from './extras.mjs'

const OISD = 'https://small.oisd.nl/domainswild2'
const hagezi = name => `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/${name}-onlydomains.txt`
const LISTS = {
  balanced: { urls: [OISD], pieces: 86, credit: 'OISD Small, https://oisd.nl' },
  strong: {
    urls: [OISD, ...['fake', 'native.amazon', 'native.apple', 'native.samsung', 'native.tiktok', 'native.winoffice', 'native.xiaomi'].map(hagezi)],
    pieces: 96, credit: 'OISD Small, https://oisd.nl, and HaGeZi Fake and Native Tracker, https://github.com/hagezi/dns-blocklists (GPL-3.0)',
  },
}
// The dashboard's "Test this device" loads from here, so every list must block it.
const TEST = 'googlesyndication.com'
const PUBLISHED = 'https://raw.githubusercontent.com/kidGodzilla/cloudnope/lists/extras'
const SUFFIXES = 'https://publicsuffix.org/list/public_suffix_list.dat'
const FREE_LISTS = 100
const OUT = 'lists-out'

const entries = checkRegistry(JSON.parse(readFileSync(new URL('../blocklists.json', import.meta.url), 'utf8')))
rmSync(OUT, { recursive: true, force: true })
const bases = {}
for (const [name, { urls, pieces, credit }] of Object.entries(LISTS)) {
  const texts = await Promise.all(urls.map(async url => {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    return res.text()
  }))
  const domains = [...new Set([TEST, ...texts.join('\n').split('\n').map(l => l.trim().toLowerCase())])]
    .filter(d => DOMAIN.test(d) && !breaks(d)).sort()
  // A broken download must never wipe out everyone's blocking.
  if (domains.length < 20000) throw new Error(`${name}: only ${domains.length} domains`)
  const { buckets, largest } = split(domains, pieces)
  if (largest > MAX) throw new Error(`${name}: a piece has ${largest} domains. Raise "pieces".`)
  mkdirSync(`${OUT}/${name}`, { recursive: true })
  const chunks = buckets.map(b => {
    const { body, hash } = pack(b)
    writeFileSync(`${OUT}/${name}/${hash}.json`, body)
    return hash
  })
  writeFileSync(`${OUT}/${name}/manifest.json`, JSON.stringify({ count: domains.length, updated: new Date().toISOString(), credit, chunks }))
  console.log(`${name}: ${domains.length} domains, ${pieces} pieces, largest ${largest}`)
  bases[name] = new Set(domains)
}

const { files, problems, notes } = await buildExtras({
  entries, bases, room: FREE_LISTS - LISTS.balanced.pieces,
  suffixes: await download(SUFFIXES).then(readSuffixes).catch(e => console.log(`Public suffix list: ${e.message}`)),
  accept: (process.env.ACCEPT ?? '').split(/[\s,]+/).filter(Boolean),
  published: async path => {
    const res = await fetch(`${PUBLISHED}/${path}`, { signal: AbortSignal.timeout(30000) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  },
})
for (const [path, body] of files) {
  mkdirSync(dirname(`${OUT}/extras/${path}`), { recursive: true })
  writeFileSync(`${OUT}/extras/${path}`, body)
}
for (const n of notes) console.log(n)
for (const p of problems) console.log(`${process.env.GITHUB_ACTIONS ? '::error::' : 'PROBLEM '}${p}`)
if (problems.length && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'problems=true\n')
if (problems.length && process.argv.includes('--check')) process.exitCode = 1

// Their licences have to travel with the lists.
cpSync(new URL('licences', import.meta.url), `${OUT}/licences`, { recursive: true })
writeFileSync(`${OUT}/README.md`, `Generated daily by CloudNope. Do not edit.\n\n${Object.entries(LISTS).map(([n, l]) => `- ${n}: ${l.credit}`).join('\n')}\n${
  entries.map(e => `- extras/${e.id}: ${e.home} (${e.licence}), from ${e.url}`).join('\n')}\n`)
