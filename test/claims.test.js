'use strict'
// Ported from Autopilot's test/claims.test.js (cc-cockpit-autopilot 0.5.0) for autopilot/claims.js, with the
// renamed keys (`pc:`, `po:`, `pt:`): one window per item, the claim won and lost, released only by its owner,
// stale claims (clock AND awake passes), the sweep, the re-adoption after a restart. Autopilot's cases with two hosts
// over one store go with the sessions part, which this is the store of. Each case keeps Autopilot's name.
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../dist/lib/autopilot/claims')
const { h: utilH } = require('../dist/lib/util')
const { fakeAppStorage, NOW, MIN, HOUR } = require('./autopilot-fakes')

const T = { timeout: 10000 }

const SRC = 'bronos.jira'
const run = (itemId, runId, o = {}) => ({ source: SRC, itemId, runId, rule: 'site-down', ...o })

/** Two windows' claims over one store, each with its own clock (`at`). */
function pair() {
  const store = fakeAppStorage()
  const clock = { t: NOW }
  const now = () => clock.t
  return { store, clock, a: C.createClaims({ store, project: '/work/a', now }), b: C.createClaims({ store, project: '/work/b', now }) }
}
/** `n` 60 s passes of `w` (claims.js counts a pass at most every 30 s). */
async function passes(p, w, n) {
  let out
  for (let i = 0; i < n; i++) {
    p.clock.t += MIN
    out = await w.tick()
  }
  return out
}

test('keys: a hash of the item (no item text, far under 200 characters), at most three per claim', T, async () => {
  const p = pair()
  const id = `SUP-1 ${'é'.repeat(300)} ../../etc`
  assert.deepEqual(await p.a.claim(run(id, 'r000000000001')), { ok: true })
  const keys = [...p.store.map.keys()]
  const h = C.hashOf(SRC, id)
  assert.match(h, /^[0-9a-f]{32}$/)
  assert.deepEqual(keys.sort(), [`pc:${h}`, `po:${h}`])
  assert.ok(keys.every((k) => k.length < 200 && !k.includes('SUP')))
  assert.equal(C.hashOf(SRC, 'a'), C.hashOf(SRC, 'a'))
  assert.notEqual(C.hashOf('x.y', 'a'), C.hashOf('x.yz', 'a'))
  assert.notEqual(C.hashOf('a', 'b\u0000c'), C.hashOf('a\u0000b', 'c'), 'the separator is part of the hash')
  const o = p.store.map.get(`po:${h}`)
  assert.deepEqual(Object.keys(o), ['source', 'itemId', 'project', 'runId', 'rule', 'at', 'seen'])
  assert.deepEqual([o.project, o.runId, o.rule, o.at, o.seen], ['/work/a', 'r000000000001', 'site-down', NOW, NOW])
  await assert.rejects(p.a.claim(run('x', 'r 1')), /bad run/)
  await assert.rejects(p.a.claim(run('x', 'x'.repeat(65))), /bad run/)
})

test('won and lost: one owner per item, also when two windows claim at the same moment', T, async () => {
  const p = pair()
  assert.deepEqual(await p.a.claim(run('A', 'ra')), { ok: true })
  const lost = await p.b.claim(run('A', 'rb'))
  assert.equal(lost.ok, false)
  assert.deepEqual([lost.owner.project, lost.owner.runId], ['/work/a', 'ra'])
  assert.equal(p.a.owns(SRC, 'A'), true)
  assert.equal(p.b.owns(SRC, 'A'), false)
  // Again for the same run: still ours, nothing new written.
  const before = p.store.calls
  assert.deepEqual(await p.a.claim(run('A', 'ra')), { ok: true })
  assert.equal(p.store.calls - before, 1, 'one read')
  // At the same moment: main applies one increment at a time, so exactly one wins.
  const both = await Promise.all([p.a.claim(run('B', 'ra2')), p.b.claim(run('B', 'rb2'))])
  assert.deepEqual(both.map((r) => r.ok).sort(), [false, true])
  assert.equal(p.store.map.get(`pc:${C.hashOf(SRC, 'B')}`), 2)
})

test('released: only by the owner; a claim another window holds is never touched', T, async () => {
  const p = pair()
  await p.a.claim(run('A', 'ra'))
  const snapshot = new Map(p.store.map)
  assert.equal(await p.b.release(SRC, 'A'), false, 'not ours: nothing deleted')
  assert.deepEqual(p.store.map, snapshot)
  assert.equal(await p.a.release(SRC, 'A'), true)
  assert.equal(p.store.map.size, 0, 'po, then pc: both gone')
  assert.equal(p.a.owns(SRC, 'A'), false)
  assert.equal(await p.a.release(SRC, 'A'), false, 'twice: nothing to do')
  assert.deepEqual(await p.b.claim(run('A', 'rb')), { ok: true }, 'free again')
  // A window that lost its claim to a takeover does not delete the new owner's keys on its release.
  await p.a.claim(run('C', 'ra3'))
  const h = C.hashOf(SRC, 'C')
  p.store.map.set(`po:${h}`, { ...p.store.map.get(`po:${h}`), project: '/work/b', runId: 'rb3' })
  assert.equal(await p.a.release(SRC, 'C'), false)
  assert.equal(p.store.map.get(`po:${h}`).runId, 'rb3')
  assert.equal(p.a.owns(SRC, 'C'), false)
})

test('stale: freed only after 3 h by the clock AND 30 passes of watching; a live owner refreshes every 10 min', T, async () => {
  const p = pair()
  await p.a.claim(run('A', 'ra'))
  // A sleep: the clock jumps 8 h. The owner has not had its pass yet, so the record looks old, but
  // the other window has watched it for no awake time at all: lost.
  p.clock.t += 8 * HOUR
  assert.equal((await p.b.claim(run('A', 'rb'))).ok, false)
  // The owner wakes and refreshes: `seen` moves, the watch starts over.
  await p.a.tick()
  const h = C.hashOf(SRC, 'A')
  assert.equal(p.store.map.get(`po:${h}`).seen, p.clock.t)
  // Owner A is gone now (a crash): no more refreshes. b starts watching the record at its 5th pass
  // (so its sweeps, every 10 passes, do not free it first); 29 passes of watching are not enough
  // even 3 h on, the 30th is.
  p.clock.t += 3 * HOUR
  await passes(p, p.b, 5)
  assert.equal((await p.b.claim(run('A', 'rb'))).ok, false)
  await passes(p, p.b, 29)
  assert.equal((await p.b.claim(run('A', 'rb'))).ok, false)
  await passes(p, p.b, 1)
  const took = await p.b.claim(run('A', 'rb'))
  assert.equal(took.ok, true)
  assert.equal(took.took.runId, 'ra')
  assert.equal(p.store.map.get(`po:${h}`).runId, 'rb')
  assert.equal(p.store.map.get(`pt:${h}:ra`), 1, 'the take lock let one window through')
  // A pass burst (the refresh button) does not count: 30 passes within 30 s are one.
  const q = pair()
  await q.a.claim(run('A', 'ra'))
  q.clock.t += 4 * HOUR
  await q.b.claim(run('A', 'rb'))
  for (let i = 0; i < 40; i++) await q.b.tick()
  assert.equal((await q.b.claim(run('A', 'rb'))).ok, false)
  // The clock alone is not enough either: a record watched for 30 passes but refreshed 2 h ago stays.
  const r = pair()
  await r.a.claim(run('A', 'ra'))
  r.clock.t += 2 * HOUR
  await r.b.claim(run('A', 'rb'))
  await passes(r, r.b, 30)
  assert.equal((await r.b.claim(run('A', 'rb'))).ok, false, '2 h 30 min since the refresh: under 3 h')
})

test('lost: the old owner sees the takeover on its next refresh and stops; its release leaves the keys alone', T, async () => {
  const p = pair()
  await p.a.claim(run('A', 'ra'))
  p.clock.t += 4 * HOUR
  await passes(p, p.b, 5)
  await p.b.claim(run('A', 'rb'))
  await passes(p, p.b, 30)
  assert.equal((await p.b.claim(run('A', 'rb'))).took.runId, 'ra')
  const out = await p.a.tick()
  assert.deepEqual(out.lost.map((l) => [l.itemId, l.runId, l.owner.project]), [['A', 'ra', '/work/b']])
  assert.equal(p.a.owns(SRC, 'A'), false)
  assert.equal(await p.a.release(SRC, 'A'), false)
  assert.equal(p.b.owns(SRC, 'A'), true)
  // b releases: its take lock goes too.
  assert.equal(await p.b.release(SRC, 'A'), true)
  assert.equal(p.store.map.size, 0)
})

test('the sweep: stale claims freed, own leftovers at once, a counter with no owner and an old take lock after two sweeps', T, async () => {
  const p = pair()
  const h = (id) => C.hashOf(SRC, id)
  await p.a.claim(run('stale', 'ra'))
  await p.a.claim(run('live', 'ra2'))
  // A crash between the increment and the owner write: a counter with no owner.
  p.store.map.set(`pc:${h('orphan')}`, 1)
  // A take lock whose owner run is gone.
  p.store.map.set(`pt:${h('gone')}:rx`, 1)
  // Secretary's other keys in the same store are never touched: a judging claim (its `pc:` is Autopilot's old
  // counter prefix), the policy, an item record.
  const others = [`cl:${h('orphan')}:29000000`, 'policy', `i:${h('x')}`]
  for (const k of others) p.store.map.set(k, k === 'policy' ? { v: 1 } : 1)
  // b's own leftover from before a restart: same project, a run b does not hold.
  p.store.map.set(`po:${h('mine-old')}`, { source: SRC, itemId: 'mine-old', project: '/work/b', runId: 'rold', rule: 'x', at: NOW, seen: NOW })
  p.store.map.set(`pc:${h('mine-old')}`, 1)
  p.clock.t += 4 * HOUR
  // a keeps "live" fresh; "stale" is a's too, so a refreshes both: make "stale" another window's.
  p.store.map.set(`po:${h('stale')}`, { ...p.store.map.get(`po:${h('stale')}`), project: '/work/c', runId: 'rc' })
  let freed = []
  let cleaned = 0
  for (let i = 0; i < 40; i++) {
    p.clock.t += MIN
    for (const o of [await p.a.tick(), await p.b.tick()]) {
      freed.push(...(o.freed || []).map((f) => f.itemId))
      cleaned += o.cleaned || 0
    }
  }
  assert.ok(freed.includes('mine-old'), 'own leftover')
  assert.ok(freed.includes('stale'), 'another window\'s stale claim, freed by one of the two')
  assert.equal(freed.filter((x) => x === 'stale').length, 1, 'once: the take lock')
  assert.ok(!freed.includes('live'), 'a refreshed claim stays')
  assert.equal(p.store.map.has(`po:${h('live')}`), true)
  assert.equal(p.store.map.has(`po:${h('stale')}`), false)
  assert.equal(p.store.map.has(`pc:${h('orphan')}`), false)
  assert.equal(p.store.map.has(`pt:${h('gone')}:rx`), false)
  for (const k of others) assert.equal(p.store.map.has(k), true, k)
  assert.ok(cleaned >= 2)
  // Bounded: what is left is a's live claim (two keys), Secretary's other keys, and the newest take locks only.
  const left = [...p.store.map.keys()].filter((k) => !k.startsWith('pt:'))
  assert.deepEqual(left.sort(), [`pc:${h('live')}`, `po:${h('live')}`, ...others].sort())
})

test('adopt: a restart keeps its own claim by run id; a counter left by a cut-short release is no reason to give the tab up', T, async () => {
  const p = pair()
  await p.a.claim(run('A', 'ra'))
  const before = new Map(p.store.map)
  // A new host of the same project (after a restart): the record's run id.
  const a2 = C.createClaims({ store: p.store, project: '/work/a', now: () => p.clock.t })
  assert.deepEqual(await a2.claim(run('A', 'ra'), { adopt: true }), { ok: true })
  assert.deepEqual(p.store.map, before, 'kept as it was')
  assert.equal(a2.owns(SRC, 'A'), true)
  // A quit cut a release short: the owner went, the counter stayed.
  p.store.map.delete(`po:${C.hashOf(SRC, 'B')}`)
  p.store.map.set(`pc:${C.hashOf(SRC, 'B')}`, 1)
  assert.equal((await p.b.claim(run('B', 'rb'))).ok, false, 'a fresh claim loses to the counter')
  assert.deepEqual(await a2.claim(run('B', 'ra2'), { adopt: true }), { ok: true }, 'the tab\'s own record adopts it')
  // Another window's live claim is never taken by an adoption.
  await p.b.claim(run('C', 'rb3'))
  assert.equal((await a2.claim(run('C', 'ra3'), { adopt: true })).ok, false)
})

// ---- Secretary's additions ----

test('the claim hash is the keys table\'s h(source, id), and the prefixes never meet Secretary\'s own keys', T, () => {
  for (const [s, i] of [[SRC, 'A'], ['bronos.gmail', 'x y'], ['a', '']]) assert.equal(C.hashOf(s, i), utilH(s, i))
  assert.deepEqual([C.COUNT, C.OWNER, C.TAKE], ['pc:', 'po:', 'pt:'])
  // Secretary's keys (the keys table): none starts with a claim prefix, so the sweep's prefix walks never see them.
  for (const k of ['i:', 's:', 'k:', 'cl:', 'b:', 'ax:', 'd:', 'u:', 'policy', 'model', 'ins', 'ins:v:1']) {
    for (const p of [C.COUNT, C.OWNER, C.TAKE]) assert.equal(k.startsWith(p), false, `${k} vs ${p}`)
  }
})

test('fail closed: a store that does not answer rejects the claim (the caller opens nothing)', T, async () => {
  const p = pair()
  p.store.failing = true
  await assert.rejects(p.a.claim(run('A', 'ra')), /not answering/)
  assert.equal(p.a.owns(SRC, 'A'), false)
  p.store.failing = false
  assert.deepEqual(await p.a.claim(run('A', 'ra')), { ok: true })
})


test("holder: another window's live claim, read only; null for its own, none, or one not refreshed for 3 hours", T, async () => {
  const p = pair()
  assert.equal(await p.b.holder(SRC, 'SUP-1'), null, 'none')
  await p.a.claim(run('SUP-1', 'r000000000001'))
  assert.equal(await p.a.holder(SRC, 'SUP-1'), null, "the window's own")
  const o = await p.b.holder(SRC, 'SUP-1')
  assert.deepEqual([o.project, o.runId, o.rule], ['/work/a', 'r000000000001', 'site-down'])
  assert.equal(p.b.owns(SRC, 'SUP-1'), false, 'nothing taken')
  const before = JSON.stringify([...p.store.map])
  await p.b.holder(SRC, 'SUP-1')
  assert.equal(JSON.stringify([...p.store.map]), before, 'nothing written')
  p.clock.t += 3 * HOUR
  assert.equal(await p.b.holder(SRC, 'SUP-1'), null, 'not refreshed for 3 hours')
})
