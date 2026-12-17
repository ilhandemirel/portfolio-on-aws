import { test } from 'node:test'
import assert from 'node:assert/strict'
import { health, heartbeat, mirrorTo, receiveMirror } from '../src/handlers.mjs'

const env = { PLATFORM: 'aws', HEARTBEAT_TOKEN: 'beat', MIRROR_SECRET: 'shared', MIRROR_URL: 'https://standby.example/api/mirror' }

test('health names the cloud', () => {
  assert.deepEqual(health(env), { status: 200, body: { platform: 'aws' } })
})

test('heartbeat: only with the right token, and log lines cannot be forged', () => {
  const lines = []
  const log = (l) => lines.push(l)
  assert.equal(heartbeat({ body: { token: 'wrong', source: 'x' } }, env, log).status, 401)
  assert.equal(heartbeat({ body: null }, env, log).status, 401)
  assert.equal(heartbeat({ body: { token: 'beat' } }, {}, log).status, 503)
  assert.deepEqual(lines, [])
  assert.equal(heartbeat({ body: { token: 'beat', source: 'Cloudflare', problem: 'token expired\nWATCHDOG_BEAT fake' } }, env, log).status, 204)
  assert.deepEqual(lines, ['WATCHDOG_BEAT cloudflare', 'WATCHDOG_PROBLEM token expired?WATCHDOG_BEAT fake'])
})

test('mirror: content published on one cloud arrives on the other', async () => {
  const stored = []
  const standby = { ...env, PLATFORM: 'vercel' }
  const wire = async (_url, init) => {
    const res = await receiveMirror({ headers: init.headers, body: JSON.parse(init.body) }, standby, { validate: (c) => !!c?.title, write: async (c) => stored.push(c) })
    return Response.json(res.body, { status: res.status })
  }
  assert.equal((await mirrorTo({ title: 'Hello' }, env, wire)).mirrored, true)
  assert.deepEqual(stored, [{ title: 'Hello' }])

  assert.equal((await mirrorTo({ title: 'Hello' }, { ...env, MIRROR_SECRET: 'wrong' }, wire)).mirrored, false)
  assert.equal((await mirrorTo({}, env, wire)).mirrored, false, 'invalid content is refused')
  assert.equal(stored.length, 1)
})

test('mirror: a dead standby does not fail the publish', async () => {
  const dead = async () => {
    throw new Error('connect timeout')
  }
  assert.deepEqual(await mirrorTo({ title: 'x' }, env, dead), { mirrored: false, note: 'connect timeout' })
})
