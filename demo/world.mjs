/**
 * A tiny fake internet: two clouds, Cloudflare DNS and GitHub issues, all in memory.
 * Everything talks to it through one `fetcher`, so the demo and the tests run the
 * real probe, policy, DNS and Worker code.
 */
export const targets = {
  aws: { '@': { type: 'CNAME', value: 'd111.cloudfront.example' }, www: { type: 'CNAME', value: 'd111.cloudfront.example' } },
  vercel: { '@': { type: 'A', value: '192.0.2.10' }, www: { type: 'CNAME', value: 'cname.vercel.example' } },
}

export const env = {
  SITE_URL: 'https://example.com',
  AWS_URL: 'https://d111.cloudfront.example',
  VERCEL_URL: 'https://standby.vercel.example',
  GH_REPO: 'owner/repo',
  GH_TOKEN: 'gh-test',
  HEARTBEAT_TOKEN: 'beat-test',
}

export function createWorld() {
  let id = 0
  const record = (name, rec) => ({ id: `r${++id}`, name, type: rec.type, content: rec.value, ttl: 60, proxied: false })
  const world = {
    up: { aws: true, vercel: true },
    github: 200, // status GitHub answers with
    dnsFails: null, // (method) => boolean
    records: [record('example.com', targets.aws['@']), record('www.example.com', targets.aws.www), { id: 'mx', name: 'example.com', type: 'MX', content: 'mail.example.com', ttl: 300, proxied: false }],
    issues: [],
    calls: [],
  }

  const json = (status, body) => new Response(body === null ? null : JSON.stringify(body), { status })
  const serve = (platform) => (platform && world.up[platform] ? json(200, { platform }) : json(503, { error: 'down' }))
  /** What a visitor's resolver would do: follow the apex record to a cloud. */
  world.servedBy = () => {
    const apex = world.records.find((r) => r.name === 'example.com' && r.type !== 'MX')
    return Object.keys(targets).find((p) => targets[p]['@'].value === apex?.content) ?? null
  }

  function cloudflare(url, method, body) {
    if (world.dnsFails?.(method)) return json(403, { success: false, errors: [{ message: 'Invalid API Token' }] })
    const ok = (result) => json(200, { success: true, result })
    if (url.pathname.endsWith('/zones')) return ok([{ id: 'z1' }])
    const rid = /dns_records\/(.+)$/.exec(url.pathname)?.[1]
    if (method === 'GET') return ok(world.records.filter((r) => r.name === url.searchParams.get('name')))
    if (method === 'DELETE') world.records = world.records.filter((r) => r.id !== rid)
    if (method === 'PUT') world.records = world.records.map((r) => (r.id === rid ? { id: rid, ...body } : r))
    if (method === 'POST') {
      // Like the real thing: a CNAME cannot share its name with an address record.
      const clash = world.records.some((r) => r.name === body.name && ['A', 'AAAA', 'CNAME'].includes(r.type) && (r.type === 'CNAME' || body.type === 'CNAME'))
      if (clash) return json(400, { success: false, errors: [{ message: 'record conflict' }] })
      world.records.push({ id: `r${++id}`, ...body })
    }
    return ok({ id: rid ?? `r${id}` })
  }

  // Like the Workers runtime, refuse to be called as a method.
  world.fetcher = async function (input, init = {}) {
    if (this !== undefined) throw new TypeError('Illegal invocation')
    const url = new URL(input)
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    world.calls.push({ url: url.href, host: url.host, path: url.pathname, method, body, auth: init.headers?.authorization ?? null })
    if (url.host === 'api.cloudflare.com') return cloudflare(url, method, body)
    if (url.host === 'api.github.com') {
      if (world.github !== 200) return json(world.github, { message: 'Bad credentials' })
      return url.pathname.endsWith('/dispatches') ? json(204, null) : json(200, world.issues.filter((i) => i.state === 'open'))
    }
    if (url.pathname === '/api/heartbeat') return json(204, null)
    if (url.host === 'example.com') return serve(world.servedBy())
    return serve(url.host === 'd111.cloudfront.example' ? 'aws' : 'vercel')
  }

  const byNumber = (n) => world.issues.find((i) => i.number === n)
  world.tracker = {
    find(label) {
      const hit = world.issues.find((i) => i.state === 'open' && i.labels[0].name === label)
      return hit ? { number: hit.number, comments: hit.comments } : null
    },
    open: (label, title) => void world.issues.push({ number: world.issues.length + 1, state: 'open', labels: [{ name: label }], title, comments: 0 }),
    comment: (n) => void byNumber(n).comments++,
    close: (n) => void (byNumber(n).state = 'closed'),
  }
  return world
}
