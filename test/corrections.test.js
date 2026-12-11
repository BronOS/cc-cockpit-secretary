'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, turns, until, cleanup, goLive } = require('./helpers')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000

async function win(v, opts = {}) {
  const clock = opts.clock || fakeClock()
  const appStorage = opts.appStorage || fakeAppStorage()
  if (opts.live) goLive(appStorage, clock)
  const src = fakeSource('mail', opts.items || [item('a', 'r1', clock.now() - MIN, { from: { name: 'Dana', address: 'dana@example.com' } })])
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict(v))
  const w = makeWindow({ clock, appStorage, sources: [src], server })
  await w.collect()
  await clock.advance(3000)
  return { w, src, clock, server, appStorage, svc: w.ctx.provided['inbox-placement'] }
}
const newRev = async ({ w, src, clock }, rev) => {
  src.items[0] = { ...src.items[0], rev, read: false, time: clock.now(), actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }] }
  w.set.emit('mail', 'item', src.items[0])
  await clock.advance(3000)
}

test('Wrong? "filed" files it now, with no would-note, even in Trial; Undo takes it back to keep', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'filed' }), { ok: true })
  let p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'filed')
  assert.equal(p.notes, undefined)
  assert.deepEqual(p.rowActions.map((a) => a.id), ['wrong', 'undo'])
  assert.equal(x.w.lastSync().data.groups.find((g) => g.id === 'filed').today, 1)
  assert.deepEqual(x.w.lastSync().data.groups.map((g) => g.name), ['Now', 'Today', 'FYI', 'Rest', 'Filed'], 'names as the text writes them')
  assert.deepEqual(await x.svc.rowAction(ref, 'undo'), { ok: true })
  p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'fyi')
})

test('Wrong? with the "Should be filed" choice files it; "Should not be filed" undoes a filing', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(x.w.placement('mail', 'a').wrongChoices.map((c) => c.id), ['file'])
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'fyi', actions: ['file'] }), { ok: true })
  assert.equal(x.w.placement('mail', 'a').group, 'filed')
  assert.deepEqual(x.w.placement('mail', 'a').wrongChoices.map((c) => c.id), ['not:file'])
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'today', actions: ['not:file'] }), { ok: true })
  const p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'today')
  assert.deepEqual(p.rowActions.map((a) => a.id), ['wrong'])
})

test('the person\'s verdict survives an instructions edit for its rev; a new rev is the model\'s again', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  await x.svc.rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'now' })
  await until(() => x.w.sec.cases.count() === 1, 'the case saved')
  const live = x.w.sec.engine.status().counters.requests
  const text = (await x.w.run(['instructions', 'get', '--global'])).stdout + '\n# Notes\nmore\n'
  assert.equal((await x.w.run(['instructions', 'set', '-'], { stdin: text })).code, 0)
  for (let i = 0; i < 5; i++) await x.clock.advance(2500)
  assert.equal(x.w.placement('mail', 'a').group, 'now')
  assert.equal(x.w.sec.engine.status().counters.requests, live, 'no re-judge of a corrected rev')
  // The one other request is the Save's re-check of the saved correction (no verdict written).
  assert.equal(x.server.chats.length, 2)
  assert.equal((await x.w.sec.evals.status()).last.counted, 1)
  await newRev(x, 'r2')
  assert.equal(x.w.placement('mail', 'a').group, 'fyi')
  assert.equal(x.server.chats.length, 3)
  assert.match(x.server.chats[2].messages[1].content, /you corrected an earlier version: group now/)
})

test('Wrong? saves a case: the judge\'s inputs, the expectation, read afresh in the background', T, async () => {
  const { createCorrections } = require('../dist/lib/corrections')
  const x = await win({ group: 'filed', keep: 'fyi', actions: ['markRead'] })
  const seeds = []
  const corr = createCorrections({ store: x.w.sec.store, engine: x.w.sec.engine, actor: x.w.sec.actor, ledger: x.w.sec.ledger, cases: { add: async (s) => seeds.push(s) }, clock: x.clock })
  const entry = x.w.sec.engine.entry('mail', 'a')
  const judgedAt = entry.verdict.at
  await x.clock.advance(10 * MIN)
  await corr.wrong(entry, { group: 'today', actions: ['not:markRead'], note: 'my manager', improve: true })
  await turns(20)
  assert.equal(seeds.length, 1)
  const s = seeds[0]
  assert.equal(s.now, judgedAt, 'the moment the model judged, not the press')
  assert.deepEqual(s.expected, { group: 'today', file: false, not: ['markRead', 'file'] })
  assert.deepEqual(s.got, { group: 'filed', actions: ['markRead'] })
  assert.deepEqual(s.kept, { history: true, lookups: true })
  assert.equal(s.source.pluginId, 'mail')
  assert.equal(s.source.hasContent, true)
  assert.equal(s.improve, true)
  assert.equal(s.partial, undefined)
})

test('after Wrong? the row says nothing the person ruled out: no "would mark read" after "Should not mark read"', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(x.w.placement('mail', 'a').notes, ['would mark read'], 'Trial on')
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'today', actions: ['not:markRead'] }), { ok: true })
  const p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'today')
  assert.equal(p.why, 'corrected by you')
  assert.equal(p.notes, undefined)
  assert.equal(x.src.acts.length, 0)
})

test('the correction\'s history line says what the person ruled out', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  await x.svc.rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'today', actions: ['not:markRead'] })
  await newRev(x, 'r2')
  assert.match(x.server.chats[1].messages[1].content, /you corrected an earlier version: group today, not mark read\n/)
})

test('Wrong? with a group and "Should be filed": filed wins, the row says which group lost, Undo goes there', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'today', actions: ['file'] }), { ok: true })
  let p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'filed')
  assert.equal(p.why, 'corrected by you: filed, as "Should be filed" asked (not Today)')
  assert.deepEqual(await x.svc.rowAction(ref, 'undo'), { ok: true })
  p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'today', 'the group picked with it')
})

test('Wrong? "Should not be filed" on a filed row with the form\'s default group: the row goes to its keep group, not filed again', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'fyi', actions: ['file'] }), { ok: true })
  assert.equal(x.w.placement('mail', 'a').group, 'filed')
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'filed', actions: ['not:file'] }), { ok: true })
  const p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'fyi')
  assert.deepEqual(p.rowActions.map((a) => a.id), ['wrong'], 'no filing left to undo')
  await until(() => x.w.sec.cases.count() === 2, 'both cases saved')
  // Case ids end in a random part, so find the second case by what it says.
  const last = x.w.sec.cases.ids().map((id) => x.w.sec.cases.read(id)).find((c) => c.expected.not.includes('file'))
  assert.equal(last.expected.group, 'fyi')
  assert.equal(last.expected.file, false)
})

test('a case saved after Secretary marked the item read freezes the item as the judge saw it', T, async () => {
  const { createCorrections } = require('../dist/lib/corrections')
  const x = await win({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { live: true })
  await until(() => x.src.acts.length === 1, 'marked read')
  x.src.items[0] = { ...x.src.items[0], read: true, actions: [{ id: 'open', label: 'Open' }, { id: 'markUnread', label: 'Mark unread' }] }
  x.w.set.emit('mail', 'item', x.src.items[0])
  await x.clock.advance(3000)
  const entry = x.w.sec.engine.entry('mail', 'a')
  assert.equal(entry.it.item.read, true)
  // Judged elsewhere first (no inputs here: the item now, with Secretary's own mark read taken back), then this window's
  // judge's frozen item. The first Wrong? undoes the mark read, so the order matters.
  for (const engine of [{ ...x.w.sec.engine, effective: () => x.w.sec.engine.effective(), inputsOf: () => null }, x.w.sec.engine]) {
    const seeds = []
    const corr = createCorrections({ store: x.w.sec.store, engine, actor: x.w.sec.actor, ledger: x.w.sec.ledger, cases: { add: async (s) => seeds.push(s) }, clock: x.clock })
    await corr.wrong(entry, { group: 'today', actions: ['not:markRead'] })
    await until(() => seeds.length === 1, 'the seed')
    const s = seeds[0]
    assert.equal(s.item.read, false)
    assert.ok(s.item.actions.some((a) => a.id === 'markRead'))
    assert.ok(!s.item.actions.some((a) => a.id === 'markUnread'))
  }
})

/** A window whose second chat waits for `release()`: the first judges r1, the second is the re-judge after a Save. */
async function held(groups) {
  let open
  const gate = new Promise((r) => (open = r))
  const x = await win({ group: groups[0], keep: groups[0], actions: [] })
  x.server.chat = async (body, n) => {
    if (n >= 1) await gate
    return chatAnswer(verdict({ group: groups[Math.min(n, groups.length - 1)], keep: 'fyi', actions: [] }))
  }
  const save = async () => {
    const text = (await x.w.run(['instructions', 'get', '--global'])).stdout + '\n# Notes\nmore ' + Math.random() + '\n'
    assert.equal((await x.w.run(['instructions', 'set', '-'], { stdin: text })).code, 0)
  }
  return { x, save, release: () => open() }
}

test('an answer that comes back after a Save is dropped; the item is judged again under the new instructions', T, async () => {
  const { x, save, release } = await held(['fyi', 'now', 'today', 'today'])
  await save()
  await until(async () => (await x.clock.advance(500), x.server.chats.length === 2), 'the re-judge asked')
  await save()
  release()
  await until(async () => (await x.clock.advance(500), x.server.chats.length >= 3 && x.w.placement('mail', 'a').group === 'today'), 'judged under the second Save')
  for (let i = 0; i < 4; i++) await x.clock.advance(1000)
  assert.equal(x.w.placement('mail', 'a').group, 'today', 'the answer under the first Save never shows')
})

test('an answer in flight does not undo a Wrong? pressed meanwhile', T, async () => {
  const { x, save, release } = await held(['fyi', 'now'])
  await save()
  await until(async () => (await x.clock.advance(500), x.server.chats.length === 2), 'the re-judge asked')
  assert.deepEqual(await x.svc.rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'today' }), { ok: true })
  release()
  for (let i = 0; i < 6; i++) await x.clock.advance(1000)
  const p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'today')
  assert.equal(p.why, 'corrected by you')
})
