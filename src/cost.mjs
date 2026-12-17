/**
 * GET /api/cost: the real hosting cost shown in the site's footer.
 *
 * Every Cost Explorer request costs $0.01, so a public page must never call it per
 * visit. The answer is kept in S3 for a week: about four requests a month.
 *
 * Deps: { client, Command } come from @aws-sdk/client-cost-explorer (us-east-1 only);
 * store is { read(), write(value) }, one JSON object in S3.
 */
const TTL_MS = 7 * 86400000
const day = (d) => d.toISOString().slice(0, 10)

export async function fetchCost({ client, Command }, now = new Date()) {
  const monthStart = (back) => day(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)))
  const out = await client.send(
    new Command({
      TimePeriod: { Start: monthStart(1), End: day(new Date(now.getTime() + 86400000)) }, // End is exclusive
      Granularity: 'MONTHLY',
      Metrics: ['UnblendedCost'],
    }),
  )
  const usd = (start) => {
    const row = out.ResultsByTime?.find((r) => r.TimePeriod?.Start === start)
    return row ? Number(Number(row.Total?.UnblendedCost?.Amount ?? 0).toFixed(2)) : null
  }
  return { currency: 'USD', thisMonthSoFar: usd(monthStart(0)), lastMonth: usd(monthStart(1)), at: now.toISOString() }
}

export async function cost(deps, store, now = new Date()) {
  const cached = await store.read().catch(() => null)
  // A new month refreshes early: otherwise "last month" would be wrong for days.
  const sameMonth = cached?.at?.slice(0, 7) === now.toISOString().slice(0, 7)
  if (sameMonth && now - Date.parse(cached.at) < TTL_MS) return { status: 200, body: { ...cached, cached: true } }
  try {
    const fresh = await fetchCost(deps, now)
    await store.write(fresh).catch(() => {}) // a failed cache write must not hide the answer
    return { status: 200, body: { ...fresh, cached: false } }
  } catch {
    if (cached) return { status: 200, body: { ...cached, cached: true, stale: true } }
    return { status: 503, body: { error: 'cost unavailable' } }
  }
}
