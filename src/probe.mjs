/**
 * Health is measured, never inferred from DNS records.
 *
 * Each cloud serves HEALTH_PATH from its API and reports which cloud it is:
 *   GET /api/health → { "platform": "aws" }
 * Hitting the API rather than a static file means CDN, function and routing all
 * have to work. Checking `platform` catches a cloud answering for the other one.
 */
export const USER_AGENT = 'portfolio-watchdog'

export async function probe(base, wantPlatform, { fetcher, path = '/api/health', pauseMs = 2000, timeoutMs = 7000 }) {
  // Two attempts: one dropped packet must not move a website.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetcher(`${base}${path}?t=${Date.now()}`, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': USER_AGENT } })
      if (res.ok) {
        const body = await res.json().catch(() => null)
        if (body && (!wantPlatform || body.platform === wantPlatform)) return { ok: true, platform: body.platform ?? null }
      }
    } catch {
      // network error or timeout: try again
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, pauseMs))
  }
  return { ok: false, platform: null }
}

/** The public site plus both clouds, probed directly and in parallel. */
export async function checkAll(env, opts) {
  const o = { ...opts, path: env.HEALTH_PATH || '/api/health' }
  const [site, aws, vercel] = await Promise.all([probe(env.SITE_URL, null, o), probe(env.AWS_URL, 'aws', o), probe(env.VERCEL_URL, 'vercel', o)])
  return { site, aws, vercel }
}
