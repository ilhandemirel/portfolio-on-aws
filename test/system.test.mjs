/** Probe + policy + DNS + Worker together, against the in-memory world of the demo. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDns, parseTargets } from '../src/dns.mjs'
import { runWatchdog } from '../src/run.mjs'
import { probe } from '../src/probe.mjs'
import { tick } from '../worker/worker.mjs'
import { createWorld, env, targets } from '../demo/world.mjs'

const quiet = () => {}
function setup() {
  const world = createWorld()
  const { fetcher } = world
  const dns = createDns({ token: 'cf-test', zone: 'example.com', targets, fetcher })
  return {
    world,
    dns,
    run: (extra) => runWatchdog({ env, dns, issues: world.tracker, fetcher, pauseMs: 0, log: quiet, ...extra }),
    tick: (hhmm = '14:35') => tick(env, new Date(`2026-01-01T${hhmm}:00Z`), { fetcher, pauseMs: 0, log: quiet }),
    sent: (part) => world.calls.filter((c) => c.path.includes(part)),
  }
}

test('failover end to end: one run and visitors are on Vercel', async () => {
  const { world, dns, run } = setup()
  world.up.aws = false
  const r = await run()
  assert.equal(r.failed, false)
  assert.equal(world.servedBy(), 'vercel')
  assert.equal(await dns.current(), 'vercel')
  assert.deepEqual(world.issues.map((i) => i.labels[0].name), ['failover'])
})

test('DNS switch: idempotent, never proxied, leaves mail records alone', async () => {
  const { world, dns } = setup()
  assert.ok((await dns.switchTo('vercel')).length > 0)
  assert.deepEqual(await dns.switchTo('vercel'), [], 'second switch changes nothing')
  assert.ok(world.records.some((r) => r.type === 'MX'))
  assert.ok(world.records.every((r) => r.proxied === false))
  await assert.rejects(dns.switchTo('azure'), /target/)
})

test('DNS switch interrupted between delete and create: reported, and the next run heals it', async () => {
  const { world, run } = setup()
  world.up.aws = false
  world.dnsFails = (method) => method === 'POST'
  const first = await run()
  assert.equal(first.failed, true)
  assert.equal(world.servedBy(), null, 'the apex record is gone')
  assert.match(first.alerts[0].subject, /DNS switch failed/)

  world.dnsFails = null
  const second = await run()
  assert.equal(second.failed, false)
  assert.equal(world.servedBy(), 'vercel')
})

test('dry run changes nothing', async () => {
  const { world, run } = setup()
  world.up.aws = false
  const before = structuredClone(world.records)
  assert.equal((await run({ dryRun: true })).plan.switchTo, 'vercel')
  assert.deepEqual(world.records, before)
  assert.deepEqual(world.issues, [])
})

test('an issue that cannot be opened does not stop the switch, but the run turns red', async () => {
  const { world, run } = setup()
  world.up.aws = false
  world.tracker.open = () => {
    throw new Error('GitHub is down')
  }
  const r = await run()
  assert.equal(world.servedBy(), 'vercel')
  assert.equal(r.failed, true)
  assert.equal(r.alerts.length, 1)
})

test('probe: a cloud answering for the other one does not count as healthy', async () => {
  const { world } = setup()
  assert.deepEqual(await probe(env.AWS_URL, 'vercel', { fetcher: world.fetcher, pauseMs: 0 }), { ok: false, platform: null })
})

test('probe: one lost request is not an outage', async () => {
  let n = 0
  const flaky = async () => {
    if (n++ === 0) throw new Error('connection reset')
    return Response.json({ platform: 'aws' })
  }
  assert.equal((await probe('https://x.example', 'aws', { fetcher: flaky, pauseMs: 0 })).ok, true)
})

test('worker: healthy means a heartbeat and nothing else; each secret goes to one place', async () => {
  const s = setup()
  const r = await s.tick()
  assert.deepEqual([r.dispatched, r.beat, r.problems], [false, 204, []])
  assert.equal(s.sent('/dispatches').length, 0)
  for (const c of s.world.calls) {
    assert.equal(c.auth === 'Bearer gh-test', c.host === 'api.github.com', c.url)
    assert.equal(c.body?.token === 'beat-test', c.path === '/api/heartbeat', c.url)
  }
})

test('worker: an AWS outage starts the job; no heartbeat is possible', async () => {
  const s = setup()
  s.world.up.aws = false
  assert.equal((await s.tick()).dispatched, true)
  assert.equal(s.sent('/heartbeat').length, 0)
})

test('worker: a revoked GitHub token is reported through the heartbeat', async () => {
  const s = setup()
  s.world.github = 401
  assert.equal((await s.tick()).dispatched, false)
  assert.match(s.sent('/heartbeat')[0].body.problem, /issues \(401\)/)
})

test('worker: pull requests are not mistaken for incident issues', async () => {
  const s = setup()
  s.world.issues.push({ number: 9, state: 'open', labels: [{ name: 'outage' }], comments: 0, pull_request: {} })
  assert.equal((await s.tick()).dispatched, false)
})

test('targets: a half-filled configuration is rejected up front', () => {
  assert.deepEqual(parseTargets(JSON.stringify(targets)), targets)
  assert.throws(() => parseTargets('{'), /not valid JSON/)
  assert.throws(() => parseTargets(JSON.stringify({ aws: targets.aws })), /vercel\.@/)
})
