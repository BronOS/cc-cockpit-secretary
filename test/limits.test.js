'use strict'
// Ported from Autopilot's test/state.test.js (cc-cockpit-autopilot 0.5.0), its limits and prune cases, for
// autopilot/limits.js: per playbook instead of per rule. The switch, fired records and the log are not ported
// (Secretary's verdicts say what fires; `log` is Secretary's decision log).
const test = require('node:test')
const assert = require('node:assert/strict')
const { createLimits, GLOBAL_PER_HOUR, KEY } = require('../dist/lib/autopilot/limits')
const { fakeStorage, NOW, MIN, HOUR } = require('./autopilot-fakes')

const T = { timeout: 10000 }
const P = (name, perDay = 10, cooldownMinutes = 30) => ({ name, limits: { perDay, cooldownMinutes } })

test('limits: the global cap, then perDay, then the cooldown', T, async () => {
  const s = createLimits(fakeStorage())
  await s.load()
  const a = P('a', 2, 30)
  assert.equal(s.limitReason(a, NOW), null)
  await s.recordOpen('a', NOW)
  assert.match(s.limitReason(a, NOW + 10 * MIN), /cooldown: the last session for this playbook was 10 min ago/)
  assert.equal(s.limitReason(a, NOW + 31 * MIN), null)
  await s.recordOpen('a', NOW + 31 * MIN)
  assert.match(s.limitReason(a, NOW + 2 * HOUR), /2 sessions in 24 h for this playbook \(perDay 2\)/)
  assert.equal(s.limitReason(a, NOW + 24 * HOUR + 32 * MIN), null, 'a rolling day')
  // Another playbook is not limited by a's opens, until the hour holds 10 of all playbooks.
  const b = P('b', 100, 0)
  assert.equal(s.limitReason(b, NOW + 32 * MIN), null)
  for (let i = 0; i < GLOBAL_PER_HOUR - 2; i++) await s.recordOpen('b', NOW + 32 * MIN)
  assert.match(s.limitReason(b, NOW + 33 * MIN), /10 sessions in the last hour \(all playbooks\)/)
  assert.equal(s.limitReason(b, NOW + 33 * MIN + HOUR), null)
})

test('prune: opens after a day', T, async () => {
  const s = createLimits(fakeStorage())
  await s.load()
  await s.recordOpen('r', NOW)
  await s.recordOpen('r', NOW + 20 * HOUR)
  await s.prune(NOW + 25 * HOUR)
  assert.equal(s._size(), 1)
})

test('the opens survive a reload under their own key; junk entries are dropped', T, async () => {
  const storage = fakeStorage()
  const s = createLimits(storage)
  await s.load()
  await s.recordOpen('a', NOW)
  assert.deepEqual(await storage.get(KEY), [{ playbook: 'a', at: NOW }])
  assert.deepEqual([...storage.map.keys()], ['opens'], 'nothing else in the project storage: log and runs are not this file\'s')
  await storage.set(KEY, [...(await storage.get(KEY)), { playbook: 1, at: NOW }, { playbook: 'b' }, null, { playbook: 'x'.repeat(200), at: NOW }])
  const again = createLimits(storage)
  await again.load()
  assert.equal(again._size(), 2)
  assert.match(again.limitReason(P('a', 1, 0), NOW + MIN), /1 sessions in 24 h for this playbook/)
  await storage.set(KEY, 'junk')
  await again.load()
  assert.equal(again._size(), 0)
})
