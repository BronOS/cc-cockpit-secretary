'use strict'
// "Already read items always go to Rest" (an app schema switch, off by default): where a row is shown (provider.js) a
// read item's row is placed in the group named Rest, and the actor's gate runs nothing for it but a filing (gates.js).
// Judging is untouched: the model still judges read items.

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, cleanup, goLive } = require('./helpers')
const { restGroupOf, merge } = require('../dist/lib/instructions')
const { check, readHeld } = require('../dist/lib/gates')
const { createActor } = require('../dist/lib/actor')
const { policyOf } = require('../dist/lib/policy')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000
const ON = { readToRest: true }
const READ_WHY = /^Read: in Rest by your setting\./

/** The model answers per item title, in turn (the last answer repeats); returns the number of chats for an item. */
function perItem(server, answers) {
  const asked = {}
  server.chat = (body) => {
    const id = Object.keys(answers).find((k) => body.messages[1].content.includes(`Title ${k}`))
    const list = answers[id] || [{}]
    const n = (asked[id] = (asked[id] || 0) + 1) - 1
    return chatAnswer(verdict(list[Math.min(n, list.length - 1)]))
  }
  return (id) => server.chats.filter((c) => c.messages[1].content.includes(`Title ${id}`)).length
}

/** The person reads (or unreads) the item in its app: same rev, the offered action flips, the source tells. */
function readIn(w, src, id, read = true) {
  const it = src.items.find((x) => x.id === id)
  it.read = read
  it.actions = [{ id: 'open', label: 'Open' }, read ? { id: 'markUnread', label: 'Mark unread' } : { id: 'markRead', label: 'Mark read' }]
  w.set.emit('mail', 'item', { ...it })
}

const settleAll = async (clock) => {
  for (let i = 0; i < 5; i++) await clock.advance(2000)
}

const readItem = (id, clock, extra = {}) => item(id, 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'open', label: 'Open' }, { id: 'markUnread', label: 'Mark unread' }], ...extra })

test('the Rest group: the one named Rest in any case, never the special group; none, null', () => {
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- REST: b\n', '')), 'rest')
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- Later: b\n', '')), null)
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- Rest (special): b\n', '')), null)
  assert.equal(restGroupOf(null), null)
})


test('on: a read row is shown in Rest, its summary kept and its why led by "Read:"; an unread one as judged', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  perItem(server, { r: [{ group: 'now', keep: 'now', summary: 'Dana asks about lunch.' }], u: [{ group: 'now', keep: 'now' }] })
  const src = fakeSource('mail', [readItem('r', clock), item('u', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  const p = w.placement('mail', 'r')
  assert.equal(p.group, 'rest')
  assert.equal(p.summary, 'Dana asks about lunch.')
  assert.match(p.why, READ_WHY)
  assert.equal(w.placement('mail', 'u').group, 'now')
  // The verdict is the model's: the rule only places the row.
  assert.equal((await w.sec.store.getItem('mail', 'r')).verdicts[0].group, 'now')
  const why = (await w.run(['why', 'mail:r'])).stdout
  assert.match(why, /Group: now/)
  assert.match(why, /Shown in: rest \(it is read: the read rule/)
  assert.match(why, /Offered: nothing while it is read/)
  assert.doesNotMatch((await w.run(['why', 'mail:u'])).stdout, /Shown in:/)
  assert.match((await w.run(['status'])).stdout, /Already read items: shown in Rest by your setting/)
})

test('a Trial row in Rest says no would-do and offers no "Should not" choice but a filing\'s', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  // m: judged unread with Mark read (would-do in Trial mode); read by the person, it is not judged again.
  perItem(server, { m: [{ group: 'now', keep: 'now', actions: ['markRead'] }] })
  const src = fakeSource('mail', [item('m', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.deepEqual(w.placement('mail', 'm').notes, ['would mark read'])
  assert.ok(w.placement('mail', 'm').wrongChoices.some((c) => c.id === 'not:markRead'))
  readIn(w, src, 'm')
  await settleAll(clock)
  const p = w.placement('mail', 'm')
  assert.equal(p.group, 'rest')
  assert.equal(p.notes, undefined)
  assert.ok(!p.wrongChoices.some((c) => c.id === 'not:markRead'))
  assert.ok(p.wrongChoices.some((c) => c.id === 'file'), "the filing's choice stays")
})

test('unread again (same rev, or a new message) goes back to the verdict\'s group', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  perItem(server, { a: [{ group: 'now', keep: 'now' }], b: [{ group: 'today', keep: 'today' }] })
  const src = fakeSource('mail', [readItem('a', clock), readItem('b', clock)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  readIn(w, src, 'a', false)
  src.items[1] = item('b', 'r2', clock.now())
  w.set.emit('mail', 'item', src.items[1])
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  const p = w.placement('mail', 'b')
  assert.equal(p.rev, 'r2')
  assert.equal(p.group, 'today')
})

test("the person's verdict wins over the rule", T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  perItem(server, { a: [{ group: 'today', keep: 'today' }] })
  const src = fakeSource('mail', [readItem('a', clock)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  const r = await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'now' })
  assert.equal(r.ok, true)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  assert.doesNotMatch(w.placement('mail', 'a').why, READ_WHY)
})

test('a flip of the switch places every row again at once, with no model request', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  perItem(server, { a: [{ group: 'now', keep: 'now' }], u: [{ group: 'today', keep: 'today' }] })
  const src = fakeSource('mail', [readItem('a', clock), item('u', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  assert.doesNotMatch((await w.run(['status'])).stdout, /Already read items/, 'off: status says nothing of it')
  const asked = server.chats.length
  w.setSettings(ON)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  assert.equal(w.placement('mail', 'u').group, 'today')
  w.setSettings({})
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  assert.equal(server.chats.length, asked, 'no request, no re-judge')
  assert.equal(w.sec.engine.basis() !== null, true)
})

test('the special group: a read item waiting to be filed is shown in Rest (would file stays); a filed one stays in Filed', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  perItem(server, { f: [{ group: 'filed', keep: 'now' }] })
  const src = fakeSource('mail', [item('f', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'f').group, 'now')
  readIn(w, src, 'f')
  await settleAll(clock)
  const p = w.placement('mail', 'f')
  assert.equal(p.group, 'rest')
  assert.deepEqual(p.notes, ['would file to Filed'])
  // Trial off: the filing runs, and the filed row stays in Filed when read.
  const clock2 = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock2)
  const server2 = fakeServer()
  perItem(server2, { g: [{ group: 'filed', keep: 'fyi', actions: ['markRead'] }] })
  const src2 = fakeSource('mail', [item('g', 'r1', clock2.now() + 1000)])
  const w2 = makeWindow({ clock: clock2, appStorage, server: server2, sources: [src2], settings: ON })
  await w2.collect()
  await settleAll(clock2)
  assert.deepEqual(src2.acts, [{ id: 'g', action: 'markRead' }])
  assert.equal(src2.items[0].read, true)
  assert.equal(w2.placement('mail', 'g').group, 'filed')
})

test('Trial off: an item Secretary itself marked read is shown in Rest', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  perItem(server, { m: [{ group: 'today', keep: 'today', actions: ['markRead'] }] })
  const src = fakeSource('mail', [item('m', 'r1', clock.now() + 1000)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.deepEqual(src.acts, [{ id: 'm', action: 'markRead' }])
  const p = w.placement('mail', 'm')
  assert.equal(p.group, 'rest')
  assert.deepEqual(p.notes, ['marked read'], 'the fact stays')
})

test('no group named Rest (or only a special one): the switch does nothing and status says so', T, async () => {
  for (const groups of ['- Now: a\n- Later: b\n- Filed (special): c\n', '- Now: a\n- Later: b\n- Rest (special): c\n']) {
    const clock = fakeClock()
    const server = fakeServer()
    perItem(server, { a: [{ group: 'later', keep: 'later' }] })
    const src = fakeSource('mail', [readItem('a', clock)])
    const w = makeWindow({ clock, server, sources: [src], settings: ON, instructions: `# Groups\n${groups}` })
    await w.collect()
    await settleAll(clock)
    assert.equal(w.placement('mail', 'a').group, 'later')
    assert.match((await w.run(['status'])).stdout, /no group is named Rest/)
    cleanup()
  }
})

// ---- the actor's gate ----

const live = policyOf({ v: 1, trial: false, trialOffAt: 100, sources: { mail: { act: true, sessions: true } } })
const gateCase = (action, o = {}) => ({
  action,
  offered: new Set(['markRead', 'autopilot:night']),
  verdict: { group: action.id === 'file' ? 'filed' : 'fyi', keep: 'fyi', basis: 'B', by: 'model', actions: [] },
  special: 'filed',
  firstGroup: 'now',
  placed: 'fyi',
  source: 'mail',
  policy: live,
  sessions: true,
  first: true,
  firstAt: 5000,
  time: 4000,
  baseline: 1000,
  id: 'x',
  rev: 'r1',
  ourBasis: 'B',
  ...o,
})
const gateDeps = (read) => ({ current: async () => ({ rev: 'r1', read, actions: [{ id: 'markRead', label: 'Mark read' }] }), take: async () => true })

test('gate 5 under the read rule: nothing runs for an item read now but a filing; off, or unread, as before', T, async () => {
  const pb = { id: 'autopilot:night', label: 'night' }
  assert.deepEqual(await check(gateCase(pb, { readRule: true }), gateDeps(true)), { run: false, gate: 5, note: null })
  assert.deepEqual(await check(gateCase(pb, { readRule: false }), gateDeps(true)), { run: true })
  assert.deepEqual(await check(gateCase(pb, { readRule: true }), gateDeps(false)), { run: true })
  assert.deepEqual(await check(gateCase({ id: 'file' }, { readRule: true }), gateDeps(true)), { run: true })
  assert.equal(readHeld(true, 'markRead', { read: true }), true)
  assert.equal(readHeld(true, 'file', { read: true }), false)
  assert.equal(readHeld(null, 'markRead', { read: true }), false)
})

test('a cached playbook pick starts no session for an item read now while the rule is on, and is not used up by it', T, async () => {
  const now = 100000
  const started = []
  let rule = 'rest'
  const it = { source: 'mail', id: 'x', rev: 'r1', time: 50000, read: true, item: { id: 'x', title: 'X', actions: [] } }
  const actor = createActor({
    store: { getItem: async () => ({ firstAt: { r1: now - 1000 } }) },
    ledger: { live: () => false, liveFor: () => [] },
    sources: () => ({ get: () => ({ items: [{ id: 'x', rev: 'r1', read: true }] }) }),
    effective: () => ({ groups: [{ id: 'now' }, { id: 'rest' }, { id: 'filed', special: true }], special: 'filed', autopilot: [{ name: 'night', text: 'x' }] }),
    baselineOf: () => 1000,
    readPolicy: async () => live,
    readRule: () => rule,
    sessions: { available: true, CACHED_FRESH_MS: 3600000, noteOf: () => null, noteRow() {}, start: async (a) => started.push(a) },
    notify() {},
    clock: { now: () => now, setTimeout, clearTimeout },
  })
  actor.setPolicy(live)
  const pick = () => actor.preview(it, { rev: 'r1', group: 'now', keep: 'now', actions: ['autopilot:night'], by: 'model' }, [{ id: 'autopilot:night', label: 'night' }])
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  }
  pick()
  await flush()
  assert.equal(started.length, 0, 'read, the rule on')
  // Switched off: the same rev's pick is tried now (the read did not use it up).
  rule = null
  pick()
  await flush()
  assert.equal(started.length, 1)
})

test('a row in Rest keeps only the filing\'s own notes: a playbook named "file" is not a filing', () => {
  const { createProvider } = require('../dist/lib/provider')
  const eff = { ok: true, groups: [{ id: 'now', name: 'Now' }, { id: 'rest', name: 'Rest' }, { id: 'filed', name: 'Filed', special: true }], special: 'filed' }
  const entry = { key: 'mail\u0000x', it: { source: 'mail', id: 'x', rev: 'r1', read: true, item: { id: 'x', actions: [] } }, state: 'judged', verdict: { rev: 'r1', group: 'filed', keep: 'now', score: 1, summary: 's', why: 'w', actions: ['autopilot:file'], by: 'model' } }
  const p = createProvider({
    engine: { entry: () => entry, effective: () => eff, basis: () => 'B', keys: () => [] },
    ledger: { live: () => false, liveFor: () => [], todayCount: () => 0 },
    actor: { notesFor: () => ['would start file', 'not allowed: start file', 'would file to Filed', 'marked read'] },
    corrections: {},
    readRule: () => 'rest',
    emit() {},
    status: () => ({ text: '' }),
  })
  const pl = p.placementOf('mail\u0000x')
  assert.equal(pl.group, 'rest')
  assert.deepEqual(pl.notes, ['would file to Filed', 'marked read'])
})
