export async function get(env, key) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first()
  return row ? JSON.parse(row.value) : null
}

export async function getAll(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key <> 'lock'").all()
  return Object.fromEntries(results.map(r => [r.key, JSON.parse(r.value)]))
}

export const set = (env, key, value) => env.DB.prepare(
  'INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2 WHERE value <> ?2',
).bind(key, JSON.stringify(value)).run()

export const unset = (env, key) => env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run()

// One job at a time, so the timer and an open setup page never create the same list twice.
export async function withLock(env, work) {
  const now = Date.now(), mine = String(now + 60000)
  const { meta } = await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('lock', ?1)
    ON CONFLICT (key) DO UPDATE SET value = ?1 WHERE CAST(value AS INTEGER) < ?2`).bind(mine, now).run()
  if (!meta.changes) return { busy: true }
  try { return await work() } finally {
    await env.DB.prepare("DELETE FROM settings WHERE key = 'lock' AND value = ?").bind(mine).run()
  }
}
