import { get, set } from './store.js'

const API = 'https://api.cloudflare.com/client/v4'

// `code` tells the setup page which help to show.
export class Problem extends Error {
  constructor(code, message, status = 0) { super(message); this.code = code; this.status = status }
}

async function call(env, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${env.CLOUDNOPE_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false || json.errors?.length) {
    const text = (json.errors ?? []).map(e => e.message).join('; ') || `HTTP ${res.status}`
    const code = res.status === 401 ? 'token' : /not[_ ]enabled/i.test(text) ? 'zerotrust' : 'cloudflare'
    // Which request was refused, for the Worker's log. The account ID is left out.
    console.error('Cloudflare refused', method, path.replace(/^\/accounts\/[^/]+/, ''), res.status, JSON.stringify(json.errors ?? []))
    throw new Problem(code, text, res.status)
  }
  return json
}

export async function accountId(env) {
  if (env.ACCOUNT_ID) return env.ACCOUNT_ID
  const saved = await get(env, 'account')
  if (saved) return saved
  const accounts = (await call(env, 'GET', '/accounts?per_page=5')).result ?? []
  if (accounts.length !== 1) {
    throw new Problem('account', accounts.length
      ? 'This token can see more than one account. Create it from the account you want to use.'
      : "This token can't see your account. Create it again with the link.")
  }
  await set(env, 'account', accounts[0].id)
  return accounts[0].id
}

export const cf = async (env, method, path, body) =>
  (await call(env, method, `/accounts/${await accountId(env)}/${path}`, body)).result

export const graphql = async (env, query, variables = {}) =>
  (await call(env, 'POST', '/graphql', { query, variables: { ...variables, a: await accountId(env) } })).data?.viewer?.accounts?.[0]
