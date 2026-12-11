'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { createLedger, DAILY_ITEMS } = require('../dist/lib/ledger')
const { fakeAppStorage, fakeClock } = require('./helpers')

test('ax: one window runs an action once per rev', T, async () => {
  const app = fakeAppStorage()
  const a = createLedger(app, { clock: fakeClock() })
  const b = createLedger(app, { clock: fakeClock() })
  const r = await Promise.all([a.take('m', 'x', 'r1', 'markRead'), b.take('m', 'x', 'r1', 'markRead')])
  assert.deepEqual(r.sort(), [false, true])
  assert.equal(await a.take('m', 'x', 'r2', 'markRead'), true)
  assert.equal(await a.taken('m', 'x', 'r1', 'markRead'), true)
  app.fail = (op) => op === 'increment'
  await assert.rejects(a.take('m', 'y', 'r1', 'markRead'))
})

test('the daily limit counts items; the one increment past it notifies; a new day starts over', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const a = createLedger(app, { clock })
  const b = createLedger(app, { clock })
  let notified = 0
  for (let i = 0; i < DAILY_ITEMS + 5; i++) {
    const r = await (i % 2 ? a : b).countItem()
    if (r.first) notified++
    assert.equal(r.ok, i < DAILY_ITEMS)
  }
  assert.equal(notified, 1)
  assert.equal(await a.capReached(), true)
  await clock.advance(86400000)
  assert.equal((await a.countItem()).ok, true)
})

test('undo records: found by hash across days, in a second window after refresh, undone once', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const a = createLedger(app, { clock })
  const b = createLedger(app, { clock })
  await a.record({ source: 'm', id: 'x', rev: 'r1', action: 'file', group: 'filed', why: 'w', title: 't' })
  await clock.advance(86400000)
  assert.ok(a.live('m', 'x', 'r1', 'file'))
  assert.equal(b.live('m', 'x', 'r1', 'file'), null)
  const changed = await b.refresh()
  assert.deepEqual(changed, [{ source: 'm', id: 'x' }])
  const rec = b.live('m', 'x', 'r1', 'file')
  assert.ok(rec)
  assert.equal(a.todayCount('file'), 0, 'filed yesterday')
  assert.equal(await b.undo(rec.key), true)
  assert.equal(await a.undo(rec.key), false, 'already undone')
  assert.equal(b.live('m', 'x', 'r1', 'file'), null)
  // The first window sees the other's Undo when it watches that item.
  await a.refresh((s, id) => s === 'm' && id === 'x')
  assert.equal(a.live('m', 'x', 'r1', 'file'), null)
  // A restart reads it back.
  const c = createLedger(app, { clock })
  await c.refresh()
  assert.equal(c.live('m', 'x', 'r1', 'file'), null)
  assert.equal(c.recent().length, 1)
})

test('today counts live file records of today', T, async () => {
  const a = createLedger(fakeAppStorage(), { clock: fakeClock() })
  await a.record({ source: 'm', id: 'x', rev: 'r', action: 'file' })
  await a.record({ source: 'm', id: 'y', rev: 'r', action: 'file' })
  await a.record({ source: 'm', id: 'y', rev: 'r', action: 'markRead' })
  assert.equal(a.todayCount('file'), 2)
})
