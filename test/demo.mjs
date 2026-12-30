// Try the whole thing without a Cloudflare account: npm run demo
import { createServer } from 'node:http'
import { start } from './mock.mjs'

const m = await start({ pieces: 86, strongPieces: 96 })
const port = Number(process.env.PORT ?? 8788)
// Stands in for Cloudflare Access: once the dashboard is locked, everyone is signed in as the owner.
createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const headers = { ...req.headers, 'cf-connecting-ip': '203.0.113.7' }
  delete headers.connection; delete headers['content-length']
  if (m.db.apps.length) {
    if (!/signed=1/.test(headers.cookie ?? '')) {
      const page = req.url.startsWith('/api/')
      res.writeHead(302, { Location: '/', ...(!page && { 'Set-Cookie': 'signed=1; Path=/' }) })
      return res.end()
    }
    headers['cf-access-jwt-assertion'] = m.token()
  }
  const r = await m.mf.dispatchFetch(`http://${req.headers.host}${req.url}`, { method: req.method, headers, redirect: 'manual', body: chunks.length ? Buffer.concat(chunks) : undefined })
  const out = Object.fromEntries(r.headers)
  delete out['content-encoding']; delete out['content-length']
  res.writeHead(r.status, out)
  res.end(Buffer.from(await r.arrayBuffer()))
  if (req.url === '/api/device/add' && r.ok) {
    m.addTraffic(m.db.locations.at(-1).name, 1430, m.db.locations.length)
    m.db.traffic.push({ count: 1, dimensions: { queryName: 'phishing.testcategory.com', locationName: m.db.locations.at(-1).name, resolverDecision: 3, policyName: 'CloudNope: dangerous sites', datetimeMinute: new Date(Math.floor(Date.now() / 60000 - 2) * 60000).toISOString().replace('.000', '') } })
    await m.d1.prepare('UPDATE devices SET created = ?').bind(Date.now() - 86400000).run()
  }
}).listen(port, '127.0.0.1', () => console.log(`Demo: http://localhost:${port}`))

let tick = 0
setInterval(() => m.cron(++tick).catch(e => console.error(e.message)), 200).unref()
