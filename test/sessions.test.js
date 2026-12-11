'use strict'
// Autopilot's host cases for sessions, ported to Secretary's sessions part (dist/lib/sessions.js) over the harness in
// autopilot-fakes.js: 6 cases of Autopilot's claims.test.js (from "two windows, one global rule" to the end) and 21
// of its runs.test.js (from "one tab per item" to the end), each under its own name (rule words adapted), then the
// cases that are Secretary's own.
//
// What was adapted: a rule became a playbook (its limits, model and effort are the playbook's front matter); a rule
// switched off is the source's sessions switch off in the stored policy (or sessionsHere false); the global limit
// is the 10-an-hour flood stop or the 20 a day (app storage, d:<day>:sess); the own-reply check is the newest part of
// the item's full text marked self; claim keys are pc:/po:; "ccc autopilot stop" is "ccc secretary stop"; the log
// texts are the ones sessions.js writes. A verdict is stood for by t.push (one per new item rev).
//
// Dropped parts (no counterpart in Secretary), each inside a ported case:
// - "one tab per item": the dry run's verdict text (sessions have no dry run).
// - "app support": the model note, the rules' warnings and status().takeover (sessions.js has none of them; the
//   support signal itself is runs.support()).
// - "own reply": myNames and RUNS.isOwn (names are replaced by the source's own self mark, see the own-reply cases).
// - "no onChange, a rule switched off or gone": the onChange part (every session gets updates, there is no flag) and
//   the rules file; kept: switched off by the policy and by sessionsHere.
// - "the queue": the rule's when conditions (the actor's gates run before start). A read does not unqueue an item here
//   (Secretary's own markRead reads it; the own-reply check at the open is the person's signal): its own case below.
// - "released when the tab ends …": Autopilot released a working tab's claim when its rule was switched off; here
//   a working tab keeps it (another project's sessionsHere may be on, and one tab per item must hold), so that part
//   asserts the claim kept until the tab ends.
// - "maxRunning from the project setting": the "global limit" is the playbook's perDay here.
// Dropped whole cases: none of the 27 (Jev, act rules, the model note and the rules files only occur as parts).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { turns } = require('./helpers')
const RUNS = require('../dist/lib/autopilot/runs')
const { hashOf } = require('../dist/lib/autopilot/claims')
const { dayOf } = require('../dist/lib/util')
const { LIMIT_TEXT } = require('../dist/lib/sessions')
const { sessionsSetup, sessionsWindows, feedItem, playbooksFolder, livePolicy, SRC, NOW, PLAYBOOK_BODY } = require('./autopilot-fakes')

const OPTS = { timeout: 10000 }
const front = (lines) => '---\n' + lines + '\n---\n' + PLAYBOOK_BODY
const NO_LIMITS = 'perDay: 100\ncooldownMinutes: 0'
const policyOff = () => livePolicy({ sources: { [SRC]: { act: true, sessions: false } } })
const down = (rev, o = {}) => feedItem('A', { title: 'site down', rev, ...o })
const sup = (rev, o = {}) => feedItem('SUP-1', { title: 'site down', rev, ...o })
const downs = (n, o = {}) => Array.from({ length: n }, (_, i) => feedItem('D' + (i + 1), { title: 'site ' + (i + 1) + ' down', ...o }))
const ownerKey = (id) => 'po:' + hashOf(SRC, id)
const claimKeys = (appStorage) => [...appStorage.map.keys()].filter((k) => k.startsWith('pc:') || k.startsWith('po:')).sort()
const claimEntries = (appStorage) => new Map([...appStorage.map].filter(([k]) => k.startsWith('pc:') || k.startsWith('po:')))
const STARTED = (n) => 'Secretary started down for site ' + n + ' down'

/** sessionsSetup over a folder made from playbooks (name -> file text) and base; the folder goes with done(). */
async function setup(o = {}) {
  const { playbooks, base, ...rest } = o
  const folder = playbooks || base !== undefined ? playbooksFolder(playbooks, base) : null
  const t = await sessionsSetup(folder ? { ...rest, folder } : rest)
  if (folder) {
    const done = t.done
    t.done = async () => {
      await done()
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }
  return t
}

/** The tab list loses the tab right after open(): an app that answered a tab id it never lists. */
function hideNewTabs(t) {
  const open = t.sess.api.open
  t.sess.api.open = async (o) => {
    const r = await open(o)
    t.sess.list.pop()
    return r
  }
}

/** Start the pick for item while open() is held; resolves once the opening entry exists (release() lets it go). */
async function startHeld(t, item) {
  const release = t.sess.holdOpen()
  t.feed.items = [item]
  const started = t.s.start({ source: SRC, item, name: 'down' })
  // The start reads real files before it opens: wait for the opening entry, bounded by real time (a count of turns
  // ran out under CPU load).
  const end = Date.now() + 5000
  while (!t.s.runs.runOf(SRC, item.id) && Date.now() < end) await turns(5)
  return { release, started }
}

/** An item A whose tab (tab-1) is open and working. */
async function running(o = {}) {
  const t = await setup({ playbooks: { down: front(NO_LIMITS) }, ...o })
  await t.push([down('a')])
  assert.equal(t.sess.opened.length, 1)
  await t.set('tab-1', { status: 'working', sessionId: 'sess-1' })
  t.runId = t.s.runs.list()[0].runId
  return t
}
const rec = (t) => t.s.runs.list()[0]

// ---- two windows over one app-wide store (Autopilot's claims.test.js) ----

test('two windows, one global playbook: one tab; the loser logs "running in another window" and does not queue', OPTS, async () => {
  const e = await sessionsWindows({ settings: { maxRunning: 1 } })
  await e.both([sup('a')])
  assert.equal(e.a.sess.opened.length, 1)
  assert.equal(e.b.sess.opened.length, 0)
  // Told once, by the window that opened the tab.
  assert.deepEqual(e.a.notices, ['Secretary started down for site down'])
  assert.deepEqual(e.b.notices, [])
  const l = e.b.log()[0]
  assert.equal(l.step, 'claim')
  assert.match(l.skip, /^running in another window \(\/work\/a, down, since \d{4}-\d\d-\d\d \d\d:\d\d UTC\): not opened here, not queued$/)
  assert.equal(e.b.s.runs.queued().length, 0)
  assert.equal(e.a.s.claims.owns(SRC, 'SUP-1'), true)
  // A newer rev changes nothing in b while a holds the item.
  await e.b.push([sup('b')])
  assert.equal(e.b.sess.opened.length, 0)
  await e.done()
})

test('released when the tab closes: the next rev opens in the other window', OPTS, async () => {
  const e = await sessionsWindows()
  await e.both([sup('a')])
  assert.equal(e.claimKeys().length, 2)
  await e.a.close('tab-1')
  assert.equal(e.a.s.claims.owns(SRC, 'SUP-1'), false)
  assert.deepEqual(e.claimKeys(), [], 'released')
  await e.b.push([sup('b')])
  assert.equal(e.b.sess.opened.length, 1)
  assert.equal(e.b.s.claims.owns(SRC, 'SUP-1'), true)
  await e.done()
})

test('released when the tab ends, an open is refused, and at deactivate; switching off keeps a working tab\'s claim', OPTS, async () => {
  const e = await sessionsWindows()
  // Ended: the tab is still listed, the claim goes.
  await e.a.push([sup('a')])
  assert.equal(e.a.s.claims.owns(SRC, 'SUP-1'), true)
  await e.a.set('tab-1', { status: 'ended' })
  assert.equal(e.a.s.claims.owns(SRC, 'SUP-1'), false)
  assert.deepEqual(e.claimKeys(), [])
  // Switched off (the source's sessions switch in the policy): the working tab keeps its claim at the next pass, and
  // gives it up when it ends.
  await e.b.push([feedItem('SUP-2', { title: 'site down', rev: 'a' })])
  assert.equal(e.b.s.claims.owns(SRC, 'SUP-2'), true)
  e.b.policy(policyOff())
  await e.b.tick()
  assert.equal(e.b.s.claims.owns(SRC, 'SUP-2'), true)
  await e.b.set('tab-1', { status: 'ended' })
  assert.equal(e.b.s.claims.owns(SRC, 'SUP-2'), false)
  assert.deepEqual(e.claimKeys(), [])
  e.b.policy(livePolicy())
  // Open refused (the app's own limit): no tab, no claim.
  e.a.sess.openError = 'at most 5 sessions.open a minute'
  await e.a.push([feedItem('SUP-3', { title: 'site down', rev: 'a' })])
  assert.match(e.a.log()[0].skip, /open refused/)
  assert.deepEqual(e.claimKeys(), [])
  e.a.sess.openError = null
  // Deactivate: every claim of the window released (dispose resolves when done).
  await e.a.push([feedItem('SUP-4', { title: 'site down', rev: 'a' })])
  assert.equal(e.claimKeys().length, 2)
  await e.a.s.dispose()
  assert.deepEqual(e.claimKeys(), [])
  await e.done()
})

test('a queued item holds its claim and opens under it; switching off or the item leaving releases it', OPTS, async () => {
  const e = await sessionsWindows({ settings: { maxRunning: 1 } })
  const sup2 = feedItem('SUP-2', { title: 'site down', rev: 'a' })
  await e.a.push([sup('a')])
  await e.a.push([sup2, sup('a')])
  assert.deepEqual(e.a.s.runs.queued().map((q) => q.itemId), ['SUP-2'])
  const runId = e.a.s.runs.queuedOf(SRC, 'SUP-2').runId
  assert.equal(e.appStorage.map.get(ownerKey('SUP-2')).runId, runId)
  // b sees SUP-2 too: a holds it (queued), so b neither opens nor queues it.
  await e.b.push([sup2])
  assert.equal(e.b.sess.opened.length, 0)
  assert.equal(e.b.s.runs.queued().length, 0)
  // Queued is not started: only the first tab was told.
  assert.equal(e.a.notices.length, 1)
  // The slot frees (the first tab finished): SUP-2 opens in a, under the run id it was claimed with.
  await e.a.set('tab-1', { status: 'waiting' })
  assert.equal(e.a.sess.opened.length, 2)
  assert.equal(e.a.s.runs.runOf(SRC, 'SUP-2').record.runId, runId)
  // ...and told once it opened.
  assert.equal(e.a.notices.length, 2)
  assert.deepEqual(e.b.notices, [])
  // A new queued item whose item then leaves the feed: its claim goes with the queue entry.
  await e.a.set('tab-2', { status: 'working' })
  await e.a.push([feedItem('SUP-3', { title: 'site down', rev: 'a' }), sup2, sup('a')])
  assert.deepEqual(e.a.s.runs.queued().map((q) => q.itemId), ['SUP-3'])
  assert.equal(e.appStorage.map.has(ownerKey('SUP-3')), true)
  e.a.feed.items = [sup2, sup('a')]
  e.a.s.onFeed(SRC)
  await e.a.idle()
  await e.a.set('tab-2', { status: 'waiting' })
  assert.deepEqual(e.a.s.runs.queued(), [])
  assert.equal(e.appStorage.map.has(ownerKey('SUP-3')), false, 'the claim of a dequeued item goes')
  // Switching off: the queue's claim goes at the next pass, a working tab keeps its own (as Autopilot's switch did).
  await e.a.set('tab-2', { status: 'working' })
  await e.a.push([feedItem('SUP-5', { title: 'site down', rev: 'a' }), sup2, sup('a')])
  assert.equal(e.appStorage.map.has(ownerKey('SUP-5')), true)
  e.a.policy(policyOff())
  await e.a.s.tick()
  assert.equal(e.appStorage.map.has(ownerKey('SUP-5')), false)
  assert.equal(e.appStorage.map.has(ownerKey('SUP-2')), true, 'a running tab keeps its claim')
  await e.done()
})

test('a restart re-adopts its claims by run id; a restored tab another window claimed meanwhile gets no update', OPTS, async () => {
  const e = await sessionsWindows()
  await e.a.push([sup('a')])
  await e.a.set('tab-1', { sessionId: 'sess-1', status: 'waiting' })
  const keys = claimEntries(e.appStorage)
  // An app quit: main does not wait for deactivate, so nothing is released. A new host of project a starts over
  // the same storage, the tab restored under a new id with the same Claude session.
  const a2 = await sessionsSetup({ appStorage: e.appStorage, folder: e.a.folder, clock: e.clock, project: '/work/a', storage: e.a.storage, sessions: [{ tabId: 'tab-9', sessionId: 'sess-1', status: 'waiting', typed: false }], items: [sup('a')] })
  assert.equal(a2.s.claims.owns(SRC, 'SUP-1'), true)
  assert.deepEqual(claimEntries(e.appStorage), keys, 'the claim is kept as it was')
  // A third window (project c) whose record says it has the same item: it is a's, so c delivers nothing.
  const record = { source: SRC, itemId: 'SUP-1', tabId: 'tab-5', sessionId: 'sess-5', rule: 'down', rev: 'a', openedAt: NOW, runId: 'r0000000000c5' }
  const c = await sessionsSetup({ appStorage: e.appStorage, folder: e.a.folder, clock: e.clock, project: '/work/c', records: [record], sessions: [{ tabId: 'tab-5', sessionId: 'sess-5', status: 'waiting', typed: false }], items: [sup('a')] })
  assert.equal(c.s.claims.owns(SRC, 'SUP-1'), false)
  assert.match(c.log().find((x) => x.step === 'claim').note, /tab tab-5: the item is claimed by another window \(\/work\/a\); nothing is delivered into this tab/)
  await c.push([sup('b')])
  assert.equal(c.sess.sent.length, 0)
  assert.match(c.log()[0].skip, /nothing sent \(this window does not hold the item's claim\)/)
  await c.done()
  assert.equal(e.appStorage.map.get(ownerKey('SUP-1')).project, '/work/a', 'c never released a claim it did not own')
  await a2.done()
  await e.done()
})

test('fail closed: a store that does not answer opens nothing and says so', OPTS, async () => {
  const e = await sessionsWindows()
  e.appStorage.failing = true
  await e.a.push([sup('a')])
  assert.equal(e.a.sess.opened.length, 0)
  // The policy lives in the same store, so the first gate that cannot read it refuses.
  assert.match(e.a.log()[0].skip, /^the settings of what Secretary may do cannot be read: not opened$/)
  e.appStorage.failing = false
  // Only the claim keys failing: the claim itself fails closed.
  for (const name of ['get', 'set', 'delete', 'increment']) {
    const f = e.appStorage[name]
    e.appStorage[name] = async (k, ...rest) => {
      if (typeof k === 'string' && /^p[cot]:/.test(k)) throw new Error('appStorage is not answering')
      return f(k, ...rest)
    }
  }
  await e.a.push([sup('b')])
  assert.equal(e.a.sess.opened.length, 0)
  assert.match(e.a.log()[0].skip, /^the app-wide claim failed: appStorage is not answering; not opened$/)
  await e.done()
})

// ---- one session per item, the slots and the queue (Autopilot's runs.test.js) ----

test('one tab per item: the record, a new rev while the tab is open, a closed tab frees the item', OPTS, async () => {
  const t = await setup({ playbooks: { down: front('model: sonnet\neffort: high\ncooldownMinutes: 0') } })
  await t.push([feedItem('A', { title: 'site down', rev: 'a' })])
  assert.equal(t.sess.opened.length, 1)
  // model and effort go to sessions.open; nothing else beside cwd and prompt (the tab opens unselected).
  assert.deepEqual(Object.keys(t.sess.opened[0]).sort(), ['cwd', 'effort', 'model', 'prompt'])
  assert.deepEqual([t.sess.opened[0].model, t.sess.opened[0].effort], ['sonnet', 'high'])
  const [r] = t.s.runs.list()
  assert.deepEqual({ ...r, openedAt: undefined, runId: undefined }, { source: SRC, itemId: 'A', tabId: 'tab-1', sessionId: null, rule: 'down', rev: 'a', openedAt: undefined, deliveries: 0, stopped: false, runId: undefined, takenOver: false, mode: 'investigate', status: 'starting', pending: null })
  // Every frame carries the run's stop command with the recorded run id.
  assert.ok(t.sess.opened[0].prompt.includes('ccc secretary stop ' + r.runId))
  // Stored, and the sessionId filled in when Claude reports it.
  await t.set('tab-1', { status: 'working', sessionId: 'sess-1' })
  assert.equal((await t.storage.get(RUNS.KEY))[0].sessionId, 'sess-1')
  await t.push([feedItem('A', { title: 'site down', rev: 'b' })])
  assert.equal(t.sess.opened.length, 1, 'the tab exists: no second session')
  assert.deepEqual([t.log()[0].step, t.log()[0].note], ['update', 'updated (rev b): pending for tab tab-1, sent when Claude waits for input'])
  // A finished tab (waiting) still owns the item; the update goes into it then.
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 1)
  await t.set('tab-1', { status: 'working' })
  await t.push([feedItem('A', { title: 'site down', rev: 'c' })])
  assert.equal(t.sess.opened.length, 1)
  // A verdict for the new rev is answered "no second session" with no note (the start path of a run).
  assert.deepEqual(t.answers.at(-1), { ok: false, note: null })
  await t.close('tab-1')
  assert.deepEqual(t.s.runs.list(), [])
  assert.deepEqual(await t.storage.get(RUNS.KEY), [])
  assert.deepEqual([t.log()[0].step, t.log()[0].note], ['run', 'tab tab-1 closed: the item is free'])
  await t.push([feedItem('A', { title: 'site down', rev: 'd' })])
  assert.equal(t.sess.opened.length, 2, 'free again: the next rev goes through the gates')
  assert.match(t.sess.opened[1].prompt, /id: A/)
  assert.equal(t.s.runs.runOf(SRC, 'A').record.rev, 'd')
  await t.done()
})

test('a playbook without model or effort leaves both out of sessions.open', OPTS, async () => {
  const t = await setup()
  await t.push([feedItem('A', { title: 'site down' })])
  assert.deepEqual(Object.keys(t.sess.opened[0]).sort(), ['cwd', 'prompt'])
  await t.done()
})

test('a second rev while the tab is opening opens nothing', OPTS, async () => {
  const t = await setup()
  const { release, started } = await startHeld(t, down('a'))
  assert.equal(t.sess.opened.length, 0, 'open() in flight')
  assert.equal(t.s.runs.runOf(SRC, 'A').kind, 'opening')
  assert.equal(t.s.runs.running(), 1, 'an opening entry holds a slot')
  t.feed.items = [down('b')]
  t.s.onFeed(SRC)
  release()
  await started
  await t.idle()
  assert.equal(t.sess.opened.length, 1)
  assert.equal(t.s.runs.runOf(SRC, 'A').kind, 'tab')
  assert.equal(t.log()[0].step, 'update')
  await t.done()
})

test('a stale record never blocks an item: a tab that never showed is dropped after its grace', OPTS, async () => {
  const t = await setup()
  hideNewTabs(t)
  await t.push([feedItem('A', { title: 'site down' })])
  assert.equal(t.s.runs.list().length, 1, 'just opened: the list may be a moment late')
  await t.clock.advance(RUNS.FRESH_MS)
  await t.s.tick()
  assert.equal(t.s.runs.list().length, 0)
  assert.match(t.log()[0].note, /tab tab-1 closed/)
  await t.done()
})

test('restart: a record is re-adopted by sessionId on the restored tab, taken over; one with no tab is dropped', OPTS, async () => {
  const records = [
    { source: SRC, itemId: 'A', tabId: 'old-1', sessionId: 'sess-a', rule: 'down', rev: 'a', openedAt: NOW - 3600000, deliveries: 1, stopped: false, runId: 'r1' },
    { source: SRC, itemId: 'B', tabId: 'old-2', sessionId: 'sess-b', rule: 'down', rev: 'a', openedAt: NOW - 3600000, runId: 'r2' },
  ]
  // A restored tab: a new tab id, the same Claude session; typed: false (0.11 does not persist it).
  const t = await setup({ records, items: [feedItem('A', { title: 'site down', rev: 'a' }), feedItem('B', { title: 'site down', rev: 'a' })], sessions: [{ tabId: 'tab-9', status: 'waiting', cwd: '/work/a', sessionId: 'sess-a', typed: false }] })
  await t.push([feedItem('A', { title: 'site down', rev: 'b' }), feedItem('B', { title: 'site down', rev: 'a' })])
  const a = t.s.runs.runOf(SRC, 'A')
  assert.deepEqual([a.record.tabId, a.record.takenOver, a.record.deliveries], ['tab-9', true, 1])
  assert.equal(t.sess.opened.length, 0, 'A stays bound to its restored tab')
  assert.ok(t.log().some((e) => e.id === 'A' && /restored tab tab-9 re-adopted/.test(e.note || '')))
  // B's tab did not come back (yet): kept for the restore grace, then dropped.
  assert.ok(t.s.runs.runOf(SRC, 'B'))
  assert.equal(t.s.runs.running(), 0, 'restored and unconfirmed records hold no slot (A is waiting)')
  await t.clock.advance(RUNS.RESTORE_GRACE_MS)
  await t.s.tick()
  assert.equal(t.s.runs.runOf(SRC, 'B'), null)
  assert.deepEqual((await t.storage.get(RUNS.KEY)).map((r) => [r.itemId, r.tabId, r.takenOver]), [['A', 'tab-9', true]])
  // The restored tab holds a slot only while it works.
  await t.set('tab-9', { status: 'working' })
  assert.equal(t.s.runs.running(), 1)
  await t.done()
})

test('the cap: a burst of 5 opens 3, the rest queue; a finished, permission-waiting or ended tab frees a slot', OPTS, async () => {
  const t = await setup()
  await t.push(downs(5))
  assert.equal(t.sess.opened.length, 3, 'starting tabs hold their slots: no burst past the cap')
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D4', 'D5'])
  const queued = t.log().filter((e) => e.step === 'cap')
  assert.equal(queued.length, 2)
  assert.match(queued[0].skip, /^queued: 3 Autopilot sessions running \(maxRunning 3\)/)
  const st = t.s.status()
  assert.deepEqual([st.running, st.queued, st.maxRunning], [3, 2, 3])
  await t.set('tab-1', { status: 'working' })
  assert.equal(t.sess.opened.length, 3, 'working still holds')
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.opened.length, 4, 'finished: the oldest queued item opens')
  assert.match(t.sess.opened[3].prompt, /id: D4/)
  await t.set('tab-2', { status: 'needs-permission' })
  assert.equal(t.sess.opened.length, 5)
  assert.match(t.sess.opened[4].prompt, /id: D5/)
  assert.deepEqual(t.s.runs.queued(), [])
  // Ended frees a slot too, and the item stays bound to the ended tab until it is closed.
  await t.set('tab-3', { status: 'ended' })
  assert.equal(t.s.runs.running(), 2)
  assert.ok(t.s.runs.runOf(SRC, 'D3'))
  await t.done()
})

test('maxRunning from the project setting; the global limit still logs and never queues', OPTS, async () => {
  const t = await setup({ settings: { maxRunning: 1 } })
  await t.push(downs(2))
  assert.equal(t.sess.opened.length, 1)
  assert.equal(t.s.runs.queued().length, 1)
  await t.done()
  // The playbook's perDay (Autopilot's global limit here): refused by a limit, logged, not queued.
  const lim = await setup({ playbooks: { down: front('perDay: 1\ncooldownMinutes: 0') }, settings: { maxRunning: 1 } })
  await lim.push(downs(2))
  assert.equal(lim.sess.opened.length, 1)
  assert.deepEqual(lim.s.runs.queued(), [], 'refused by a limit: logged, not queued')
  assert.equal(lim.log()[0].step, 'limit')
  assert.equal(lim.log()[0].skip, '1 sessions in 24 h for this playbook (perDay 1)')
  await lim.done()
})

test('the queue: one entry per key, re-checked with the latest copy (gone, new rev) when a slot frees', OPTS, async () => {
  const t = await setup({ settings: { maxRunning: 1 } })
  await t.push(downs(4, { rev: 'r1' }))
  assert.equal(t.sess.opened.length, 1)
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D2', 'D3', 'D4'])
  // A newer rev of a queued item: still one entry, in its place, and one "queued" line.
  await t.push([downs(1, { rev: 'r1' })[0], feedItem('D2', { title: 'site 2 down', rev: 'r2' }), ...downs(4, { rev: 'r1' }).slice(2)])
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D2', 'D3', 'D4'])
  assert.equal(t.log().filter((e) => e.step === 'cap' && e.id === 'D2').length, 1)
  // Meanwhile D3 left its feed and D4 got a new version. The feed changes with no verdict for D4 yet.
  t.feed.items = [downs(1, { rev: 'r1' })[0], feedItem('D2', { title: 'site 2 down', rev: 'r2' }), feedItem('D4', { title: 'site 4 down', rev: 'r2' })]
  t.s.onFeed(SRC)
  await t.idle()
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.opened.length, 2)
  assert.match(t.sess.opened[1].prompt, /id: D2/)
  assert.equal(t.s.runs.runOf(SRC, 'D2').record.rev, 'r2', 'the latest copy opens')
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D3', 'D4'], 'the cap is full again')
  await t.set('tab-2', { status: 'waiting' })
  assert.equal(t.sess.opened.length, 2, 'D3 is gone, D4 changed: neither opens')
  assert.deepEqual(t.s.runs.queued(), [])
  assert.ok(t.log().some((e) => e.id === 'D3' && e.skip === 'left its feed while queued: not opened'))
  assert.ok(t.log().some((e) => e.id === 'D4' && /^changed while queued \(rev r2\): not opened; its new version is judged again$/.test(e.skip || '')))
  // Switching off empties the queue (a tab keeps a slot busy so the queue is not drained first).
  await t.set('tab-2', { status: 'working' })
  await t.push([...t.feed.items, ...downs(6, { rev: 'r1' }).slice(4)])
  assert.ok(t.s.runs.queued().length >= 1)
  t.policy(policyOff())
  await t.tick()
  assert.deepEqual(t.s.runs.queued(), [])
  await t.done()
})

test('the queue: a queued item read meanwhile still opens (a read is not an answer)', OPTS, async () => {
  const t = await setup({ settings: { maxRunning: 1 } })
  await t.push(downs(2, { rev: 'r1' }))
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D2'])
  t.feed.items = [downs(1, { rev: 'r1' })[0], feedItem('D2', { title: 'site 2 down', rev: 'r1', read: true })]
  t.s.onFeed(SRC)
  await t.idle()
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.opened.length, 2, 'D2 was read: it opens all the same')
  assert.match(t.sess.opened[1].prompt, /id: D2/)
  await t.done()
})

test('the read rule on: a queued item read meanwhile is dropped from the queue, not opened, its claim released', OPTS, async () => {
  const t = await setup({ settings: { maxRunning: 1 }, readRule: () => 'rest' })
  await t.push(downs(2, { rev: 'r1' }))
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D2'])
  t.feed.items = [downs(1, { rev: 'r1' })[0], feedItem('D2', { title: 'site 2 down', rev: 'r1', read: true })]
  t.s.onFeed(SRC)
  await t.idle()
  await t.set('tab-1', { status: 'waiting' })
  await t.idle()
  assert.equal(t.sess.opened.length, 1, 'D2 is read: not opened')
  assert.deepEqual(t.s.runs.queued(), [])
  assert.ok(!t.appStorage.map.has(ownerKey('D2')), 'its claim released')
  assert.ok(t.log().some((e) => e.id === 'D2' && /your setting puts read items in Rest: not opened/.test(e.skip || '')))
  await t.done()
})

test('the read rule on: an item read during the last writes before the open is not opened', OPTS, async () => {
  const t = await setup({ readRule: () => 'rest' })
  const inc = t.appStorage.increment.bind(t.appStorage)
  // The day's session count is written after the first check: the person reads the item meanwhile.
  t.appStorage.increment = async (k) => {
    const n = await inc(k)
    if (k.endsWith(':sess')) t.feed.items = t.feed.items.map((x) => ({ ...x, read: true }))
    return n
  }
  await t.push([down('a')])
  await t.idle()
  assert.equal(t.sess.opened.length, 0)
  assert.equal(t.s.runs.list().length, 0)
  assert.ok(!t.appStorage.map.has(ownerKey('A')), 'its claim released')
  assert.ok(t.log().some((e) => /your setting puts read items in Rest: not opened/.test(e.skip || '')))
  await t.done()
})

test('a tab that ends right after opening is logged with its playbook', OPTS, async () => {
  const t = await setup({ playbooks: { down: front('model: opus\ncooldownMinutes: 0') } })
  await t.push([feedItem('A', { title: 'site down' })])
  await t.set('tab-1', { status: 'ended' })
  assert.deepEqual([t.log()[0].playbook, t.log()[0].step], ['down', 'run'])
  assert.match(t.log()[0].note, /tab tab-1 ended within a minute of opening: check the playbook's model and effort/)
  await t.set('tab-1', { title: 'x' })
  assert.equal(t.log().filter((e) => /ended within/.test(e.note || '')).length, 1, 'once')
  await t.done()
})

test('app support: unknown with no Claude tab, yes with typed, no on an older app (the model note)', OPTS, async () => {
  const t = await setup({ playbooks: { down: front('model: haiku\ncooldownMinutes: 0') } })
  assert.equal(t.s.runs.support(), 'unknown')
  await t.push([feedItem('A', { title: 'site down' })])
  assert.equal(t.s.runs.support(), 'yes')
  await t.done()
  const old = await setup({ playbooks: { down: front('model: haiku\ncooldownMinutes: 0') }, noTyped: true })
  await old.push([feedItem('A', { title: 'site down' })])
  assert.equal(old.s.runs.support(), 'no')
  await old.done()
})

// ---- updates into the item's tab, takeover and stop ----

test('updates merge to one pending (newest wins), delivered once when the tab waits', OPTS, async () => {
  const t = await running()
  await t.push([down('b')])
  await t.push([down('c')])
  assert.equal(t.sess.sent.length, 0, 'working: nothing typed')
  assert.equal(rec(t).pending, 'c')
  assert.equal(t.log()[0].note, 'updated (rev c): pending for tab tab-1, sent when Claude waits for input; replaces rev b')
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 1, 'one delivery of the latest state')
  const [s] = t.sess.sent
  assert.equal(s.tabId, 'tab-1')
  assert.equal(s.status, 'waiting')
  assert.match(s.text, /^Secretary: the item changed \(now rev c\)/)
  assert.ok(s.text.includes('ccc secretary stop ' + t.runId))
  assert.match(s.text, /bronos\.jira/, 'the source is named')
  assert.deepEqual([rec(t).deliveries, rec(t).rev, rec(t).pending], [1, 'c', null])
  assert.equal(t.log()[0].note, 'update rev c delivered into tab tab-1 (1 of 5)')
  // Another change while still waiting sends nothing more (nothing pending).
  await t.set('tab-1', { status: 'waiting', title: 'x' })
  assert.equal(t.sess.sent.length, 1)
  // A rev that comes while the tab already waits goes at once.
  await t.push([down('d')])
  assert.equal(t.sess.sent.length, 2)
  assert.match(t.sess.sent[1].text, /now rev d/)
  await t.done()
})

test('delivered only when waiting: starting, working and permission-waiting tabs keep it pending', OPTS, async () => {
  const t = await setup()
  await t.push([down('a')])
  await t.push([down('b')])
  // ('ended' is not in the list: an ended tab releases the item's claim, see the claims cases.)
  for (const status of ['starting', 'working', 'needs-permission', 'idle']) {
    await t.set('tab-1', { status })
    assert.equal(t.sess.sent.length, 0, status)
    assert.equal(rec(t).pending, 'b', status)
  }
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 1)
  await t.done()
})

test('a rev while the tab is opening becomes its pending update, sent once the tab waits', OPTS, async () => {
  const t = await setup()
  const { release, started } = await startHeld(t, down('a'))
  t.feed.items = [down('b')]
  t.s.onFeed(SRC)
  release()
  await started
  await t.idle()
  // Steps run one at a time, so rev b is decided once the open resolved: pending for the tab.
  assert.match(t.log().find((e) => e.step === 'update').note, /^updated \(rev b\): pending for tab tab-1/)
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 1)
  assert.match(t.sess.sent[0].text, /now rev b/)
  await t.done()
})

test('typed: the pending update is dropped, the tab is taken over for good (stored), nothing more is sent', OPTS, async () => {
  const t = await running()
  await t.push([down('b')])
  await t.set('tab-1', { typed: true })
  assert.deepEqual([rec(t).takenOver, rec(t).pending], [true, null])
  assert.equal((await t.storage.get(RUNS.KEY))[0].takenOver, true)
  assert.equal(t.log()[0].note, 'taken over: you typed in tab tab-1; nothing more is delivered into it (pending update rev b dropped)')
  await t.set('tab-1', { status: 'waiting' })
  await t.push([down('c')])
  assert.equal(t.sess.sent.length, 0)
  assert.equal(t.log()[0].skip, 'updated (rev c), taken over: you typed in the tab; nothing sent')
  await t.done()
})

test('a send main refuses is logged and the update dropped (no retry, no delivery counted)', OPTS, async () => {
  const t = await running()
  await t.push([down('b')])
  t.sess.sendError = 'the person is typing in this tab'
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.log()[0].skip, 'update rev b for tab tab-1: send refused: the person is typing in this tab; dropped')
  assert.deepEqual([rec(t).pending, rec(t).deliveries, rec(t).rev], [null, 0, 'a'])
  await t.set('tab-1', { status: 'waiting', title: 'again' })
  assert.equal(t.sess.sent.length, 0)
  await t.done()
})

test('unknown support sends nothing until a Claude tab tells; an older app (no typed) never gets an update', OPTS, async () => {
  const t = await setup()
  // The new tab is not listed yet (and no change event told of it): no Claude tab, support unknown.
  const emit = t.sess.emit
  t.sess.emit = () => {}
  hideNewTabs(t)
  await t.push([down('a')])
  await t.push([down('b')])
  t.sess.emit = emit
  assert.equal(t.s.runs.support(), 'unknown')
  assert.equal(rec(t).pending, 'b', 'kept while unknown')
  await t.s.tick()
  assert.equal(t.sess.sent.length, 0)
  // The tab shows up waiting: support yes, the update goes.
  t.sess.add({ tabId: 'tab-1', status: 'waiting' })
  await t.idle()
  assert.equal(t.sess.sent.length, 1)
  await t.done()

  const old = await setup({ noTyped: true })
  await old.push([down('a')])
  await old.set('tab-1', { status: 'waiting' })
  await old.push([down('b')])
  assert.equal(old.sess.sent.length, 0)
  assert.equal(old.log()[0].skip, 'updated (rev b), tab tab-1 open: nothing sent (this app does not report typing in a tab)')
  assert.equal(rec(old).pending, null)
  await old.done()
})

test('at most 5 deliveries into one tab, then "delivery cap"', OPTS, async () => {
  const t = await running()
  for (let i = 1; i <= 6; i++) {
    await t.push([down('v' + i)])
    await t.set('tab-1', { status: 'waiting' })
    await t.set('tab-1', { status: 'working' })
  }
  assert.equal(t.sess.sent.length, RUNS.DELIVERY_MAX)
  assert.equal(rec(t).deliveries, 5)
  assert.equal(t.log().find((e) => e.skip).skip, 'updated (rev v6), delivery cap: 5 updates were delivered into this tab; nothing sent')
  await t.done()
})

test('own reply (the newest part marked self by its source) is logged, not delivered; another newest part is', OPTS, async () => {
  const t = await running()
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }, { from: 'Ann', time: NOW, text: 'looking', self: true }]
  await t.push([down('b')])
  assert.equal(t.log()[0].skip, 'updated (rev b), your reply: not delivered')
  assert.equal(rec(t).pending, null)
  t.feed.parts.A = [{ from: 'Ann', time: NOW, text: 'looking', self: true }, { from: 'Bob', time: NOW, text: 'still down' }]
  await t.push([down('c')])
  assert.equal(rec(t).pending, 'c')
  await t.done()
})

test('no sessions switch, or switched off: logged, nothing pending', OPTS, async () => {
  const t = await running()
  // The source's switch goes off: the item's tab gets nothing more.
  t.policy(policyOff())
  await t.push([down('b')])
  assert.equal(t.log()[0].skip, 'updated (rev b), tab tab-1 open: nothing sent (Start Autopilot sessions is off for this source)')
  t.policy(livePolicy())
  t.settings.project.sessionsHere = false
  await t.push([down('c')])
  assert.equal(t.log()[0].skip, 'updated (rev c), tab tab-1 open: nothing sent (Autopilot sessions are off in this project (sessionsHere))')
  assert.equal(rec(t).pending, null)
  await t.done()
})

test('switching off drops the pending updates', OPTS, async () => {
  const t = await running()
  await t.push([down('b')])
  assert.equal(rec(t).pending, 'b')
  t.policy(policyOff())
  await t.tick()
  assert.equal(rec(t).pending, null)
  assert.match(t.log().find((e) => e.skip).skip, /^update rev b dropped: Start Autopilot sessions is off for this source$/)
  await t.done()
})

test('ccc secretary stop <run>: only from the run\'s own tab; then nothing more is delivered', OPTS, async () => {
  const t = await running()
  t.sess.add({ tabId: 'tab-9', status: 'waiting' })
  await t.idle()
  await t.push([down('b')])
  const none = await t.s.stop(t.runId, undefined)
  assert.equal(none.code, 1)
  assert.match(none.stderr, /only from the run's own Claude tab/)
  const other = await t.s.stop(t.runId, 'tab-9')
  assert.equal(other.code, 1)
  assert.equal(other.stderr, 'No Autopilot run ' + t.runId + ' in this tab.\n')
  assert.match(t.log()[0].note, /refused: tab tab-9 is not that run's tab/)
  const unknown = await t.s.stop('r000000000000', 'tab-1')
  assert.equal(unknown.code, 1)
  assert.equal(rec(t).stopped, false)
  assert.equal(rec(t).pending, 'b')
  const ok = await t.s.stop(t.runId, 'tab-1')
  assert.equal(ok.code, 0)
  assert.equal(ok.stdout, 'Autopilot run ' + t.runId + ' stopped: nothing more is sent to this tab.\n')
  assert.deepEqual([rec(t).stopped, rec(t).pending], [true, null])
  assert.equal((await t.storage.get(RUNS.KEY))[0].stopped, true)
  assert.match(t.log()[0].note, /stopped by its session/)
  await t.set('tab-1', { status: 'waiting' })
  await t.push([down('c')])
  assert.equal(t.sess.sent.length, 0)
  assert.equal(t.log()[0].skip, 'updated (rev c), stopped: the session ran ccc secretary stop; nothing sent')
  // Again: still fine, logged once.
  assert.equal((await t.s.stop(t.runId, 'tab-1')).code, 0)
  assert.equal(t.log().filter((e) => /stopped by its session/.test(e.note || '')).length, 1)
  await t.done()
})

// ---- Secretary's own: the gates before a start, the 20 a day, the own-reply check, the notice ----

test('Trial on: the answer says "would start down", nothing opens and nothing is logged', OPTS, async () => {
  const t = await setup({ policy: livePolicy({ trial: true }) })
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'would start down' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual(t.log(), [])
  assert.deepEqual(claimKeys(t.appStorage), [])
  assert.deepEqual(t.notices, [])
  await t.done()
})

test('the source\'s sessions switch off: logged, not opened', OPTS, async () => {
  const t = await setup({ policy: policyOff() })
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'sessions off for this source' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual([t.log()[0].step, t.log()[0].skip], ['gate', 'Start Autopilot sessions is off for this source: not opened'])
  await t.done()
})

test('sessionsHere off in this project: logged, not opened', OPTS, async () => {
  const t = await setup({ settings: { sessionsHere: false } })
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'sessions off in this project' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual([t.log()[0].step, t.log()[0].skip], ['gate', 'Autopilot sessions are off in this project (sessionsHere): not opened'])
  await t.done()
})

test('a playbook with no mode chosen on the page starts in Investigate; Act is only what the page says', OPTS, async () => {
  const t = await setup({ policy: livePolicy({ playbooks: {} }) })
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: true, note: null }])
  assert.match(t.sess.opened[0].prompt, /^You were started by Secretary for the playbook "down"\. Investigate only/)
  assert.equal(t.s.runs.runOf(SRC, 'A').record.mode, 'investigate')
  await t.done()
})

test('a playbook that is a symbolic link: no session, logged', OPTS, async () => {
  const folder = playbooksFolder()
  const real = path.join(folder, 'real.md')
  fs.writeFileSync(real, PLAYBOOK_BODY)
  const file = path.join(folder, 'playbooks', 'down.md')
  fs.rmSync(file)
  fs.symlinkSync(real, file)
  const t = await sessionsSetup({ folder })
  await t.push([down('a')])
  assert.equal(t.sess.opened.length, 0)
  assert.equal(t.log()[0].step, 'open')
  assert.match(t.log()[0].skip, /^playbook down not loaded: playbooks\/down\.md: a symbolic link$/)
  await t.done()
  fs.rmSync(folder, { recursive: true, force: true })
})

test('a base.md over its size limit: no session, logged', OPTS, async () => {
  const t = await setup({ base: 'x'.repeat(16 * 1024 + 1) })
  await t.push([down('a')])
  assert.equal(t.sess.opened.length, 0)
  assert.equal(t.log()[0].step, 'open')
  assert.match(t.log()[0].skip, /^playbook down not loaded: base\.md: over 16 KiB; no session opens until it is fixed$/)
  await t.done()
})

test('the 20 a day: the 20th opens, the 21st is refused before any claim is taken', OPTS, async () => {
  const e = await sessionsWindows()
  const day = 'd:' + dayOf(NOW) + ':sess'
  e.appStorage.map.set(day, 19)
  await e.a.push([down('a')])
  assert.equal(e.a.sess.opened.length, 1)
  assert.equal(e.appStorage.map.get(day), 20)
  // The 20th start is the day's last: told once, with its own start notice.
  assert.deepEqual(e.a.notices, [LIMIT_TEXT, 'Secretary started down for site down'])
  await e.b.push([feedItem('B', { title: 'site down', rev: 'a' })])
  assert.equal(e.b.sess.opened.length, 0)
  assert.deepEqual(e.b.answers, [{ ok: false, note: 'session limit reached' }])
  assert.deepEqual([e.b.log()[0].step, e.b.log()[0].skip], ['limit', 'the daily limit of 20 Autopilot sessions is reached'])
  assert.equal(e.claimKeys().length, 2, 'only a\'s claim')
  assert.equal(e.appStorage.map.get(day), 20, 'a refused start counts nothing')
  assert.deepEqual(e.b.notices, [], 'no second limit notice')
  await e.done()
})

test('the 20 a day: two windows past the check at once: the increment decides, one opens the 20th and tells, once', OPTS, async () => {
  const e = await sessionsWindows()
  const day = 'd:' + dayOf(NOW) + ':sess'
  e.appStorage.map.set(day, 19)
  // Both windows read the count before either increments it: the check sees 18 in both.
  const get = e.appStorage.get
  e.appStorage.get = async (k, ...rest) => (k === day ? 18 : get(k, ...rest))
  await e.a.push([down('a')])
  await e.b.push([feedItem('B', { title: 'site down', rev: 'a' })])
  assert.equal(e.a.sess.opened.length, 1, 'a took the 20th')
  assert.equal(e.b.sess.opened.length, 0, 'b answered 21 at the increment')
  assert.deepEqual([e.b.log()[0].step, e.b.log()[0].skip], ['limit', 'the daily limit of 20 Autopilot sessions is reached'])
  assert.equal([...e.a.notices, ...e.b.notices].filter((n) => n === LIMIT_TEXT).length, 1)
  assert.deepEqual(e.claimKeys().length, 2, "only a's claim: b's refused start released its own")
  await e.done()
})

test('the person answers while an update is pending: the older update goes too, never pasted later', OPTS, async () => {
  const t = await running()
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }]
  await t.push([down('b')])
  assert.equal(rec(t).pending, 'b', "Bob's message waits while Claude works")
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }, { from: 'Ann', time: NOW, text: 'yes, fixed', self: true }]
  await t.push([down('c')])
  assert.equal(t.log()[0].skip, 'updated (rev c), your reply: not delivered; the pending update (rev b) dropped too')
  assert.equal(rec(t).pending, null)
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 0, 'rev b is not pasted as "the item changed"')
  // Unreadable instead of the person's: the same.
  const u = await running()
  u.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }]
  await u.push([down('b')])
  u.feed.contentError = 'the mail server is down'
  await u.push([down('c')])
  assert.match(u.log()[0].skip, /could not be read to see who answered last\); the pending update \(rev b\) dropped too$/)
  assert.equal(rec(u).pending, null)
  await t.done()
  await u.done()
})

test('the own-reply check runs again at the paste: a reply seen in the full text since, or a text that cannot be read, drops it', OPTS, async () => {
  const t = await running()
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }]
  await t.push([down('b')])
  assert.equal(rec(t).pending, 'b')
  // The person's reply is in the full text (a source keeps the person's later replies at the rev) before a new rev.
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }, { from: 'Ann', time: NOW, text: 'yes, fixed', self: true }]
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 0)
  assert.equal(t.log()[0].skip, 'update rev b dropped: you answered after it')
  assert.equal(rec(t).pending, null)
  const u = await running()
  await u.push([down('b')])
  u.feed.contentError = 'the mail server is down'
  await u.set('tab-1', { status: 'waiting' })
  assert.equal(u.sess.sent.length, 0)
  assert.equal(u.log()[0].skip, "update rev b dropped: the item's full text could not be read to see who answered last")
  await t.done()
  await u.done()
})

test('the paste check re-reads the pending entry after its await: a newer rev is never dropped, an old one never pasted', OPTS, async () => {
  // The person's reply and a newer rev land while the content is read for rev b.
  const t = await running()
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }]
  await t.push([down('b')])
  assert.equal(rec(t).pending, 'b')
  t.feed.onContent = () => {
    t.feed.onContent = null
    t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }, { from: 'Ann', time: NOW, text: 'fixed', self: true }]
    t.s.runs.setPending(SRC, 'A', down('c'))
  }
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.sent.length, 0, 'rev b is not pasted')
  assert.equal(rec(t).pending, 'c', 'the newer rev is not dropped by the older one\'s refusal')
  // Not the person's this time: rev b's check passes, but rev c replaced it meanwhile, so b is not pasted.
  const u = await running()
  u.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }]
  await u.push([down('b')])
  // Rev c through the feed, as a real change comes: its onFeed job runs after this delivery, on the same queue.
  u.feed.onContent = () => {
    u.feed.onContent = null
    u.feed.items = [down('c')]
    u.s.onFeed(SRC)
  }
  await u.set('tab-1', { status: 'waiting' })
  const notes = u.log().map((e) => e.note || '')
  assert.ok(!notes.some((n) => /^update rev b delivered/.test(n)), 'rev b is not pasted')
  assert.equal(notes.filter((n) => /^update rev c delivered/.test(n)).length, 1, 'rev c is pasted once, on its own turn: ' + JSON.stringify(notes))
  assert.equal(u.sess.sent.length, 1)
  // The tab was typed in while the read was awaited: nothing is pasted.
  const v = await running()
  await v.push([down('b')])
  v.feed.onContent = () => {
    v.feed.onContent = null
    v.sess.list.find((x) => x.tabId === 'tab-1').typed = true
  }
  await v.set('tab-1', { status: 'waiting' })
  assert.equal(v.sess.sent.length, 0)
  await t.done()
  await u.done()
  await v.done()
})

test('own reply at the start: the newest part is the person\'s, so no session and no claim', OPTS, async () => {
  const t = await setup()
  t.feed.parts.A = [{ from: 'Bob', time: NOW, text: 'is it up?' }, { from: 'Ann', time: NOW, text: 'looking', self: true }]
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'you answered last' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual([t.log()[0].step, t.log()[0].skip], ['reply', 'you answered last: no session'])
  assert.deepEqual(claimKeys(t.appStorage), [])
  // The next rev ends with someone else's part: it opens.
  t.feed.parts.A = [{ from: 'Ann', time: NOW, text: 'looking', self: true }, { from: 'Bob', time: NOW, text: 'still down' }]
  await t.push([down('b')])
  assert.equal(t.sess.opened.length, 1)
  await t.done()
})

test('the full text unreadable: no session, logged', OPTS, async () => {
  const t = await setup()
  t.feed.contentError = 'the mail server is down'
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'not run' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual([t.log()[0].step, t.log()[0].skip], ['reply', "the item's full text could not be read to see who answered last: not opened"])
  assert.deepEqual(claimKeys(t.appStorage), [])
  await t.done()
  // The same on an update into an open tab: nothing is sent.
  const u = await running()
  u.feed.contentError = 'the mail server is down'
  await u.push([down('b')])
  assert.equal(u.log()[0].skip, "updated (rev b), tab tab-1 open: nothing sent (the item's full text could not be read to see who answered last)")
  assert.equal(rec(u).pending, null)
  await u.done()
})

test('a source that shares no full text: no session and no update (who answered last cannot be seen)', OPTS, async () => {
  const t = await setup()
  t.feed.noContent = true
  await t.push([down('a')])
  assert.deepEqual(t.answers, [{ ok: false, note: 'not run' }])
  assert.equal(t.sess.opened.length, 0)
  assert.deepEqual([t.log()[0].step, t.log()[0].skip], ['reply', "the source does not share its items' full text, so who answered last cannot be seen: not opened"])
  assert.deepEqual(claimKeys(t.appStorage), [])
  await t.done()
  // The source stops sharing while a tab is open: nothing more goes in.
  const u = await running()
  u.feed.noContent = true
  await u.push([down('b')])
  assert.equal(u.log()[0].skip, "updated (rev b), tab tab-1 open: nothing sent (the source does not share its items' full text, so who answered last cannot be seen)")
  assert.equal(rec(u).pending, null)
  await u.done()
})

test('a notice on every start, none for a queued item until it opens', OPTS, async () => {
  const t = await setup({ settings: { maxRunning: 2 } })
  await t.push(downs(3))
  assert.deepEqual(t.notices, [STARTED(1), STARTED(2)])
  assert.deepEqual(t.s.runs.queued().map((q) => q.itemId), ['D3'])
  await t.set('tab-1', { status: 'waiting' })
  assert.equal(t.sess.opened.length, 3)
  assert.deepEqual(t.notices, [STARTED(1), STARTED(2), STARTED(3)])
  // A refused start tells nobody.
  t.sess.openError = 'at most 5 sessions.open a minute'
  await t.push([feedItem('E', { title: 'site down' })])
  assert.equal(t.notices.length, 3)
  await t.done()
})

test('stop from another tab answers the same as an unknown run', OPTS, async () => {
  const t = await setup()
  await t.push(downs(2))
  const [r1, r2] = ['D1', 'D2'].map((id) => t.s.runs.runOf(SRC, id).record)
  assert.deepEqual([r1.tabId, r2.tabId], ['tab-1', 'tab-2'])
  // Tab 2 names tab 1's run, then a run that does not exist: the answers differ only by the id it named.
  const foreign = await t.s.stop(r1.runId, 'tab-2')
  const unknown = await t.s.stop('r000000000000', 'tab-2')
  assert.equal(foreign.code, 1)
  assert.equal(unknown.code, 1)
  assert.equal(foreign.stdout, unknown.stdout)
  assert.equal(foreign.stderr.replace(r1.runId, 'ID'), unknown.stderr.replace('r000000000000', 'ID'))
  assert.equal(r1.stopped, false)
  assert.equal(t.s.runs.runOf(SRC, 'D1').record.stopped, false, 'a foreign stop changes nothing')
  await t.done()
})
