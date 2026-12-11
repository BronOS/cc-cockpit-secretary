'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { createStore, recordOf, itemKey } = require('../dist/lib/store')
const { fakeAppStorage, fakeClock } = require('./helpers')

const v = (rev, basis, extra = {}) => ({ rev, basis, at: 1, group: 'now', keep: 'now', score: 5, summary: 's', why: 'w', due: '', actions: [], by: 'model', ...extra })

test('verdicts: at most 5, the text only on the newest, checked against the item it was read for', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  for (let i = 0; i < 7; i++) await s.putVerdict('mail', 'a', v(`r${i}`, 'b'))
  const rec = await s.getItem('mail', 'a')
  assert.equal(rec.verdicts.length, 5)
  assert.equal(rec.verdicts[0].rev, 'r6')
  assert.equal(rec.verdicts[0].summary, 's')
  assert.ok(rec.verdicts.slice(1).every((x) => x.summary === ''))
  assert.ok(Object.keys(rec.firstAt).length <= 5)
  // A record under another item's key is not that item's.
  app.map.set(itemKey('mail', 'b'), app.map.get(itemKey('mail', 'a')))
  assert.equal(await s.getItem('mail', 'b'), null)
  assert.equal(recordOf({ source: 'x', id: 'y' }, 'x', 'z'), null)
})

test('a write is skipped when the item moved on meanwhile', T, async () => {
  const s = createStore(fakeAppStorage(), null, { clock: fakeClock() })
  assert.equal(await s.putVerdict('mail', 'a', v('r1', 'b'), () => false), null)
  assert.equal(await s.getItem('mail', 'a'), null)
})

test('first: only the rev\'s first verdict, whatever the times; a person verdict is never replaced by the model', T, async () => {
  const s = createStore(fakeAppStorage(), null, { clock: fakeClock() })
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b1'))).first, true)
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b2'))).first, false, 'a re-judge under another basis')
  assert.equal((await s.putVerdict('mail', 'a', v('r2', 'b1'))).first, true)
  await s.putVerdict('mail', 'a', v('r2', 'p', { by: 'person', group: 'fyi' }))
  assert.deepEqual(await s.putVerdict('mail', 'a', v('r2', 'b3')), { first: false, person: true }, 'the person\'s verdict stands; the caller shows nothing of the model\'s')
  const rec = await s.getItem('mail', 'a')
  assert.ok(rec.verdicts.some((x) => x.by === 'person' && x.rev === 'r2'))
})

test('failed marks hold for their (rev, basis) and a verdict for it clears them', T, async () => {
  const s = createStore(fakeAppStorage(), null, { clock: fakeClock() })
  await s.markFailed('mail', 'a', 'r1', 'b')
  assert.deepEqual((await s.getItem('mail', 'a')).failed[0].rev, 'r1')
  await s.putVerdict('mail', 'a', v('r1', 'b'))
  assert.deepEqual((await s.getItem('mail', 'a')).failed, [])
})

test('failed marks are kept per basis: another basis\'s mark does not replace one; a new rev\'s replaces the old rev\'s', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  await s.markFailed('mail', 'a', 'r1', 'b1')
  await s.markFailed('mail', 'a', 'r1', 'b2')
  assert.deepEqual((await s.getItem('mail', 'a')).failed.map((f) => f.basis).sort(), ['b1', 'b2'])
  await s.markFailed('mail', 'a', 'r2', 'b1')
  assert.deepEqual((await s.getItem('mail', 'a')).failed.map((f) => [f.rev, f.basis]), [['r2', 'b1']])
  // A record written before: one object.
  app.map.set(itemKey('mail', 'z'), { source: 'mail', id: 'z', verdicts: [], firstAt: {}, failed: { rev: 'r1', basis: 'b1', at: 1 }, read: false, jira: [], ax: [], seen: 1 })
  assert.deepEqual((await s.getItem('mail', 'z')).failed, [{ rev: 'r1', basis: 'b1', at: 1 }])
})

test('claims: one window wins a minute; a lost race leaves nothing behind; a release frees it', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const a = createStore(app, null, { clock })
  const b = createStore(app, null, { clock })
  // Both ask at once: the increment decides.
  const [ra, rb] = await Promise.all([a.claim('mail', 'x', 'r1', 'B'), b.claim('mail', 'x', 'r1', 'B')])
  assert.deepEqual([ra, rb].sort(), [false, true])
  const winner = ra ? a : b
  const loser = ra ? b : a
  // The winner keeps it for its minute and the next two; the loser keeps losing.
  await clock.advance(60000)
  assert.equal(await winner.claim('mail', 'x', 'r1', 'B'), true)
  assert.equal(await loser.claim('mail', 'x', 'r1', 'B'), false)
  // After the winner's three minutes, anyone may take it.
  await clock.advance(3 * 60000)
  assert.equal(await loser.claim('mail', 'x', 'r1', 'B'), true)
  await loser.release('mail', 'x', 'r1', 'B')
  assert.equal(await winner.claim('mail', 'x', 'r1', 'B'), true)
  // Another rev or basis is another claim.
  assert.equal(await loser.claim('mail', 'x', 'r2', 'B'), true)
})

test('a storage failure lets the claim go on', T, async () => {
  const app = fakeAppStorage()
  app.fail = (op) => op === 'increment'
  assert.equal(await createStore(app, null, { clock: fakeClock() }).claim('m', 'x', 'r', 'b'), true)
})

test('the baseline is stored once per project and source', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const s = createStore(app, null, { clock })
  const t = await s.baseline('/p', 'mail')
  await clock.advance(60000)
  assert.equal(await s.baseline('/p', 'mail'), t)
  assert.notEqual(await s.baseline('/q', 'mail'), t)
})

test('instruction versions: numbered, the last 20 kept, per level', T, async () => {
  const app = fakeAppStorage()
  const proj = fakeAppStorage()
  const s = createStore(app, proj, { clock: fakeClock() })
  for (let i = 1; i <= 22; i++) await s.setIns('global', `text ${i}`)
  await s.setIns('project', 'p')
  const vs = await s.versions('global')
  assert.equal(vs.length, 20)
  assert.equal(vs[0].n, 22)
  assert.equal((await s.version('global', 22)).text, 'text 22')
  assert.equal(await s.version('global', 1), null)
  assert.equal((await s.getIns('global')).text, 'text 22')
  assert.equal((await s.getIns('project')).text, 'p')
  assert.equal((await s.versions('project')).length, 1)
})

test('prune: old claims, items past 30 days and past 5,000 go', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const s = createStore(app, null, { clock })
  const minute = Math.floor(clock.now() / 60000)
  app.map.set(`cl:abc:${minute - 20}`, 1)
  app.map.set(`cl:abc:${minute}`, 1)
  app.map.set('i:old', { source: 'm', id: 'o', seen: clock.now() - 31 * 86400000 })
  app.map.set('i:new', { source: 'm', id: 'n', seen: clock.now() })
  app.map.set('i:old2', { source: 'm', id: 'o2', seen: clock.now() - 40 * 86400000, ax: ['abc123:b1'] })
  app.map.set('ax:abc123', 1)
  app.map.set('d:20261205:act', 5)
  app.map.set('d:20261209:act', 5)
  app.map.set('u:20261120:xyz', { action: 'file' })
  app.map.set('u:20261201:xyz', { action: 'file' })
  app.map.set('model', { provider: 'other' })
  s.setLive(() => [])
  await s.prune()
  assert.deepEqual([...app.map.keys()].sort(), [`cl:abc:${minute}`, 'd:20261209:act', 'i:new', 'model', 'u:20261201:xyz'])
})

test('the log keeps the last 200', T, async () => {
  const s = createStore(fakeAppStorage(), fakeAppStorage(), { clock: fakeClock() })
  await s.appendLog(Array.from({ length: 150 }, (_, i) => ({ i })))
  await s.appendLog(Array.from({ length: 100 }, (_, i) => ({ i: 150 + i })))
  const log = await s.readLog()
  assert.equal(log.length, 200)
  assert.equal(log[199].i, 249)
})

/** An appStorage whose calls can be held: `hold(op, key)` returns a release; held calls wait until it is called. */
function gated(app) {
  const holds = []
  const wrap = (op) => async (...a) => {
    const h = holds.find((x) => x.op === op && a[0].startsWith(x.prefix) && !x.done)
    if (h) await h.wait
    return app[op](...a)
  }
  return {
    store: { ...app, get: wrap('get'), increment: wrap('increment') },
    hold(op, prefix) {
      let release
      const h = { op, prefix, done: false, wait: new Promise((r) => (release = r)) }
      holds.push(h)
      return () => {
        h.done = true
        release()
      }
    },
  }
}

test('claims: a window that read before another incremented still loses at the increment', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const g = gated(app)
  const a = createStore(g.store, null, { clock })
  const b = createStore(app, null, { clock })
  const release = g.hold('increment', 'cl:')
  const pa = a.claim('mail', 'x', 'r1', 'B') // reads, then waits at its increment
  await new Promise((r) => setImmediate(r))
  assert.equal(await b.claim('mail', 'x', 'r1', 'B'), true)
  release()
  assert.equal(await pa, false)
})

test('claims across a minute boundary: both may win (accepted: one duplicate request, the cache write is the same)', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock(Date.UTC(2026, 11, 10, 12, 0, 59, 500))
  const g = gated(app)
  const a = createStore(g.store, null, { clock })
  const b = createStore(app, null, { clock })
  const release = g.hold('increment', 'cl:')
  const pa = a.claim('mail', 'x', 'r1', 'B') // read minute m-1 and m-2 empty, increments minute m later
  await new Promise((r) => setImmediate(r))
  await clock.advance(1000) // now minute m+1: b reads m and m-1 (both still empty)
  assert.equal(await b.claim('mail', 'x', 'r1', 'B'), true)
  release()
  assert.equal(await pa, true)
})

test('first counts per project; a record from before projects were told apart keeps counting app-wide', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b1'), null, { project: '0000000a' })).first, true)
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b2'), null, { project: '0000000b' })).first, true, 'the other project\'s own first verdict')
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b3'), null, { project: '0000000b' })).first, false, 'its re-judge')
  assert.equal((await s.putVerdict('mail', 'b', v('r1', 'b1'))).first, true)
  assert.equal((await s.putVerdict('mail', 'b', v('r1', 'b2'), null, { project: '0000000b' })).first, false, 'a record with no projects: nothing old acts')
  const rec = await s.getItem('mail', 'a')
  assert.deepEqual(Object.keys(rec.firstBy).sort(), ['0000000a', '0000000b'])
})

test('a project that took the rev from the cache: its re-judge under the same or new instructions is not first', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  // P judges first; Q places P's verdict (same basis) and records its sight.
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b1'), null, { project: '0000000a' })).first, true)
  assert.equal(await s.sight('mail', 'a', 'r1', '0000000b'), 1)
  // An instructions edit: Q wins the claim and re-judges. Not news, so nothing acts.
  const q = await s.putVerdict('mail', 'a', v('r1', 'b2'), null, { project: '0000000b' })
  assert.equal(q.first, false)
  // A record write that lost Q's firstBy entry (two projects writing the record at once) still cannot make it first.
  const rec = app.map.get(itemKey('mail', 'a'))
  delete rec.firstBy['0000000b']
  app.map.set(itemKey('mail', 'a'), rec)
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b3'), null, { project: '0000000b' })).first, false)
})

test('a record that cannot be read: nothing written over it and nothing first; a failed sight counter is seen too', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  await s.putVerdict('mail', 'a', v('r1', 'b1'), null, { project: '0000000a' })
  const before = structuredClone(app.map.get(itemKey('mail', 'a')))
  app.fail = (op, k) => op === 'get' && k.startsWith('i:')
  assert.equal(await s.putVerdict('mail', 'a', v('r2', 'b1'), null, { project: '0000000a' }), null)
  app.fail = null
  assert.deepEqual(app.map.get(itemKey('mail', 'a')), before)
  app.fail = (op, k) => op === 'increment' && k.startsWith('fb:')
  const r = await s.putVerdict('mail', 'a', v('r3', 'b1'), null, { project: '0000000a' })
  assert.equal(r.first, false)
  assert.equal(await s.sight('mail', 'a', 'r3', '0000000a'), null)
})

test('prune keeps the record and ledger keys of an item still in a feed, and drops a gone item\'s sight keys with it', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const s = createStore(app, null, { clock })
  for (const id of ['live', 'gone']) {
    await s.putVerdict('mail', id, v('r1', 'b1'), null, { project: '0000000a' })
    await s.addAx('mail', id, `${id}hash:markRead`)
    app.map.set(`ax:${id}hash`, 1)
  }
  await s.sight('mail', 'gone', 'r1', '0000000b')
  s.setLive(() => [['mail', 'live', 'r1']])
  await clock.advance(31 * 86400000)
  await s.prune()
  assert.ok(app.map.has(itemKey('mail', 'live')))
  assert.ok(!app.map.has(itemKey('mail', 'gone')))
  const keys = [...app.map.keys()]
  assert.equal(keys.filter((k) => k.startsWith('ax:')).length, 1)
  assert.equal(keys.filter((k) => k.startsWith('fb:')).length, 1, 'only the live item\'s sight')
  assert.equal((await s.putVerdict('mail', 'live', v('r1', 'b2'), null, { project: '0000000a' })).first, false)
})

test('twenty saves from a Claude tab keep the last page-saved version and the last version of each earlier day', T, async () => {
  const clock = fakeClock()
  const s = createStore(fakeAppStorage(), null, { clock })
  await s.setIns('global', 'day 1 cli', 'cli')
  await s.setIns('global', 'the person\'s text', 'page')
  await clock.advance(86400000)
  for (let i = 0; i < 40; i++) await s.setIns('global', `tab save ${i}`, 'cli')
  const list = await s.versions('global')
  assert.equal(list.filter((x) => !x.kept).length, 20)
  const page = list.find((x) => x.kept === 'page')
  assert.equal(page.n, 2)
  assert.equal((await s.version('global', 2)).text, 'the person\'s text')
  assert.ok(list.some((x) => x.n === 2 && x.by === 'page'))
  assert.equal(await s.version('global', 1), null, 'not the last of its day, not page-saved')
  // A later page save replaces the page pin once it too leaves the 20.
  await s.setIns('global', 'newer page text', 'page')
  for (let i = 0; i < 25; i++) await s.setIns('global', `more ${i}`, 'cli')
  const pins = (await s.versions('global')).filter((x) => x.kept)
  assert.deepEqual(pins.filter((x) => x.kept === 'page').map((x) => x.n), [43])
  assert.ok(pins.some((x) => x.n === 2 && x.kept === 'day'), 'still the last version of its day once no longer the page pin')
  assert.equal((await s.version('global', 2)).text, 'the person\'s text')
})

test('a record from before sight keys: its revs are seen by every project, later revs are per project again', T, async () => {
  const app = fakeAppStorage()
  const s = createStore(app, null, { clock: fakeClock() })
  // The old shape: P's firstBy only, no sight counters, no sk.
  app.map.set(itemKey('mail', 'a'), { source: 'mail', id: 'a', verdicts: [v('r1', 'b1')], firstAt: { r1: 1 }, firstBy: { '0000000a': { r1: 1 } }, read: false, jira: [], ax: [], seen: 1 })
  assert.equal((await s.putVerdict('mail', 'a', v('r1', 'b2'), null, { project: '0000000b' })).first, false, 'Q took r1 from the cache before the upgrade')
  assert.equal((await s.putVerdict('mail', 'a', v('r2', 'b2'), null, { project: '0000000a' })).first, true)
  assert.equal((await s.putVerdict('mail', 'a', v('r2', 'b2'), null, { project: '0000000b' })).first, true, 'a new rev: each project\'s own first again')
})

test('no prune before the feeds are known; a pruned live item keeps a fresh seen and only its current rev\'s sights', T, async () => {
  const app = fakeAppStorage()
  const clock = fakeClock()
  const s = createStore(app, null, { clock })
  await s.putVerdict('mail', 'a', v('r1', 'b1'), null, { project: '0000000a' })
  await s.putVerdict('mail', 'a', v('r2', 'b1'), null, { project: '0000000a' })
  await clock.advance(31 * 86400000)
  await s.prune()
  assert.ok(app.map.has(itemKey('mail', 'a')), 'no live list yet: nothing pruned')
  s.setLive(() => [['mail', 'a', 'r2']])
  await s.prune()
  assert.ok(app.map.has(itemKey('mail', 'a')))
  assert.equal(app.map.get(itemKey('mail', 'a')).seen, clock.now(), 'seen refreshed for other windows\' prunes')
  assert.equal([...app.map.keys()].filter((k) => k.startsWith('fb:')).length, 1, 'the r1 sight went')
  assert.equal((await s.putVerdict('mail', 'a', v('r2', 'b2'), null, { project: '0000000a' })).first, false)
})

test('sight keys are capped: an item no window has shown for 3 days loses them, and at most FB_MAX stay', T, async () => {
  const { FB_MAX, FB_IDLE_MS } = require('../dist/lib/store')
  const app = fakeAppStorage()
  const clock = fakeClock()
  const s = createStore(app, null, { clock })
  const rec = (id, seen) => ({ source: 'mail', id, verdicts: [], firstAt: {}, read: false, jira: [], ax: [], seen })
  const { h } = require('../dist/lib/util')
  const fbOf = (id, n) => `fb:${h('mail', id)}:${String(n).padStart(16, '0')}:0000000a`
  app.map.set(itemKey('mail', 'idle'), rec('idle', clock.now() - FB_IDLE_MS - 60000))
  app.map.set(fbOf('idle', 1), 1)
  app.map.set(itemKey('mail', 'busy'), rec('busy', clock.now()))
  for (let n = 0; n < FB_MAX + 10; n++) app.map.set(fbOf('busy', n), 1)
  s.setLive(() => [])
  await s.prune()
  assert.ok(app.map.has(itemKey('mail', 'idle')), 'the record stays (30 days)')
  assert.ok(!app.map.has(fbOf('idle', 1)), 'its sight keys go after 3 days unseen')
  assert.equal([...app.map.keys()].filter((k) => k.startsWith('fb:')).length, FB_MAX)
})
