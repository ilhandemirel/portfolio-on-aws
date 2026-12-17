/**
 * An outage from start to finish, in a second and without any account:
 *   npm run demo
 * The Worker ticks every 5 (simulated) minutes and starts the watchdog when needed.
 */
import { createDns } from '../src/dns.mjs'
import { runWatchdog } from '../src/run.mjs'
import { tick } from '../worker/worker.mjs'
import { createWorld, env, targets } from './world.mjs'

const world = createWorld()
const { fetcher } = world
const dns = createDns({ token: 'cf-test', zone: 'example.com', targets, fetcher })

const script = {
  '14:10': ['AWS goes down', () => (world.up.aws = false)],
  '14:25': ['Vercel goes down too', () => (world.up.vercel = false)],
  '14:35': ['Vercel recovers', () => (world.up.vercel = true)],
  '14:45': ['AWS recovers', () => (world.up.aws = true)],
}

const start = Date.UTC(2026, 0, 1, 14, 0)
for (let minute = 0; minute <= 80; minute += 5) {
  const at = new Date(start + minute * 60000)
  const clock = at.toISOString().slice(11, 16)
  if (script[clock]) {
    console.log(`\n        *** ${script[clock][0]} ***`)
    script[clock][1]()
  }
  const { dispatched, reason } = await tick(env, at, { fetcher, pauseMs: 0, log: () => {} })
  const lines = []
  if (dispatched) await runWatchdog({ env, dns, issues: world.tracker, fetcher, pauseMs: 0, log: (l) => lines.push(l) })
  const serving = world.servedBy()
  console.log(`${clock}   visitors: ${world.up[serving] ? `served by ${serving}` : 'SITE DOWN'}${dispatched ? `   [watchdog started: ${reason}]` : ''}`)
  for (const l of lines.slice(1)) console.log(`          ${l.split('\n')[0]}`)
}
