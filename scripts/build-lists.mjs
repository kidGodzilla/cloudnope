// Splits public blocklists into ready-to-upload pieces of under 1,000 domains.
// A domain always lands in the same piece, so a daily update only touches the pieces that changed.
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'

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
const OUT = 'lists-out', MAX = 1000
const sha = s => createHash('sha256').update(s).digest('hex')

rmSync(OUT, { recursive: true, force: true })
for (const [name, { urls, pieces, credit }] of Object.entries(LISTS)) {
  const texts = await Promise.all(urls.map(async url => {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    return res.text()
  }))
  const domains = [...new Set([TEST, ...texts.join('\n').split('\n').map(l => l.trim().toLowerCase())])]
    .filter(d => /^(?=.{4,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(d)).sort()
  // A broken download must never wipe out everyone's blocking.
  if (domains.length < 20000) throw new Error(`${name}: only ${domains.length} domains`)
  const buckets = Array.from({ length: pieces }, () => [])
  for (const d of domains) buckets[parseInt(sha(d).slice(0, 8), 16) % pieces].push(d)
  const largest = Math.max(...buckets.map(b => b.length))
  if (largest > MAX) throw new Error(`${name}: a piece has ${largest} domains. Raise "pieces".`)
  mkdirSync(`${OUT}/${name}`, { recursive: true })
  const chunks = buckets.map(b => {
    const body = JSON.stringify(b.map(value => ({ value }))), hash = sha(body).slice(0, 16)
    writeFileSync(`${OUT}/${name}/${hash}.json`, body)
    return hash
  })
  writeFileSync(`${OUT}/${name}/manifest.json`, JSON.stringify({ count: domains.length, updated: new Date().toISOString(), credit, chunks }))
  console.log(`${name}: ${domains.length} domains, ${pieces} pieces, largest ${largest}`)
}
writeFileSync(`${OUT}/README.md`, `Generated daily by CloudNope. Do not edit.\n\n${Object.entries(LISTS).map(([n, l]) => `- ${n}: ${l.credit}`).join('\n')}\n`)
