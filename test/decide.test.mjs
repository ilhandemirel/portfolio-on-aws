import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decide, switchFailed, triggerReason, SELF_TEST_HOUR } from '../src/decide.mjs'

const up = (platform) => ({ ok: true, platform })
const down = { ok: false, platform: null }
const healthy = { site: up('aws'), aws: up('aws'), vercel: up('vercel') }
const onVercel = { site: up('vercel'), aws: up('aws'), vercel: up('vercel') }
const bothDown = { site: down, aws: down, vercel: down }
const awsDown = { site: down, aws: down, vercel: up('vercel') }
const kinds = (plan) => plan.effects.map((e) => (e.label ? `${e.type}:${e.label}` : e.type))

test('all healthy: do nothing', () => {
  assert.deepEqual(decide(healthy, {}), { switchTo: null, effects: [] })
})

test('AWS down, Vercel healthy: fail over and report', () => {
  const plan = decide(awsDown, {})
  assert.equal(plan.switchTo, 'vercel')
  assert.deepEqual(kinds(plan), ['open:failover', 'alert'])
})

test('same outage, next run: switch again if needed, but do not report twice', () => {
  const plan = decide(awsDown, { failoverIssue: { number: 1, comments: 0 } })
  assert.equal(plan.switchTo, 'vercel')
  assert.deepEqual(plan.effects, [])
})

test('both clouds down: leave DNS alone, report once', () => {
  const plan = decide(bothDown, {})
  assert.equal(plan.switchTo, null)
  assert.deepEqual(kinds(plan), ['open:outage', 'alert'])
  assert.deepEqual(decide(bothDown, { outageIssue: { number: 2 } }).effects, [])
})

test('site down but AWS healthy: point DNS at AWS', () => {
  const plan = decide({ site: down, aws: up('aws'), vercel: down }, {})
  assert.equal(plan.switchTo, 'aws')
  assert.deepEqual(kinds(plan), ['open:outage', 'alert'])
})

test('AWS is back: return only after three healthy checks', () => {
  const at = (comments) => decide(onVercel, { failoverIssue: { number: 1, comments } })
  assert.deepEqual([at(0).switchTo, kinds(at(0))], [null, ['comment:failover']])
  assert.deepEqual([at(1).switchTo, kinds(at(1))], [null, ['comment:failover']])
  assert.deepEqual([at(2).switchTo, kinds(at(2))], ['aws', ['close:failover', 'alert']])
})

test('AWS still down while on Vercel: wait', () => {
  const plan = decide({ ...onVercel, aws: down }, { failoverIssue: { number: 1, comments: 1 } })
  assert.deepEqual(plan, { switchTo: null, effects: [] })
})

test('moved to Vercel by hand (no issue): respect it', () => {
  assert.deepEqual(decide(onVercel, {}), { switchTo: null, effects: [] })
})

test('moved back to AWS by hand: close the stale issue so it cannot hide the next failover', () => {
  assert.deepEqual(kinds(decide(healthy, { failoverIssue: { number: 1, comments: 0 } })), ['close:failover'])
})

test('outage over: close and report', () => {
  assert.deepEqual(kinds(decide(healthy, { outageIssue: { number: 2 } })), ['close:outage', 'alert'])
})

test('DNS switch failed: report with the reason, once', () => {
  const plan = switchFailed('vercel', new Error('Invalid API Token'), {})
  assert.deepEqual(kinds(plan), ['open:outage', 'alert'])
  assert.match(plan.effects[0].body, /Invalid API Token/)
  assert.deepEqual(switchFailed('vercel', 'x', { outageIssue: { number: 3 } }).effects, [])
})

test('alert subjects are valid SNS subjects (printable ASCII, under 100 characters)', () => {
  const plans = [decide(awsDown, {}), decide(bothDown, {}), decide({ ...bothDown, aws: up('aws') }, {}), decide(healthy, { outageIssue: { number: 1 } }), decide(onVercel, { failoverIssue: { number: 1, comments: 2 } }), switchFailed('aws', 'x', {})]
  for (const e of plans.flatMap((p) => p.effects).filter((e) => e.type === 'alert')) assert.match(e.subject, /^[\x20-\x7E]{1,99}$/)
})

const at = (hhmm) => new Date(`2026-01-01T${hhmm}:00Z`)

test('trigger: silent while healthy, except one self-test a day', () => {
  const idle = decide(healthy, {})
  const hh = String(SELF_TEST_HOUR).padStart(2, '0')
  assert.equal(triggerReason(idle, at('14:35')), null)
  assert.equal(triggerReason(idle, at(`${hh}:00`)), 'self-test')
  assert.equal(triggerReason(idle, at(`${hh}:05`)), null)
})

test('trigger: an outage starts the job on any tick; recovery is counted every 10 minutes', () => {
  for (const t of ['14:30', '14:35']) assert.equal(triggerReason(decide(awsDown, {}), at(t)), 'event')
  const counting = decide(onVercel, { failoverIssue: { number: 1, comments: 0 } })
  assert.equal(triggerReason(counting, at('14:30')), 'event')
  assert.equal(triggerReason(counting, at('14:35')), null)
})
