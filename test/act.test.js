'use strict'
// Task B through the whole plugin: verdicts acted on through the gates, the placements Inbox gets, Undo, Wrong?.

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { h, dayOf } = require('../dist/lib/util')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, turns, until, cleanup, goLive } = require('./helpers')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000

/** A window acting live on one mail source, the model answering `v`. */
async function live(v, opts = {}) {
  const clock = opts.clock || fakeClock()
  const appStorage = opts.appStorage || fakeAppStorage()
  if (!opts.trial) goLive(appStorage, clock)
  const src = opts.src || fakeSource('mail', opts.items || [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = typeof v === 'function' ? v : () => chatAnswer(verdict(v))
  const w = makeWindow({ clock, appStorage, sources: [src], server, storage: opts.storage })
  await w.collect()
  await clock.advance(3000)
  return { w, src, clock, appStorage, server }
}

test('Trial off: an action the instructions ask for is run, recorded and undoable; the row says what was done', T, async () => {
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  assert.deepEqual(src.acts, [{ id: 'a', action: 'markRead' }])
  const p = w.placement('mail', 'a')
  assert.equal(p.state, 'judged')
  assert.equal(p.group, 'fyi')
  assert.deepEqual(p.notes, ['marked read'])
  assert.deepEqual(p.rowActions.map((a) => a.id), ['wrong', 'undo'])
  assert.ok([...w.appStorage.map.keys()].some((k) => k.startsWith(`u:${dayOf(w.clock.now())}:`)))
  assert.equal(w.appStorage.map.get(`d:${dayOf(w.clock.now())}:act`), 1)
})

test('Trial on (the default): nothing runs; the row says would', T, async () => {
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { trial: true })
  assert.equal(src.acts.length, 0)
  assert.deepEqual(w.placement('mail', 'a').notes, ['would mark read'])
  assert.deepEqual(w.placement('mail', 'a').rowActions.map((a) => a.id), ['wrong'])
})

test('filing: the row goes to the special group, today counts it, Undo takes it back to keep with a correction', T, async () => {
  const { w, src, clock } = await live({ group: 'filed', keep: 'fyi', actions: [] })
  assert.equal(w.placement('mail', 'a').group, 'filed')
  assert.deepEqual(w.placement('mail', 'a').notes, ['filed to Filed'], 'the group by its name as written')
  const sync = w.lastSync()
  assert.equal(sync.data.groups.find((g) => g.id === 'filed').today, 1)
  assert.equal(sync.data.groups[0].badge, true)
  assert.equal(src.acts.length, 0, 'filing calls no source action')
  const r = await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'undo')
  assert.deepEqual(r, { ok: true })
  await turns(20)
  const p = w.placement('mail', 'a')
  assert.equal(p.group, 'fyi')
  assert.equal(p.why, 'corrected by you')
  assert.equal(w.lastSync().data.groups.find((g) => g.id === 'filed').today, 0)
  const rec = await w.sec.store.getItem('mail', 'a')
  assert.ok(rec.verdicts.some((v) => v.by === 'person' && v.group === 'fyi'))
  // A re-judge never moves it back: the person's verdict holds for the rev.
  await clock.advance(5 * MIN)
  assert.equal(w.placement('mail', 'a').group, 'fyi')
})

test('Undo of a mark read marks it unread when the item offers it, else says it cannot', T, async () => {
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  const r = await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'undo')
  assert.deepEqual(r, { ok: true })
  assert.deepEqual(src.acts.map((a) => a.action), ['markRead', 'markUnread'])
  const { w: w2, src: src2 } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  src2.items[0].actions = [{ id: 'open', label: 'Open' }] // a source with no Mark unread
  src2.items[0].read = true
  w2.set.emit('mail', 'item', src2.items[0])
  await turns(30)
  const r2 = await w2.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'undo')
  assert.equal(r2.ok, false)
  assert.match(r2.message, /cannot mark it unread/)
})

test('Act off for the source: not allowed, nothing runs', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  appStorage.map.set('policy', { v: 1, trial: false, trialOffAt: 0, sources: { mail: { act: false } } })
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock, appStorage, trial: true })
  assert.equal(src.acts.length, 0)
  assert.deepEqual(w.placement('mail', 'a').notes, ['not allowed: mark read'])
  const log = await w.sec.store.readLog()
  assert.deepEqual(log[0].refused, [{ action: 'markRead', note: 'not allowed: mark read' }])
})

test('an unreadable policy allows nothing', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  appStorage.map.set('policy', { v: 99 })
  const { w, src } = await live({ group: 'filed', keep: 'fyi', actions: ['markRead'] }, { clock, appStorage, trial: true })
  assert.equal(src.acts.length, 0)
  assert.equal(w.placement('mail', 'a').group, 'fyi')
  assert.equal((await w.sec.status()).chip, 'settings unreadable: nothing runs')
})

test('no source action on an item placed in the first group', T, async () => {
  const { w, src } = await live({ group: 'now', keep: 'now', actions: ['markRead'] })
  assert.equal(src.acts.length, 0)
  assert.deepEqual(w.placement('mail', 'a').notes, ['not allowed: mark read'])
})

test('news only: an item older than the source\'s first sight, or a re-judge, only places', T, async () => {
  const clock = fakeClock()
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock, items: [item('old', 'r1', clock.now() - 60 * MIN)] })
  assert.equal(src.acts.length, 0)
  assert.equal(w.placement('mail', 'old').notes, undefined)
  // A re-judge after an instructions edit: the rev's first verdict exists, so nothing runs.
  const { w: w2, src: src2 } = await live({ group: 'fyi', keep: 'fyi', actions: [] })
  w2.server.chat = () => chatAnswer(verdict({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }))
  const text = (await w2.run(['instructions', 'get', '--global'])).stdout + '\n# Notes\nanything\n'
  assert.equal((await w2.run(['instructions', 'set', '-'], { stdin: text })).code, 0)
  await w2.clock.advance(5000)
  assert.equal(w2.server.chats.length, 2)
  assert.equal(src2.acts.length, 0)
})

test('turning Trial off acts only on revs first judged after the flip', T, async () => {
  const { w, src, clock } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { trial: true })
  const page = w.ctx.openPage('app')
  page.send({ op: 'savePolicy', patch: { trial: false } })
  await until(() => page.posted.length === 1, 'saved')
  await clock.advance(3000)
  assert.equal(src.acts.length, 0, 'the item judged before the flip')
  src.items.push(item('b', 'r1', clock.now()))
  w.set.emit('mail', 'item', src.items[1])
  await clock.advance(5000)
  assert.deepEqual(src.acts, [{ id: 'b', action: 'markRead' }], 'a new one after the flip')
  assert.equal(w.appStorage.map.get('policy').trial, false)
  assert.equal(typeof w.appStorage.map.get('policy').trialOffAt, 'number')
})

test('a source installed later acts on nothing older than its own first sight', T, async () => {
  const clock = fakeClock()
  const { w } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock })
  const late = fakeSource('chat', [item('c', 'r1', clock.now() - 5 * MIN)])
  late.onChange = (it) => w.set.emit('chat', 'item', it)
  w.set.add(late)
  for (let i = 0; i < 4; i++) await clock.advance(3000)
  assert.equal(w.server.chats.length >= 2, true)
  assert.equal(late.acts.length, 0)
})

test('an overnight item first seen at start acts', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  // The app was closed from b: until now; the item came at night, after b:.
  const { src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock, appStorage, trial: true, items: [item('night', 'r1', clock.now() - 5 * MIN)] })
  assert.deepEqual(src.acts, [{ id: 'night', action: 'markRead' }])
})

test('no floor: a mention or a direct message is marked read or filed when the instructions ask', T, async () => {
  const clock = fakeClock()
  const { w, src } = await live({ group: 'filed', keep: 'fyi', actions: ['markRead'] }, { clock, items: [item('m', 'r1', clock.now() - MIN, { mentionsMe: true, to: 'direct' })] })
  assert.deepEqual(src.acts, [{ id: 'm', action: 'markRead' }])
  assert.equal(w.placement('mail', 'm').group, 'filed')
})

test('the daily limit: past it nothing runs, the row says so, the person is told once', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  appStorage.map.set(`d:${dayOf(clock.now())}:act`, 100)
  const items = [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - 2 * MIN)]
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock, appStorage, trial: true, items })
  await clock.advance(5000)
  assert.equal(src.acts.length, 0)
  assert.deepEqual(w.placement('mail', 'a').notes, ['cap reached'])
  assert.deepEqual(w.placement('mail', 'b').notes, ['cap reached'])
  assert.equal(w.ctx.notices.length, 1)
  assert.equal((await w.sec.status()).chip, 'paused for today')
})

test('two windows: an action runs once; a filing shows in the other window after its refresh', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const its = () => [item('a', 'r1', clock.now() - MIN)]
  const s1 = fakeSource('mail', its())
  const s2 = fakeSource('mail', its())
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ group: 'filed', keep: 'fyi', actions: ['markRead'] }))
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server })
  await Promise.all([w1.collect(), w2.collect()])
  for (let i = 0; i < 25; i++) await clock.advance(5000)
  assert.equal(s1.acts.length + s2.acts.length, 1)
  assert.equal(server.chats.length, 1)
  assert.equal(w1.placement('mail', 'a').group, 'filed')
  assert.equal(w2.placement('mail', 'a').group, 'filed')
})

test('Wrong?: checked input, the person\'s group, the rejected action undone', T, async () => {
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  const svc = w.ctx.provided['inbox-placement']
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.equal((await svc.rowAction({ ...ref, rev: 'old' }, 'wrong', { group: 'today' })).ok, false)
  assert.equal((await svc.rowAction(ref, 'delete', {})).ok, false)
  assert.equal((await svc.rowAction(ref, 'wrong', { group: 'nope' })).ok, false)
  assert.equal((await svc.rowAction(ref, 'wrong', { group: 'today', actions: ['not:archive'] })).ok, false)
  assert.equal((await svc.rowAction(ref, 'wrong', { group: 'today', note: 'x'.repeat(501) })).ok, false)
  assert.deepEqual(w.placement('mail', 'a').wrongChoices.map((c) => c.id), ['file', 'not:markRead'])
  const r = await svc.rowAction(ref, 'wrong', { group: 'today', actions: ['not:markRead'], note: 'from my manager', improve: false })
  assert.deepEqual(r, { ok: true })
  assert.deepEqual(src.acts.map((a) => a.action), ['markRead', 'markUnread'])
  const p = w.placement('mail', 'a')
  assert.equal(p.group, 'today')
  assert.equal(p.why, 'corrected by you')
})

test('memory and the history lines the model gets', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN, { from: { name: 'Dana', address: 'dana@example.com' } })])
  const server = fakeServer()
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await clock.advance(3000)
  const svc = w.ctx.provided['inbox-placement']
  assert.deepEqual(await svc.memory({ entries: [{ source: 'mail', id: 'a', rev: 'r1', kind: 'done', at: 1 }, { bad: true }], full: true }), { ok: true })
  assert.equal((await svc.memory('junk')).ok, false)
  src.items[0] = item('a', 'r2', clock.now(), { from: { name: 'Dana', address: 'dana@example.com' } })
  w.set.emit('mail', 'item', src.items[0])
  await clock.advance(3000)
  const user = server.chats[1].messages[1].content
  assert.match(user, /History \(trusted\):/)
  assert.match(user, /you marked an earlier version done in Inbox/)
  assert.match(user, /earlier version of this item: group today, actions \[\]/)
  assert.match(user, /sender: 1 earlier item: 1 today/)
  assert.doesNotMatch(user.split('<item-')[0], /Dana asks/, 'no stored summary in the history')
})

test('the provider: a sync at start and on snapshot, pending rows with no group, describe', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  server.chat = () => ({ hang: true })
  const w = makeWindow({ clock, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])], server })
  await w.collect()
  assert.ok(w.lastSync(), 'a sync right after the start')
  const snap = await w.ctx.provided['inbox-placement'].snapshot()
  assert.deepEqual(snap.groups.map((g) => g.id), ['now', 'today', 'fyi', 'rest', 'filed'])
  assert.deepEqual(snap.placements, [{ source: 'mail', id: 'a', rev: 'r1', state: 'pending' }])
  assert.match(snap.status.text, /^trial/)
  assert.deepEqual(await w.ctx.provided['inbox-placement'].describe(), { label: 'Secretary', features: [] })
})

test('a read item that offers Mark unread: the model is never offered it, and the row never says "would markUnread"', T, async () => {
  const clock = fakeClock()
  const read = item('a', 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'open', label: 'Open' }, { id: 'markUnread', label: 'Mark unread' }] })
  const { w, server } = await live({ group: 'fyi', keep: 'fyi', actions: [] }, { clock, items: [read], trial: true })
  const schema = server.chats[0].response_format.json_schema.schema
  assert.ok(!JSON.stringify(schema).includes('markUnread'))
  assert.doesNotMatch(server.chats[0].messages[1].content, /markUnread/)
  assert.equal(w.placement('mail', 'a').notes, undefined)
})

test('the item and the policy are read again just before the act: a new rev or Trial on meanwhile stops it', T, async () => {
  for (const change of ['rev', 'trial']) {
    const clock = fakeClock()
    const appStorage = fakeAppStorage()
    goLive(appStorage, clock)
    const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
    const server = fakeServer()
    // Only the first rev's verdict picks Mark read: the new rev's own verdict (which may act on it) picks nothing.
    server.chat = (body, n) => chatAnswer(verdict({ group: 'fyi', keep: 'fyi', actions: n === 0 ? ['markRead'] : [] }))
    let w = null
    // The daily cap's count runs after gate 5 and before the act: the change lands there.
    const inc = appStorage.increment
    appStorage.increment = async (k, by) => {
      if (/^d:\d+:act$/.test(k) && w) {
        if (change === 'rev') {
          src.items[0] = item('a', 'r2', clock.now())
          w.set.emit('mail', 'item', src.items[0])
          for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
        } else appStorage.map.set('policy', { ...appStorage.map.get('policy'), trial: true })
      }
      return inc(k, by)
    }
    w = makeWindow({ clock, appStorage, sources: [src], server })
    await w.collect()
    await clock.advance(3000)
    assert.deepEqual(src.acts, [], change)
  }
})

test('a claim the daily limit refuses is listed on the item, so its key goes with the record', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  appStorage.map.set(`d:${dayOf(clock.now())}:act`, 100)
  const { actionHash } = require('../dist/lib/ledger')
  const { itemKey } = require('../dist/lib/store')
  const { w, src } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { clock, appStorage })
  await clock.advance(5000)
  assert.equal(src.acts.length, 0)
  assert.deepEqual(w.placement('mail', 'a').notes, ['cap reached'])
  const hash = actionHash('mail', 'a', 'r1', 'markRead')
  assert.equal(appStorage.map.get(`ax:${hash}`), 1)
  assert.ok(appStorage.map.get(itemKey('mail', 'a')).ax.some((x) => x.startsWith(`${hash}:`)))
})

test('after a Save of this project\'s text, its own earlier mark read still reads as its own', T, async () => {
  const { w, src, clock } = await live({ group: 'fyi', keep: 'fyi', actions: ['markRead'] })
  assert.equal(src.acts.length, 1)
  assert.deepEqual(w.placement('mail', 'a').notes, ['marked read'])
  const { DEFAULT_TEXT } = require('../dist/lib/instructions')
  assert.equal((await w.run(['instructions', 'set', '-'], { stdin: DEFAULT_TEXT + '\n# Notes\nmore\n' })).code, 0)
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.notEqual(w.sec.engine.basis(), null)
  assert.deepEqual(w.placement('mail', 'a').notes, ['marked read'])
})
