'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { policyOf, sourceRule, readPolicy, nextPolicy, writePolicy } = require('../dist/lib/policy')
const { fakeAppStorage } = require('./helpers')

test('a missing record is the defaults: Trial on, act on, sessions off', T, async () => {
  const p = await readPolicy(fakeAppStorage())
  assert.equal(p.ok, true)
  assert.equal(p.trial, true)
  assert.deepEqual(sourceRule(p, 'any.plugin'), { act: true, sessions: false, actAt: 0 })
})

test('an unreadable record or a failing store allows nothing', T, async () => {
  for (const raw of [null, 'x', { v: 2, trial: false }, { v: 1 }, { v: 1, trial: false, sources: 'all' }]) {
    const p = policyOf(raw)
    assert.equal(p.ok, false, JSON.stringify(raw))
    assert.equal(p.trial, true)
    assert.deepEqual(sourceRule(p, 'a'), { act: false, sessions: false, actAt: Infinity })
  }
  const app = fakeAppStorage()
  app.fail = () => true
  assert.equal((await readPolicy(app)).ok, false)
})

test('flip times are stamped by the handler, never taken from the patch', T, () => {
  let p = policyOf(undefined)
  const a = nextPolicy(p, { trial: false, trialOffAt: 1, sources: { 'bronos.gmail': { act: false, actAt: 5 } } }, 1000)
  assert.equal(a.trialOffAt, 1000)
  assert.deepEqual(a.sources['bronos.gmail'], { act: false, sessions: false, actAt: 0 })
  const b = nextPolicy(policyOf(a), { sources: { 'bronos.gmail': { act: true } } }, 2000)
  assert.equal(b.sources['bronos.gmail'].actAt, 2000)
  // Turning Trial off again later moves the time; leaving it off does not.
  const c = nextPolicy(policyOf(b), { trial: false }, 3000)
  assert.equal(c.trialOffAt, 1000)
  // Junk is dropped.
  const d = nextPolicy(policyOf(b), { sources: { 'Bad Id!': { act: true } }, playbooks: { 'x': { mode: 'root' }, 'ok-one': { mode: 'act' } } }, 4000)
  assert.ok(!('Bad Id!' in d.sources))
  assert.deepEqual(d.playbooks, { 'ok-one': { mode: 'act' } })
})

test('a save over an unreadable record starts from the defaults with Trial on', T, async () => {
  const app = fakeAppStorage()
  app.map.set('policy', 'garbage')
  const p = await writePolicy(app, { sources: { 'a.b': { act: true } } }, 10)
  assert.equal(p.ok, true)
  assert.equal(p.trial, true)
})
