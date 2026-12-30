// The dashboard address lives only in this browser. Nothing here talks to a server.
const KEY = 'cloudnope.dashboard'

// Returns the https origin, or null for anything else. Typed addresses may leave out https://.
export function clean(text, typed) {
  let s = String(text ?? '').trim()
  if (typed && !/^[a-z][a-z\d+.-]*:(?!\d)/i.test(s)) s = 'https://' + s
  if (!/^https:\/\//i.test(s)) return null
  let url
  try { url = new URL(s) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) return null
  // Saving this site as the dashboard would send /setup in circles.
  if (/^(www\.)?cloudnope\.com\.?$/.test(url.hostname) || url.origin === location.origin) return null
  return url.origin
}

export function saved() {
  try { return clean(localStorage.getItem(KEY)) } catch { return null }
}
export function save(origin) {
  try { localStorage.setItem(KEY, origin); return true } catch { return false }
}
export function forget() {
  try { localStorage.removeItem(KEY) } catch { /* Nothing was saved. */ }
}
