/**
 * The watchdog's clock: a Cloudflare Worker on a 5-minute Cron Trigger.
 *
 * It exists because GitHub's `schedule` event is best effort. A job scheduled
 * every 10 minutes ran only 3 to 8 times a day. The Worker keeps time and measures
 * health; when the shared policy says something must be done, it starts the GitHub
 * job, which holds the DNS token. The Worker itself cannot change DNS.
 *
 * Every tick also sends a heartbeat to AWS, so a dead clock raises an alarm. If
 * GitHub cannot be reached, the heartbeat carries that problem along.
 *
 * Vars: wrangler.toml. Secrets: GH_TOKEN (fine-grained, this repo only: Actions
 * read/write, Issues read) and HEARTBEAT_TOKEN.
 */
import { decide, triggerReason } from '../src/decide.mjs'
import { checkAll, USER_AGENT } from '../src/probe.mjs'

const WORKFLOW = 'watchdog.yml'

function github(env, fetcher, path, init = {}) {
  return fetcher(`https://api.github.com/repos/${env.GH_REPO}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': USER_AGENT,
    },
    signal: AbortSignal.timeout(8000),
  })
}

async function openIssues(env, fetcher) {
  const res = await github(env, fetcher, '/issues?state=open&per_page=100')
  if (!res.ok) throw new Error(`could not read GitHub issues (${res.status})`)
  const list = await res.json()
  const pick = (label) => {
    // The issues API returns pull requests too.
    const hit = list.find((x) => !x.pull_request && x.labels.some((l) => l.name === label))
    return hit ? { number: hit.number, comments: hit.comments } : null
  }
  return { failover: pick('failover'), outage: pick('outage') }
}

/** One tick. `opts` is for tests and the demo. */
export async function tick(env, at = new Date(), opts = {}) {
  // Keep fetch in a plain variable: calling it as a method (opts.fetcher(...)) makes
  // the Workers runtime throw "Illegal invocation".
  const { fetcher = (...a) => fetch(...a), pauseMs = 2000, log = console.log } = opts
  const health = await checkAll(env, { fetcher, pauseMs })

  const problems = []
  let issues = { failover: null, outage: null }
  try {
    issues = await openIssues(env, fetcher)
  } catch (err) {
    // Assume no open issue, so a real outage still triggers the job. The job reads
    // the issues itself and will not report the same event twice.
    problems.push(String(err?.message ?? err))
  }

  const reason = triggerReason(decide(health, { failoverIssue: issues.failover, outageIssue: issues.outage }), at)
  let dispatched = false
  if (reason) {
    try {
      const res = await github(env, fetcher, `/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) })
      dispatched = res.ok
      if (!res.ok) problems.push(`could not start the GitHub job (${res.status})`)
    } catch (err) {
      problems.push(`could not start the GitHub job (${err?.message ?? err})`)
    }
  }

  let beat = null
  if (health.aws.ok && env.HEARTBEAT_TOKEN) {
    try {
      const res = await fetcher(`${env.AWS_URL}/api/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
        body: JSON.stringify({ token: env.HEARTBEAT_TOKEN, source: 'cloudflare', ...(problems.length ? { problem: problems.join('; ') } : {}) }),
        signal: AbortSignal.timeout(8000),
      })
      beat = res.status
    } catch (err) {
      beat = String(err?.message ?? err)
    }
  }

  const result = { ...health, reason, dispatched, beat, problems }
  log(JSON.stringify({ at: at.toISOString(), ...result }))
  return result
}

export default {
  async scheduled(controller, env) {
    await tick(env, new Date(controller.scheduledTime))
  },
}
