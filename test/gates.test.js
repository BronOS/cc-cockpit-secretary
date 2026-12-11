'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { check, staticGates, capGate, notesOf } = require('../dist/lib/gates')
const { policyOf } = require('../dist/lib/policy')

const live = policyOf({ v: 1, trial: false, trialOffAt: 100, sources: {} })
const base = (o = {}) => ({
  action: { id: 'markRead', label: 'Mark read' },
  offered: new Set(['markRead']),
  verdict: { group: 'fyi', keep: 'fyi', basis: 'B', by: 'model', actions: ['markRead'] },
  special: 'filed',
  firstGroup: 'now',
  placed: 'fyi',
  source: 'bronos.gmail',
  policy: live,
  first: true,
  firstAt: 5000,
  time: 4000,
  baseline: 1000,
  id: 'x',
  rev: 'r1',
  ourBasis: 'B',
  ...o,
})
const deps = (o = {}) => {
  const d = { takes: 0, current: async () => ({ rev: 'r1', read: false, actions: [{ id: 'markRead', label: 'Mark read' }] }), take: async () => (d.takes++, true), ...o }
  return d
}

test('every gate passes: run', T, async () => {
  assert.deepEqual(await check(base(), deps()), { run: true })
})

test('gate 1: not in the offer; file only for the special group', T, async () => {
  assert.equal((await check(base({ offered: new Set() }), deps())).gate, 1)
  assert.equal((await check(base({ action: { id: 'file' } }), deps())).gate, 1)
  assert.deepEqual(await check(base({ action: { id: 'file' }, verdict: { ...base().verdict, group: 'filed' } }), deps()), { run: true })
})

test('gate 2: Trial on says would; Act off or an unreadable policy says not allowed', T, async () => {
  assert.deepEqual(await check(base({ policy: policyOf(undefined) }), deps()), { run: false, gate: 2, note: 'would mark read' })
  assert.deepEqual(await check(base({ policy: policyOf({ v: 1, trial: false, sources: { 'bronos.gmail': { act: false } } }) }), deps()), { run: false, gate: 2, note: 'not allowed: mark read' })
  assert.deepEqual(await check(base({ policy: policyOf('junk') }), deps()), { run: false, gate: 2, note: 'not allowed: mark read' })
  assert.equal((await check(base({ policy: policyOf({ v: 1, trial: false, sources: { other: { act: false } } }) }), deps())).run, true, 'another source\'s switch')
})

test('gate 3: no source action in the first group; filing is not a source action', T, async () => {
  assert.deepEqual(await check(base({ placed: 'now' }), deps()), { run: false, gate: 3, note: 'not allowed: mark read' })
  assert.equal((await check(base({ placed: 'now', action: { id: 'file' }, verdict: { ...base().verdict, group: 'filed' } }), deps())).run, true)
})

test('gate 4: news only: first verdict, after b:, after the flips', T, async () => {
  assert.equal((await check(base({ first: false }), deps())).gate, 4)
  assert.equal((await check(base({ baseline: null }), deps())).gate, 4)
  assert.equal((await check(base({ time: 900 }), deps())).gate, 4, 'older than the source\'s first sight')
  assert.equal((await check(base({ firstAt: 50 }), deps())).gate, 4, 'judged before Trial went off')
  const actLate = policyOf({ v: 1, trial: false, trialOffAt: 0, sources: { 'bronos.gmail': { act: true, actAt: 9000 } } })
  assert.equal((await check(base({ policy: actLate }), deps())).gate, 4, 'judged before Act went on')
})

test('gate 5: re-read just before: rev, still offered, not already read', T, async () => {
  assert.equal((await check(base(), deps({ current: async () => null }))).gate, 5)
  assert.equal((await check(base(), deps({ current: async () => ({ rev: 'r2', actions: [{ id: 'markRead' }] }) }))).gate, 5)
  assert.equal((await check(base(), deps({ current: async () => ({ rev: 'r1', actions: [{ id: 'markUnread' }] }) }))).gate, 5)
  assert.equal((await check(base(), deps({ current: async () => ({ rev: 'r1', read: true, actions: [{ id: 'markRead' }] }) }))).gate, 5)
})

test('gate 6: the ledger, only for the deciding basis', T, async () => {
  const d = deps({ take: async () => false })
  assert.equal((await check(base(), d)).gate, 6)
  const d2 = deps()
  assert.equal((await check(base({ ourBasis: 'other' }), d2)).gate, 6)
  assert.equal(d2.takes, 0, 'no ledger key taken for another basis')
  assert.equal((await check(base({ verdict: { ...base().verdict, by: 'person' } }), deps())).gate, 6)
})

test('the order: an earlier gate decides; a throw is "not run"', T, async () => {
  const d = deps()
  await check(base({ first: false }), d)
  assert.equal(d.takes, 0, 'gate 4 refused before the ledger was touched')
  assert.deepEqual(await check(base(), deps({ current: async () => { throw new Error('store down') } })), { run: false, gate: 5, note: 'not run' })
  assert.deepEqual(await check(base(), deps({ take: async () => { throw new Error('store down') } })), { run: false, gate: 6, note: 'not run' })
})

test('no floor: a mention or a direct message is acted on like any item', T, async () => {
  const d = deps({ current: async () => ({ rev: 'r1', read: false, mentionsMe: true, to: 'direct', actions: [{ id: 'markRead' }] }) })
  assert.deepEqual(await check(base(), d), { run: true })
})

test('playbooks only ever say would start; gate 7 and the notes', T, async () => {
  assert.deepEqual(staticGates(base({ action: { id: 'autopilot:night-incident' } })), { gate: 0, note: 'would start night-incident' })
  assert.deepEqual(await capGate(async () => ({ ok: false, first: true })), { ok: false, notify: true, note: 'cap reached' })
  assert.deepEqual(await capGate(async () => { throw new Error('x') }), { ok: false, notify: false, note: 'not run' })
  assert.deepEqual(notesOf(['a', 'a', 'b', null, 'c', 'd']), ['a', 'b', 'c'])
  assert.ok(notesOf(['x'.repeat(80)])[0].length <= 40)
})
