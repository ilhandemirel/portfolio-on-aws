import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { cost } from '../src/cost.mjs'

/* ------------------------------------------------------------ edge router */

const source = readFileSync(new URL('../infra/cloudfront/router.js', import.meta.url), 'utf8')
const route = (uri) => {
  const out = runInNewContext(`${source}\nhandler(event)`, { event: { request: { uri } }, decodeURIComponent })
  return out.statusCode ?? out.uri
}

test('router: app routes, prerendered pages and files', () => {
  assert.equal(route('/'), '/')
  assert.equal(route('/privacy/'), '/index.html')
  assert.equal(route('/projects/my-app'), '/projects/my-app/index.html')
  assert.equal(route('/assets/index-abc.js'), '/assets/index-abc.js')
  assert.equal(route('/made-up'), '/made-up', 'left alone, so the visitor gets a real 404')
})

test('router: private objects stay private however the path is written', () => {
  for (const uri of ['/private/log.json', '/%70rivate/log.json', '/PRIVATE/log.json', '//private/log.json', '/%2Fprivate/log.json']) assert.equal(route(uri), 404, uri)
  assert.equal(route('/%E0%A4%A'), 400, 'broken encoding')
})

/* ------------------------------------------------------------ cost badge */

class Command {
  constructor(input) {
    this.input = input
  }
}
function setup(cached = null, fail = false) {
  const asked = []
  let saved = cached
  const client = {
    async send(cmd) {
      asked.push(cmd.input)
      if (fail) throw new Error('AccessDenied')
      return {
        ResultsByTime: [
          { TimePeriod: { Start: '2026-02-01' }, Total: { UnblendedCost: { Amount: '0.2549' } } },
          { TimePeriod: { Start: '2026-03-01' }, Total: { UnblendedCost: { Amount: '0.1' } } },
        ],
      }
    },
  }
  return { asked, deps: { client, Command }, store: { read: async () => saved, write: async (v) => void (saved = v) } }
}
const at = (iso) => new Date(iso)

test('cost: asked once, then served from the cache for a week', async () => {
  const { asked, deps, store } = setup()
  const first = await cost(deps, store, at('2026-03-10T00:00:00Z'))
  assert.deepEqual([first.body.lastMonth, first.body.thisMonthSoFar, first.body.cached], [0.25, 0.1, false])
  assert.deepEqual(asked[0].TimePeriod, { Start: '2026-02-01', End: '2026-03-11' })
  assert.equal((await cost(deps, store, at('2026-03-16T00:00:00Z'))).body.cached, true)
  assert.equal(asked.length, 1)
  await cost(deps, store, at('2026-03-18T00:00:00Z'))
  assert.equal(asked.length, 2)
})

test('cost: a new month refreshes early', async () => {
  const { asked, deps, store } = setup({ at: '2026-02-28T00:00:00Z', lastMonth: 9 })
  assert.equal((await cost(deps, store, at('2026-03-01T01:00:00Z'))).body.lastMonth, 0.25)
  assert.equal(asked.length, 1)
})

test('cost: Cost Explorer down means the old figure, or an honest 503', async () => {
  const old = setup({ at: '2026-01-05T00:00:00Z', lastMonth: 0.3 }, true)
  assert.deepEqual((await cost(old.deps, old.store, at('2026-03-01T00:00:00Z'))).body, { at: '2026-01-05T00:00:00Z', lastMonth: 0.3, cached: true, stale: true })
  const none = setup(null, true)
  assert.equal((await cost(none.deps, none.store)).status, 503)
})
