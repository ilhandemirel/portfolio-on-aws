/**
 * The failover policy. Pure functions: no network, no DNS, no GitHub, so every
 * outage scenario is a unit test (test/decide.test.mjs).
 *
 * Both the Cloudflare Worker (every 5 minutes) and the GitHub Actions job (which
 * acts) call the same `decide`, so they can never disagree about what to do.
 *
 * Input
 *   health = { site, aws, vercel }, each { ok, platform }
 *     site    what visitors get (the public domain, through DNS)
 *     aws     the CloudFront distribution, probed directly
 *     vercel  the Vercel deployment, probed directly
 *   ctx.failoverIssue  open "failover" issue ({ number, comments }) or null
 *   ctx.outageIssue    open "outage" issue ({ number }) or null
 *
 * Output: { switchTo, effects }
 *   switchTo  'aws' | 'vercel' | null: where DNS should point
 *   effects   applied in order:
 *     { type: 'open',    label, title, body }
 *     { type: 'comment', label, body }
 *     { type: 'close',   label, body }
 *     { type: 'alert',   subject, message }   second channel: e-mail through SNS
 *
 * Issues double as the state store, so the watchdog itself is stateless:
 *   failover  site was moved to Vercel. Stays open until AWS is back; its comment
 *             count is the number of healthy AWS checks seen so far.
 *   outage    the site is down and could not be fixed automatically.
 * While an issue is open the same event is never reported twice.
 */
export const BACK_AFTER = 3

/** Once a day the Worker triggers the job even when all is well, to prove it still can. */
export const SELF_TEST_HOUR = 5

export function decide(health, ctx) {
  const { site, aws, vercel } = health
  const { failoverIssue = null, outageIssue = null, backAfter = BACK_AFTER } = ctx ?? {}
  const effects = []
  let switchTo = null
  const open = (label, title, body) => effects.push({ type: 'open', label, title, body })
  const alert = (subject, message) => effects.push({ type: 'alert', subject, message })

  if (!site.ok && !aws.ok && vercel.ok) {
    // Primary is down, standby is healthy: fail over.
    switchTo = 'vercel'
    if (!failoverIssue) {
      const body = [
        'The site was unreachable and AWS did not answer; Vercel is healthy. DNS now points to Vercel.',
        '',
        `DNS returns to AWS after ${backAfter} healthy checks and this issue closes itself.`,
      ].join('\n')
      open('failover', 'AWS is down: site moved to Vercel', body)
      alert('AWS is down - site moved to Vercel', body)
    }
  } else if (!site.ok && aws.ok) {
    // AWS is fine but the site is not: DNS points at the wrong cloud.
    switchTo = 'aws'
    if (!outageIssue) {
      const body = 'The site was unreachable although AWS is healthy: DNS pointed elsewhere. DNS now points to AWS.'
      open('outage', 'Site was unreachable: DNS moved to AWS', body)
      alert('Site was unreachable - DNS moved to AWS', body)
    }
  } else if (!site.ok) {
    // Both clouds are down. Nothing to switch to, so the only useful act is to shout.
    if (!outageIssue) {
      const body = 'Neither AWS nor Vercel answers. DNS was left alone. The watchdog keeps checking and will switch to whichever cloud recovers first.'
      open('outage', 'SITE DOWN: neither AWS nor Vercel answers', body)
      alert('SITE DOWN - neither AWS nor Vercel answers', body)
    }
  } else {
    if (outageIssue) {
      effects.push({ type: 'close', label: 'outage', body: `The site is reachable again (served by ${site.platform ?? 'unknown'}).` })
      alert('Site is reachable again', `Served by ${site.platform ?? 'unknown'}.`)
    }
    if (site.platform === 'vercel' && aws.ok && failoverIssue) {
      // AWS is back. Do not rush: a flapping primary would bounce visitors around.
      const healthy = (failoverIssue.comments ?? 0) + 1
      if (healthy >= backAfter) {
        switchTo = 'aws'
        effects.push({ type: 'close', label: 'failover', body: `AWS passed ${backAfter} checks; DNS points to AWS again.` })
        alert('AWS recovered - site moved back to AWS', `AWS passed ${backAfter} checks. Vercel is on standby again.`)
      } else {
        effects.push({ type: 'comment', label: 'failover', body: `AWS healthy (${healthy}/${backAfter})` })
      }
    } else if (site.platform === 'aws' && failoverIssue) {
      // Someone switched back by hand. A stale issue would swallow the next failover alert.
      effects.push({ type: 'close', label: 'failover', body: 'The site is already served by AWS (switched back manually).' })
    }
    // site on Vercel without an issue = a deliberate manual switch: leave it alone.
  }

  return { switchTo, effects }
}

/** DNS could not be changed (revoked token, API error): the site stays down, so say so loudly. */
export function switchFailed(target, error, ctx) {
  if (ctx?.outageIssue) return { switchTo: null, effects: [] }
  const body = [`The site is unreachable and DNS could NOT be switched to ${target}.`, '', `Error: ${String(error).slice(0, 300)}`, '', 'Switch the apex and www records by hand.'].join('\n')
  return {
    switchTo: null,
    effects: [
      { type: 'open', label: 'outage', title: 'SITE DOWN: DNS switch failed', body },
      { type: 'alert', subject: 'SITE DOWN - DNS switch failed', message: body },
    ],
  }
}

/**
 * Should the Worker start the GitHub job now?
 *   'event'      the plan does something
 *   'self-test'  all is well; once a day, exercise the trigger path itself
 *   null         nothing to do (so no CI minutes are spent)
 */
export function triggerReason(plan, at) {
  const minute = at.getUTCMinutes()
  if (plan.switchTo || plan.effects.length) {
    // Recovery is counted every 10 minutes, not every 5: fail back slowly on purpose.
    const onlyCounting = !plan.switchTo && plan.effects.every((e) => e.type === 'comment')
    return onlyCounting && minute % 10 >= 5 ? null : 'event'
  }
  return at.getUTCHours() === SELF_TEST_HOUR && minute < 5 ? 'self-test' : null
}
