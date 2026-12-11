'use strict'
// Ported from Autopilot's test/runs.test.js (cc-cockpit-autopilot 0.5.0) for autopilot/runs.js: the cases on the
// module itself (the setting, the stored records, the queue), with Autopilot's names. Its cases through a running
// host (one tab per item, the cap, deliveries, takeover, stop) go with the sessions part. The own-reply check
// (`myNames`) is not ported: Secretary keeps no setting naming the person.
const test = require('node:test')
const assert = require('node:assert/strict')
const RUNS = require('../dist/lib/autopilot/runs')
const { createRunTab, RUNS_KEY } = require('../dist/lib/runtab')
const { fakeStorage, NOW } = require('./autopilot-fakes')

const T = { timeout: 10000 }
const SRC = 'bronos.jira'

test('settings: maxRunning is a whole number 1..10 (default 3)', T, () => {
  const s = (project) => ({ project })
  assert.equal(RUNS.maxRunningOf(undefined), 3)
  assert.equal(RUNS.maxRunningOf(s({})), 3)
  assert.equal(RUNS.maxRunningOf(s({ maxRunning: 5 })), 5)
  assert.equal(RUNS.maxRunningOf(s({ maxRunning: 0 })), 1)
  assert.equal(RUNS.maxRunningOf(s({ maxRunning: 99 })), 10)
  assert.equal(RUNS.maxRunningOf(s({ maxRunning: 2.5 })), 3)
  assert.equal(RUNS.maxRunningOf(s({ maxRunning: '4' })), 3)
  assert.equal('myNamesOf' in RUNS || 'isOwn' in RUNS, false, 'no setting names the person')
})

test('records: a stored value is checked like any input; a bad entry is dropped', T, async () => {
  assert.equal(RUNS.recordOf({ source: SRC, itemId: 'A' }), null)
  assert.equal(RUNS.recordOf('x'), null)
  const r = RUNS.recordOf({ source: SRC, itemId: 'A', tabId: 't1', rule: 'down', openedAt: NOW, deliveries: -1, stopped: 'yes', sessionId: '', extra: 1 })
  assert.deepEqual(r, { source: SRC, itemId: 'A', tabId: 't1', sessionId: null, rule: 'down', rev: '', openedAt: NOW, deliveries: 0, stopped: false, runId: '', takenOver: false, mode: 'investigate' })
  // The mode a tab was opened with (0.3.0): act kept, anything else read as investigate.
  assert.equal(RUNS.recordOf({ source: SRC, itemId: 'A', tabId: 't1', rule: 'down', openedAt: NOW, mode: 'act' }).mode, 'act')
  assert.equal(RUNS.recordOf({ source: SRC, itemId: 'A', tabId: 't1', rule: 'down', openedAt: NOW, mode: 'bypass' }).mode, 'investigate')
  const storage = fakeStorage()
  await storage.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 't1', rule: 'down', openedAt: NOW }, { junk: true }, null])
  const runs = RUNS.createRuns({ storage, now: () => NOW })
  await runs.load()
  assert.deepEqual(runs.list().map((x) => x.itemId), ['A'])
})

test('the queue: one entry per key with its place kept, at most 50, the oldest out', T, () => {
  const runs = RUNS.createRuns({ storage: fakeStorage(), now: () => NOW })
  assert.equal(runs.enqueue(SRC, 'A'), null)
  runs.enqueue(SRC, 'B')
  assert.equal(runs.enqueue(SRC, 'A'), null, 'A again: nothing added')
  assert.deepEqual(runs.queued().map((q) => q.itemId), ['A', 'B'])
  for (let i = 0; i < 48; i++) runs.enqueue(SRC, `x${i}`)
  assert.equal(runs.queued().length, 50)
  assert.deepEqual(runs.enqueue(SRC, 'C'), { source: SRC, itemId: 'A', at: NOW, runId: null })
  assert.equal(runs.queued().length, 50)
  assert.equal(runs.queued()[0].itemId, 'B')
  assert.equal(runs.unqueue(SRC, 'B'), true)
  runs.clearQueue()
  assert.equal(runs.queued().length, 0)
  runs.enqueue(SRC, 'D', 'r0123456789ab')
  assert.deepEqual(runs.queuedOf(SRC, 'D'), { source: SRC, itemId: 'D', at: NOW, runId: 'r0123456789ab' }, 'the claim\'s run id rides along')
  assert.equal(runs.queuedOf(SRC, 'nope'), null)
})

// ---- Secretary's additions ----

test('the records are what runtab.js reads: a recorded tab is a run tab, until its record goes', T, async () => {
  assert.equal(RUNS.KEY, RUNS_KEY)
  const storage = fakeStorage()
  const isRunTab = createRunTab(storage)
  const runs = RUNS.createRuns({ storage, now: () => NOW })
  await runs.load()
  assert.equal(await isRunTab('tab-1'), false)
  await runs.record({ source: SRC, itemId: 'A', tabId: 'tab-1', rule: 'site-down', rev: 'a', openedAt: NOW, runId: 'r0123456789ab', mode: 'investigate' })
  assert.equal(await isRunTab('tab-1'), 'run')
  assert.equal(await isRunTab('tab-2'), false)
  // The same from memory (runTabOf), and while an open is in flight every tab is refused for that moment.
  assert.equal(runs.runTabOf('tab-1'), 'run')
  assert.equal(runs.runTabOf('tab-2'), false)
  runs.beginOpening(SRC, 'B', { rule: 'site-down', rev: 'b', runId: 'r0123456789ac' })
  assert.equal(runs.runTabOf('tab-2'), 'opening')
  runs.endOpening(SRC, 'B')
  assert.equal(runs.runTabOf('tab-2'), false)
  // The tab closed: the next list drops the record, and the tab may write again.
  await runs.reconcile([{ tabId: 'tab-1', status: 'working' }])
  await runs.reconcile([])
  assert.equal(await isRunTab('tab-1'), false)
})

test('blocked: the stop reason names ccc secretary stop', T, () => {
  const runs = RUNS.createRuns({ storage: fakeStorage(), now: () => NOW })
  const rec = RUNS.recordOf({ source: SRC, itemId: 'A', tabId: 't1', rule: 'site-down', openedAt: NOW, stopped: true })
  assert.equal(runs.blocked(rec), 'stopped: the session ran ccc secretary stop')
  assert.equal(runs.blocked({ ...rec, takenOver: true }), 'taken over: you typed in the tab')
  assert.equal(runs.blocked({ ...rec, stopped: false, deliveries: RUNS.DELIVERY_MAX }), `delivery cap: ${RUNS.DELIVERY_MAX} updates were delivered into this tab`)
  assert.equal(runs.blocked({ ...rec, stopped: false }), null)
})

test('opening marks: stored before open, gone once a saved record carries the run id; a failed write throws and keeps none', T, async () => {
  const storage = fakeStorage()
  const runs = RUNS.createRuns({ storage, now: () => NOW })
  await runs.load()
  await runs.markOpening('r0123456789ab')
  assert.deepEqual(storage.map.get(RUNS.OPENING_KEY), [{ runId: 'r0123456789ab', at: NOW }])
  await runs.record({ source: SRC, itemId: 'A', tabId: 'tab-1', rule: 'down', rev: 'a', openedAt: NOW, runId: 'r0123456789ab', mode: 'investigate' })
  assert.deepEqual(storage.map.get(RUNS.OPENING_KEY), [], 'the record is saved: its mark is done')
  // A refused open takes its mark back.
  await runs.markOpening('r0123456789ac')
  await runs.unmarkOpening('r0123456789ac')
  assert.deepEqual(storage.map.get(RUNS.OPENING_KEY), [])
  // The write fails: it throws (the caller does not open) and nothing is kept.
  const set = storage.set.bind(storage)
  storage.set = async (k, v) => {
    if (k === RUNS.OPENING_KEY) throw new Error('disk full')
    return set(k, v)
  }
  await assert.rejects(runs.markOpening('r0123456789ad'), /disk full/)
  storage.set = set
  await runs.markOpening('r0123456789ae')
  assert.deepEqual(storage.map.get(RUNS.OPENING_KEY).map((m) => m.runId), ['r0123456789ae'])
  // The records saved but the mark's removal failed: not a failed save (a leftover the next load drops).
  storage.set = async (k, v) => {
    if (k === RUNS.OPENING_KEY) throw new Error('disk full')
    return set(k, v)
  }
  await runs.record({ source: SRC, itemId: 'B', tabId: 'tab-2', rule: 'down', rev: 'a', openedAt: NOW, runId: 'r0123456789ae', mode: 'investigate' })
  assert.equal(storage.map.get(RUNS.KEY).length, 2)
  storage.set = set
  const again = RUNS.createRuns({ storage, now: () => NOW })
  await again.load()
  assert.equal(again.runTabOf('tab-9'), 'restoring', 'its records not matched yet')
  await again.reconcile([{ tabId: 'tab-1', status: 'waiting', typed: false }, { tabId: 'tab-2', status: 'waiting', typed: false }])
  assert.equal(again.runTabOf('tab-9'), false, 'the leftover mark is settled by its record: no orphan')
})

test('a restart: a mark with no record, or a record not matched to its tab yet, refuses every tab until matched or the grace ends', T, async () => {
  const storage = fakeStorage()
  let t = NOW
  // Before the restart: one run recorded (its tab tab-1, session s1), one whose record never reached storage.
  await storage.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 'tab-1', sessionId: 's1', rule: 'down', openedAt: NOW - 1000, runId: 'r0123456789ab' }])
  await storage.set(RUNS.OPENING_KEY, [{ runId: 'r0123456789ab', at: NOW - 2000 }, { runId: 'r0123456789ac', at: NOW - 1000 }])
  const runs = RUNS.createRuns({ storage, now: () => t })
  await runs.load()
  assert.equal(runs.runTabOf('tab-9'), 'restoring', 'any tab, while restored runs are not matched')
  // The restored tab comes back under a new id with the same session: re-adopted. The orphan mark still holds.
  await runs.reconcile([{ tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }])
  assert.equal(runs.runTabOf('tab-9'), 'restoring', 'the mark with no record: a tab may be open that nothing names')
  // The grace ends: the orphan goes (reported), and only the re-adopted tab is a run tab.
  t = NOW + RUNS.RESTORE_GRACE_MS
  const out = await runs.reconcile([{ tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }])
  assert.equal(out.orphans, 1)
  assert.equal(out.adopted.length, 0, 'adopted earlier; the lists still come back')
  assert.equal(runs.runTabOf('tab-5'), 'run')
  assert.equal(runs.runTabOf('tab-9'), false)
  assert.deepEqual(storage.map.get(RUNS.OPENING_KEY), [])
  // An unreadable mark list is one orphan for the grace (fail closed).
  const bad = fakeStorage()
  bad.get = async (k) => {
    if (k === RUNS.OPENING_KEY) throw new Error('x')
    return undefined
  }
  const r2 = RUNS.createRuns({ storage: bad, now: () => NOW })
  await r2.load()
  assert.equal(r2.runTabOf('tab-1'), 'restoring')
})

test('a restart that leaves a restored run unmatched: every tab seen during the grace that no record claimed stays refused until it closes', T, async () => {
  const storage = fakeStorage()
  let t = NOW
  await storage.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 'tab-1', sessionId: 's1', rule: 'down', openedAt: NOW - 1000, runId: 'r0123456789ab' }])
  await storage.set(RUNS.OPENING_KEY, [{ runId: 'r0123456789ac', at: NOW - 1000 }])
  const runs = RUNS.createRuns({ storage, now: () => t })
  await runs.load()
  // During the grace: tab-5 is the restored run (same session), tab-7 and tab-8 are tabs no record claims.
  const list = [{ tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }, { tabId: 'tab-7', sessionId: 'x', status: 'waiting' }, { tabId: 'tab-8', sessionId: 'y', status: 'waiting' }]
  await runs.reconcile(list)
  // The grace ends with the orphan mark unmatched: the tabs seen then stay refused, a new tab does not.
  t = NOW + RUNS.RESTORE_GRACE_MS
  const tab9 = { tabId: 'tab-9', sessionId: 'z', status: 'waiting' }
  const out = await runs.reconcile([...list, tab9])
  assert.equal(out.orphans, 1)
  assert.equal(runs.runTabOf('tab-5'), 'run')
  assert.equal(runs.runTabOf('tab-7'), 'suspect')
  assert.equal(runs.runTabOf('tab-8'), 'suspect')
  assert.equal(runs.runTabOf('tab-9'), false, 'opened after the grace: not one from before the restart')
  // tab-7 closes: only it is free of the refusal (a new tab with that id would be a new tab).
  await runs.reconcile([list[0], list[2], tab9])
  await runs.reconcile([list[0], { ...list[1] }, list[2], tab9])
  assert.equal(runs.runTabOf('tab-7'), false)
  assert.equal(runs.runTabOf('tab-8'), 'suspect')
})

test('a restart where every restored run was matched leaves no suspect', T, async () => {
  const storage = fakeStorage()
  let t = NOW
  await storage.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 'tab-1', sessionId: 's1', rule: 'down', openedAt: NOW - 1000, runId: 'r0123456789ab' }])
  const runs = RUNS.createRuns({ storage, now: () => t })
  await runs.load()
  const list = [{ tabId: 'tab-7', sessionId: 'x', status: 'waiting' }]
  await runs.reconcile(list)
  assert.equal(runs.runTabOf('tab-7'), 'restoring')
  await runs.reconcile([...list, { tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }])
  assert.equal(runs.runTabOf('tab-7'), false, 'all matched: the tab seen meanwhile is the person\'s')
  t = NOW + RUNS.RESTORE_GRACE_MS
  await runs.reconcile([...list, { tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }])
  assert.equal(runs.runTabOf('tab-7'), false)
  // A restored record whose tab never came back counts as unmatched: the tabs seen during the grace stay refused.
  const s2 = fakeStorage()
  let t2 = NOW
  await s2.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 'tab-1', rule: 'down', openedAt: NOW - 1000, runId: 'r0123456789ab' }])
  const r2 = RUNS.createRuns({ storage: s2, now: () => t2 })
  await r2.load()
  await r2.reconcile(list)
  t2 = NOW + RUNS.RESTORE_GRACE_MS
  const o2 = await r2.reconcile(list)
  assert.equal(o2.dropped.length, 1)
  assert.equal(r2.runTabOf('tab-7'), 'suspect')
})

test('a slow start: the first sessions list after a restart collects suspects even when it comes after the grace', T, async () => {
  const storage = fakeStorage()
  let t = NOW
  await storage.set(RUNS.KEY, [{ source: SRC, itemId: 'A', tabId: 'tab-1', sessionId: 's1', rule: 'down', openedAt: NOW - 1000, runId: 'r0123456789ab' }])
  await storage.set(RUNS.OPENING_KEY, [{ runId: 'r0123456789ac', at: NOW - 1000 }])
  const runs = RUNS.createRuns({ storage, now: () => t })
  await runs.load()
  // No list yet and the grace is over: still restoring, every tab refused (not a timer).
  t = NOW + RUNS.RESTORE_GRACE_MS + 5000
  assert.equal(runs.runTabOf('tab-7'), 'restoring')
  const list = [{ tabId: 'tab-5', sessionId: 's1', status: 'waiting', typed: false }, { tabId: 'tab-7', sessionId: 'x', status: 'waiting' }]
  const out = await runs.reconcile(list)
  assert.equal(out.orphans, 1)
  assert.equal(out.adopted.length, 1, 'the restored run is still matched by its session')
  assert.equal(runs.runTabOf('tab-5'), 'run')
  assert.equal(runs.runTabOf('tab-7'), 'suspect', 'a tab of that first list no record claims stays refused')
  const tab9 = { tabId: 'tab-9', sessionId: 'z', status: 'waiting' }
  await runs.reconcile([...list, tab9])
  assert.equal(runs.runTabOf('tab-9'), false, 'a later tab is not one from before the restart')
  // Nothing to restore: no list needed, nothing refused.
  const plain = RUNS.createRuns({ storage: fakeStorage(), now: () => NOW + RUNS.RESTORE_GRACE_MS * 2 })
  await plain.load()
  assert.equal(plain.runTabOf('tab-7'), false)
})
