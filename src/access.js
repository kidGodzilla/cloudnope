import { cf, Problem } from './cloudflare.js'
import { get, set } from './store.js'

const APP = 'CloudNope'
let keys = { team: '', at: 0, list: [] }

export const owners = env => (env.OWNER_EMAIL ?? '').toLowerCase().split(',').map(s => s.trim()).filter(s => /^\S+@\S+\.\S+$/.test(s))

// Changing OWNER_EMAIL in Cloudflare unlocks setup again. Only the account owner can do that.
export async function lockState(env) {
  const access = await get(env, 'access')
  return access && access.owners === owners(env).join() ? access : null
}

async function team(env) {
  let org = null
  try { org = await cf(env, 'GET', 'access/organizations') } catch (e) {
    if (e.code !== 'zerotrust' && e.status !== 404 && e.status !== 400) throw e
  }
  if (!org?.auth_domain) {
    // Cloudflare picks a team name when we don't send one.
    try {
      org = await cf(env, 'POST', 'access/organizations', { name: 'CloudNope' })
      // This skips the screen where people pick a plan, and without one Cloudflare allows a single device.
      await set(env, 'needsPlan', true)
    } catch (e) {
      throw e.code === 'token' ? e : new Problem('zerotrust', e.message)
    }
  }
  if (!org?.auth_domain) throw new Problem('zerotrust', 'Zero Trust is not set up yet.')
  return org.auth_domain
}

// Puts a Cloudflare sign-in in front of the whole address, for the owner only.
export async function lock(env, host) {
  if (!env.CLOUDNOPE_TOKEN) throw new Problem('token', 'The token is missing.')
  const emails = owners(env)
  if (!emails.length) throw new Problem('email', 'Your email is missing.')

  const domain = await team(env)
  try { await cf(env, 'GET', 'gateway') } catch (e) {
    if (e.code !== 'zerotrust' && (e.status === 401 || e.status === 403)) throw e
    await cf(env, 'POST', 'gateway').catch(err => { throw new Problem('zerotrust', err.message) })
  }

  const providers = await cf(env, 'GET', 'access/identity_providers') ?? []
  if (!providers.some(p => p.type === 'onetimepin')) {
    await cf(env, 'POST', 'access/identity_providers', { name: 'One-time PIN', type: 'onetimepin', config: {} })
  }

  const apps = await cf(env, 'GET', 'access/apps?per_page=1000') ?? []
  for (const old of apps.filter(a => a.name === APP && a.domain === host)) await cf(env, 'DELETE', `access/apps/${old.id}`)
  const app = await cf(env, 'POST', 'access/apps', {
    type: 'self_hosted', name: APP, domain: host, session_duration: '720h', http_only_cookie_attribute: true,
    policies: [{ name: 'Owner', decision: 'allow', include: emails.map(email => ({ email: { email } })) }],
  })
  if (!app?.aud) throw new Problem('cloudflare', 'Cloudflare did not return the sign-in details.')
  await set(env, 'access', { aud: app.aud, team: domain, owners: emails.join(), host })
}

const bytes = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
const json = s => JSON.parse(new TextDecoder().decode(bytes(s)))

async function signingKey(teamDomain, kid) {
  const find = () => keys.team === teamDomain && keys.list.find(k => k.kid === kid)
  const stale = keys.team !== teamDomain || Date.now() - keys.at > 3600000
  // An unknown key may be a rotation, but don't let made-up ones trigger a fetch each time.
  if (stale || (!find() && Date.now() - keys.at > 30000)) {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10000) })
    if (res.ok) keys = { team: teamDomain, at: Date.now(), list: (await res.json()).keys ?? [] }
  }
  return find()
}

// Checked on every request, so removing the Access app locks the dashboard instead of opening it.
export async function signedIn(request, access) {
  try {
    const [head, body, signature] = request.headers.get('Cf-Access-Jwt-Assertion').split('.')
    const { alg, kid } = json(head), claims = json(body), now = Date.now() / 1000
    if (alg !== 'RS256' || ![claims.aud].flat().includes(access.aud) || claims.iss !== `https://${access.team}`) return false
    if (!(claims.exp > now) || (claims.nbf ?? 0) > now + 60) return false
    const jwk = await signingKey(access.team, kid)
    if (!jwk) return false
    const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, rsa, false, ['verify'])
    return await crypto.subtle.verify(rsa, key, bytes(signature), new TextEncoder().encode(`${head}.${body}`))
  } catch { return false }
}
