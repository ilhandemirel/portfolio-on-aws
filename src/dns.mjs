/**
 * The switch itself: rewrites the apex and www records on Cloudflare DNS.
 *
 * Cloudflare is DNS only here (proxied: false). With the proxy on, a second CDN
 * would sit in front of CloudFront and health checks would measure the wrong thing.
 *
 * targets:
 *   { "aws":    { "@":   { "type": "CNAME", "value": "dxxxx.cloudfront.net" },
 *                 "www": { "type": "CNAME", "value": "dxxxx.cloudfront.net" } },
 *     "vercel": { "@":   { "type": "A",     "value": "192.0.2.10" },
 *                 "www": { "type": "CNAME", "value": "cname.example.net" } } }
 */
const API = 'https://api.cloudflare.com/client/v4'
const TTL = 60 // the lowest Cloudflare allows: resolvers follow the switch within about a minute
const PLATFORMS = ['aws', 'vercel']
const HOSTS = ['@', 'www']

export function parseTargets(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('HOSTING_TARGETS is not valid JSON')
  }
  for (const p of PLATFORMS) {
    for (const h of HOSTS) {
      const rec = parsed?.[p]?.[h]
      if (!rec?.type || !rec?.value) throw new Error(`HOSTING_TARGETS is missing ${p}.${h} (type and value)`)
    }
  }
  return parsed
}

/** token: Cloudflare API token limited to Zone:DNS:Edit on this one zone. */
export function createDns({ token, zone, targets, fetcher = (...a) => fetch(...a) }) {
  if (!token) throw new Error('CF_API_TOKEN is not set')
  if (!zone) throw new Error('CF_ZONE_NAME is not set')

  async function cf(path, init = {}) {
    const res = await fetcher(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.success === false) throw new Error(data?.errors?.map((e) => e.message).join('; ') || `Cloudflare ${res.status}`)
    return data.result
  }

  const fqdn = (host) => (host === '@' ? zone : `${host}.${zone}`)

  async function zoneId() {
    const zones = await cf(`/zones?name=${encodeURIComponent(zone)}`)
    if (!zones?.length) throw new Error(`Cloudflare zone not found: ${zone}`)
    return zones[0].id
  }

  /** Address records only: MX, TXT and the rest of the zone are never touched. */
  async function recordsFor(zid, host) {
    const all = await cf(`/zones/${zid}/dns_records?name=${encodeURIComponent(fqdn(host))}&per_page=100`)
    return all.filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type))
  }

  return {
    /** Which cloud DNS points to right now: 'aws', 'vercel' or 'unknown'. */
    async current() {
      const live = await recordsFor(await zoneId(), '@')
      return PLATFORMS.find((p) => live.some((r) => r.type === targets[p]['@'].type && r.content === targets[p]['@'].value)) ?? 'unknown'
    },

    /**
     * Points DNS at `target`. Safe to repeat: records that are already right stay.
     * The apex changes type between clouds (CNAME on AWS, A on Vercel) and the two
     * cannot coexist, so the old record has to go before the new one is created. If
     * the create fails in between, the next run finds no record and creates it.
     */
    async switchTo(target) {
      if (!PLATFORMS.includes(target)) throw new Error('target must be "aws" or "vercel"')
      const zid = await zoneId()
      const changed = []
      for (const host of HOSTS) {
        const want = targets[target][host]
        const records = await recordsFor(zid, host)
        const keep = records.find((r) => r.type === want.type)
        for (const r of records) {
          if (r.id === keep?.id) continue
          await cf(`/zones/${zid}/dns_records/${r.id}`, { method: 'DELETE' })
          changed.push(`delete ${r.type} ${fqdn(host)} -> ${r.content}`)
        }
        if (keep && keep.content === want.value && keep.proxied === false && keep.ttl === TTL) continue
        const body = JSON.stringify({ type: want.type, name: fqdn(host), content: want.value, ttl: TTL, proxied: false })
        await cf(`/zones/${zid}/dns_records${keep ? `/${keep.id}` : ''}`, { method: keep ? 'PUT' : 'POST', body })
        changed.push(`${keep ? 'update' : 'create'} ${want.type} ${fqdn(host)} -> ${want.value}`)
      }
      return changed
    },
  }
}
