/**
 * The three endpoints both clouds need. Framework-free: a request is
 * { headers, body }, a response is { status, body }, so the same code sits behind
 * a Lambda Function URL and a Vercel function.
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/** Constant-time comparison; hashing first hides the length as well. */
function secretEqual(a, b) {
  const digest = (s) => createHash('sha256').update(String(s)).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/** GET /api/health: says which cloud is answering. Must not be cached by the CDN. */
export const health = (env) => ({ status: 200, body: { platform: env.PLATFORM } })

/**
 * POST /api/heartbeat, on AWS only. The log lines become CloudWatch metrics
 * (infra/cloudwatch.json), so a silent watchdog raises an alarm.
 */
export function heartbeat(req, env, log = console.log) {
  if (!env.HEARTBEAT_TOKEN) return { status: 503, body: { error: 'heartbeat disabled' } }
  if (!secretEqual(req.body?.token ?? '', env.HEARTBEAT_TOKEN)) return { status: 401, body: { error: 'unauthorized' } }
  const source = String(req.body.source ?? '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 16) || 'unknown'
  log(`WATCHDOG_BEAT ${source}`)
  // One printable line, whatever was sent: no forged log entries.
  const problem = String(req.body.problem ?? '').replace(/[^\x20-\x7E]/g, '?').trim().slice(0, 200)
  if (problem) log(`WATCHDOG_PROBLEM ${problem}`)
  return { status: 204, body: null }
}

/**
 * Keeps the standby worth failing over to: whatever is published on one cloud is
 * pushed to the other. A failed copy is reported but never fails the publish.
 */
export async function mirrorTo(content, env, fetcher = (...a) => fetch(...a)) {
  if (!env.MIRROR_URL || !env.MIRROR_SECRET) return { mirrored: false, note: 'mirror not configured' }
  try {
    const res = await fetcher(env.MIRROR_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mirror-secret': env.MIRROR_SECRET },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(8000),
    })
    return { mirrored: res.ok, note: res.ok ? 'other cloud updated' : `other cloud answered ${res.status}` }
  } catch (err) {
    return { mirrored: false, note: String(err?.message ?? err) }
  }
}

/**
 * POST /api/mirror: the receiving side. It stores and stops there; mirroring
 * onwards would bounce the copy between the clouds forever.
 */
export async function receiveMirror(req, env, { validate, write }) {
  if (!env.MIRROR_SECRET) return { status: 503, body: { error: 'mirror disabled' } }
  if (!secretEqual(req.headers?.['x-mirror-secret'] ?? '', env.MIRROR_SECRET)) return { status: 401, body: { error: 'unauthorized' } }
  if (!validate(req.body?.content)) return { status: 422, body: { error: 'invalid content' } }
  await write(req.body.content)
  return { status: 200, body: { ok: true, platform: env.PLATFORM } }
}
