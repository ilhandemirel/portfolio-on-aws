#!/usr/bin/env node
/**
 * Command-line entry for the GitHub Actions job (examples/github-actions-watchdog.yml).
 *
 *   node src/watchdog.mjs            check, switch DNS if needed, report
 *   node src/watchdog.mjs --dry-run  only print what would happen
 *
 * It runs outside AWS on purpose: if the whole AWS account is unavailable, so is
 * everything in it, including any failover logic. GitHub issues are the first alert
 * channel for the same reason. The e-mail text is only written to the job output;
 * a later workflow step sends it through SNS and may fail without consequences.
 *
 * Settings: see .env.example. GITHUB_REPOSITORY and GH_TOKEN come from Actions.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createDns, parseTargets } from './dns.mjs'
import { USER_AGENT } from './probe.mjs'
import { runWatchdog } from './run.mjs'

const env = process.env
const dryRun = process.argv.includes('--dry-run')
for (const key of ['SITE_URL', 'AWS_URL', 'VERCEL_URL', 'CF_API_TOKEN', 'CF_ZONE_NAME', 'HOSTING_TARGETS']) {
  if (!env[key]) {
    console.error(`${key} is not set (see .env.example)`)
    process.exit(2)
  }
}

const repo = env.GITHUB_REPOSITORY
const owner = repo?.split('/')[0]
const gh = (...args) => execFileSync('gh', [...args, '--repo', repo], { encoding: 'utf8' }).trim()

/** Issues through the gh CLI, which every GitHub runner has. Without a repo: nothing open, nothing written. */
const issues = {
  find(label) {
    if (!repo) return null
    try {
      const [hit] = JSON.parse(gh('issue', 'list', '--label', label, '--state', 'open', '--limit', '1', '--json', 'number,comments'))
      return hit ? { number: hit.number, comments: hit.comments.length } : null
    } catch (err) {
      console.warn(`could not read issues: ${String(err?.message ?? err).split('\n')[0]}`)
      return null
    }
  },
  // Mentioning the owner makes GitHub send the e-mail, whatever the watch settings are.
  open: (label, title, body) => repo && gh('issue', 'create', '--label', label, '--title', title, '--body', `${body}\n\n@${owner}`),
  comment: (number, body) => repo && gh('issue', 'comment', String(number), '--body', body),
  close: (number, body) => repo && gh('issue', 'close', String(number), '--comment', body),
}

const dns = createDns({ token: env.CF_API_TOKEN, zone: env.CF_ZONE_NAME, targets: parseTargets(env.HOSTING_TARGETS) })
const { health, alerts, failed } = await runWatchdog({ env, dns, issues, dryRun })

if (health.aws.ok && env.HEARTBEAT_TOKEN && !dryRun) {
  await fetch(`${env.AWS_URL}/api/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify({ token: env.HEARTBEAT_TOKEN, source: 'github' }),
    signal: AbortSignal.timeout(8000),
  }).catch((err) => console.warn(`heartbeat failed: ${err?.message ?? err}`))
}

if (alerts.length && env.GITHUB_OUTPUT && !dryRun) {
  const message = alerts.map((a) => `${a.subject}\n\n${a.message}`).join('\n\n---\n\n')
  appendFileSync(env.GITHUB_OUTPUT, `alert_subject=${alerts[0].subject.slice(0, 99)}\nalert_message<<__EOF_ALERT__\n${message}\n__EOF_ALERT__\n`)
}

// A red run is one more signal: GitHub e-mails about failed jobs.
if (failed) process.exit(1)
