/**
 * One watchdog run: measure → decide → act. DNS and the issue tracker are passed
 * in, so the demo and the tests run exactly this code against fakes.
 *
 * issues: { find(label), open(label, title, body), comment(number, body), close(number, body) }
 */
import { checkAll } from './probe.mjs'
import { decide, switchFailed } from './decide.mjs'

export async function runWatchdog({ env, dns, issues, fetcher = (...a) => fetch(...a), pauseMs = 3000, dryRun = false, log = console.log }) {
  const health = await checkAll(env, { fetcher, pauseMs })
  const word = (h) => (h.ok ? 'up' : 'DOWN')
  log(`site: ${word(health.site)}${health.site.ok ? ` (${health.site.platform})` : ''} | aws: ${word(health.aws)} | vercel: ${word(health.vercel)}`)

  const open = { failover: await issues.find('failover'), outage: await issues.find('outage') }
  let plan = decide(health, { failoverIssue: open.failover, outageIssue: open.outage })
  let failed = false

  // DNS first, then the reporting: visitors matter more than the paperwork.
  if (plan.switchTo) {
    log(`DNS -> ${plan.switchTo}${dryRun ? ' (dry run)' : ''}`)
    if (!dryRun) {
      try {
        for (const line of await dns.switchTo(plan.switchTo)) log(`  ${line}`)
      } catch (err) {
        log(`DNS SWITCH FAILED: ${err?.message ?? err}`)
        plan = switchFailed(plan.switchTo, err?.message ?? err, { outageIssue: open.outage })
        failed = true
      }
    }
  }

  const alerts = []
  for (const e of plan.effects) {
    log(`  ${e.type}: ${e.subject ?? e.title ?? e.body}`)
    if (e.type === 'alert') alerts.push(e)
    if (dryRun || e.type === 'alert') continue
    try {
      if (e.type === 'open') await issues.open(e.label, e.title, e.body)
      if (e.type === 'comment') await issues.comment(open[e.label].number, e.body)
      if (e.type === 'close') await issues.close(open[e.label].number, e.body)
    } catch (err) {
      // The alert path itself broke: keep going, but turn the run red.
      log(`ISSUE UPDATE FAILED: ${err?.message ?? err}`)
      failed = true
    }
  }
  if (!plan.switchTo && !plan.effects.length) log('nothing to do')
  return { health, plan, alerts, failed }
}
