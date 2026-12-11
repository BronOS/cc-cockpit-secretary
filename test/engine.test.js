'use strict'
// The engine through the whole plugin (feeds, store, model over a fake OpenAI-compatible server), on a fake clock.

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, fakeClaude, item, chatAnswer, verdict, turns, until, cleanup, goLive } = require('./helpers')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000

test('a new item is pending at once, then placed with the summary as its line', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, sources: [src] })
  await w.collect()
  await until(() => w.last('mail', 'a') && w.last('mail', 'a').line, 'a verdict')
  const all = w.annotations().filter((a) => a.id === 'a')
  assert.deepEqual(all[0].labels, ['sec:pending'])
  assert.deepEqual(w.last('mail', 'a').labels, ['sec:today'])
  assert.equal(w.last('mail', 'a').line, 'Dana asks you to confirm the deploy.')
  assert.equal(w.server.chats.length, 1)
  // The item's full text went to the model, fenced; the content was read once.
  assert.deepEqual(src.contentCalls, ['a'])
  assert.match(w.server.chats[0].messages[1].content, /Full text of a/)
})

test('trial: a filed verdict shows its keep group, would-file and every picked action, and logs them', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN, { actions: [{ id: 'markRead', label: 'Mark read' }, { id: 'flag', label: 'Flag' }] })])
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ group: 'filed', keep: 'fyi', actions: ['markRead'] }))
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await until(() => w.labels('mail', 'a').includes('sec:fyi'), 'a verdict')
  assert.deepEqual(w.labels('mail', 'a'), ['sec:fyi', 'sec:would-file', 'sec:would-markRead'])
  // The offer reached the schema (markRead only: a source's other actions, Flag here, are never offered); nothing
  // was acted on.
  const schema = server.chats[0].response_format.json_schema.schema
  assert.deepEqual(schema.properties.actions.items.enum, ['markRead'])
  await clock.advance(3000)
  const log = await w.sec.store.readLog()
  assert.equal(log.length, 1)
  assert.deepEqual(log[0].would, ['file', 'markRead'])
})

test('no snapshot() call: no content read and no model call', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, sources: [src] })
  await w.sec.ready
  await turns(200)
  await clock.advance(10 * MIN)
  assert.equal(src.contentCalls.length, 0)
  assert.equal(w.server.chats.length, 0)
  // Pending rows may be shown; nothing was judged.
  assert.ok(w.annotations().every((a) => a.labels[0] === 'sec:pending'))
})

test('an armed project starts without a snapshot() call', T, async () => {
  const clock = fakeClock()
  const storage = fakeAppStorage()
  storage.map.set('armed', 2)
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, sources: [src], storage })
  await w.sec.ready
  await until(() => w.server.chats.length === 1, 'a chat')
  assert.equal(storage.map.get('armed'), 1)
})

test('first run "new": items older than the first snapshot are not judged until they change', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('old', 'r1', clock.now() - 60 * MIN), item('old2', 'r1', clock.now() - 30 * MIN, { read: false })])
  const w = makeWindow({ clock, sources: [src], model: { firstRun: 'new' } })
  await w.collect()
  await clock.advance(5000)
  assert.equal(w.server.chats.length, 0)
  assert.equal(w.last('mail', 'old'), undefined, 'an item not judged gets no annotation')
  // A new item after the baseline is judged; an old one that changes is judged.
  src.items.push(item('new', 'r1', clock.now() + 1000))
  src.items[0] = item('old', 'r2', clock.now() - 60 * MIN)
  w.set.emit('mail', 'sync', { items: src.items, state: 'ok' })
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.equal(w.server.chats.length, 2)
  assert.deepEqual(w.labels('mail', 'new'), ['sec:today'])
  assert.deepEqual(w.labels('mail', 'old'), ['sec:today'])
  assert.equal(w.last('mail', 'old2'), undefined)
  // The baseline is stored per project and source.
  assert.ok([...w.appStorage.map.keys()].some((k) => k.startsWith('b:')))
})

test('first run "unread3d": unread items of the last 3 days before the baseline are judged too', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('u', 'r1', clock.now() - 2 * 86400000, { read: false }), item('r', 'r1', clock.now() - 2 * 86400000, { read: true }), item('o', 'r1', clock.now() - 4 * 86400000, { read: false })])
  const w = makeWindow({ clock, sources: [src], model: { firstRun: 'unread3d' } })
  await w.collect()
  await until(() => w.server.chats.length === 1, 'one chat')
  await clock.advance(5000)
  assert.equal(w.server.chats.length, 1)
  assert.deepEqual(w.labels('mail', 'u'), ['sec:today'])
})

test('a new rev mid-request: the old answer is neither cached nor emitted; the new rev is judged', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  let release
  server.chat = (body, n) => (n === 0 ? new Promise((r) => (release = () => r(chatAnswer(verdict({ summary: 'old rev' }))))) : chatAnswer(verdict({ summary: 'new rev' })))
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await until(() => release, 'the first request')
  src.items[0] = item('a', 'r2', clock.now())
  w.set.emit('mail', 'item', src.items[0])
  await turns(50)
  release()
  await clock.advance(3000)
  await until(() => w.last('mail', 'a') && w.last('mail', 'a').line === 'new rev', 'the new rev judged')
  assert.ok(!w.annotations().some((a) => a.line === 'old rev'), 'the old answer was never emitted')
  const rec = await w.sec.store.getItem('mail', 'a')
  assert.ok(rec.verdicts.every((v) => v.rev === 'r2'), 'only the new rev is cached')
  assert.equal(w.last('mail', 'a').rev, 'r2')
})

test('a new rev after a verdict: the old one stands in (stale) at most 60 s, then pending', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = (body, n) => (n === 0 ? chatAnswer(verdict({ group: 'filed', keep: 'fyi' })) : { hang: true })
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await until(() => w.labels('mail', 'a')[0] === 'sec:fyi', 'a verdict')
  src.items[0] = item('a', 'r2', clock.now())
  w.set.emit('mail', 'item', src.items[0])
  await until(() => w.labels('mail', 'a').includes('sec:stale'), 'stale')
  const stale = w.last('mail', 'a')
  assert.equal(stale.rev, 'r2')
  assert.equal(stale.labels[0], 'sec:fyi', 'never the special group')
  assert.ok(stale.line)
  await clock.advance(61000)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:pending'])
})

test('model down: items stay pending, then are judged once it answers', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  let up = false
  server.health = () => (up ? { status: 200, json: { data: [] } } : { network: true })
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await clock.advance(10000)
  assert.equal(server.chats.length, 0)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:pending'])
  assert.equal(src.contentCalls.length, 0, 'no content read while the model is down')
  up = true
  await clock.advance(5 * MIN)
  await until(() => w.labels('mail', 'a')[0] === 'sec:today', 'judged')
  const s = await w.sec.status()
  assert.equal(s.engine.model.state, 'ready')
})

test('an answer that never validates: retried at 1, 5 and 30 minutes, then failed with a note, in app storage', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = () => chatAnswer('not json at all')
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await until(() => server.chats.length === 1, 'first try')
  await clock.advance(MIN + 3000)
  assert.equal(server.chats.length, 2)
  await clock.advance(5 * MIN + 3000)
  assert.equal(server.chats.length, 3)
  await clock.advance(30 * MIN + 3000)
  assert.equal(server.chats.length, 4)
  await clock.advance(60 * MIN)
  assert.equal(server.chats.length, 4, 'no fifth try')
  const last = w.last('mail', 'a')
  assert.deepEqual(last.labels, ['sec:pending'])
  assert.equal(last.line, 'model answer unusable')
  const rec = await w.sec.store.getItem('mail', 'a')
  assert.equal(rec.failed[0].rev, 'r1')
  assert.equal(rec.verdicts.length, 0, 'nothing cached as a verdict')
  // Another window skips it from the mark.
  const w2 = makeWindow({ clock, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - 100 * MIN)])], appStorage: w.appStorage, server })
  await w2.collect()
  await clock.advance(5000)
  assert.equal(server.chats.length, 4)
  assert.equal(w2.last('mail', 'a').line, 'model answer unusable')
})

test('two windows: one request per item, the second takes the cached verdict', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const items = [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - 2 * MIN), item('c', 'r1', clock.now() - 3 * MIN)]
  const w1 = makeWindow({ clock, sources: [fakeSource('mail', items)], appStorage, server })
  const w2 = makeWindow({ clock, sources: [fakeSource('mail', items)], appStorage, server })
  await Promise.all([w1.collect(), w2.collect()])
  for (let i = 0; i < 20; i++) await clock.advance(5000)
  for (const id of ['a', 'b', 'c']) {
    assert.deepEqual(w1.labels('mail', id), ['sec:today'])
    assert.deepEqual(w2.labels('mail', id), ['sec:today'])
  }
  assert.equal(server.chats.length, 3)
})

test('queue order: unread first, then newest', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('readNew', 'r1', clock.now() - MIN, { read: true }), item('unreadOld', 'r1', clock.now() - 9 * MIN, { read: false }), item('unreadNew', 'r1', clock.now() - 2 * MIN, { read: false })])
  const w = makeWindow({ clock, sources: [src] })
  await w.collect()
  for (let i = 0; i < 5; i++) await clock.advance(3000)
  assert.deepEqual(src.contentCalls, ['unreadNew', 'unreadOld', 'readNew'])
})

test('content is paced to one call per source every 2 s', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - 2 * MIN)])
  const w = makeWindow({ clock, sources: [src] })
  await w.collect()
  await turns(200)
  assert.equal(src.contentCalls.length, 1)
  await clock.advance(2000)
  assert.equal(src.contentCalls.length, 2)
})

test('a gone item is cleared; a source that leaves clears its rows', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - 2 * MIN)])
  const w = makeWindow({ clock, sources: [src] })
  await w.collect()
  await clock.advance(3000)
  w.set.emit('mail', 'gone', { ids: ['a'] })
  await turns(50)
  assert.deepEqual(w.events('cleared').flatMap((c) => c.keys), [{ source: 'mail', id: 'a' }])
  w.set.remove('mail')
  await turns(100)
  assert.deepEqual(w.events('cleared').flatMap((c) => c.keys).map((k) => k.id), ['a', 'b'])
})

test('a change of the instructions re-judges with the rows kept meanwhile', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, sources: [src] })
  await w.collect()
  await until(() => w.labels('mail', 'a')[0] === 'sec:today', 'judged')
  const before = w.annotations().length
  const text = (await w.run(['instructions', 'get', '--global'])).stdout.replace('# Groups', '# Groups\n- urgent: anything on fire')
  const r = await w.run(['instructions', 'set', '-', '--global'], { stdin: text })
  assert.equal(r.code, 0, r.stderr)
  await clock.advance(3000)
  assert.equal(w.server.chats.length, 2)
  // No pending row between: the old verdict stayed until the new one came.
  assert.ok(w.annotations().slice(before).every((a) => a.labels[0] !== 'sec:pending'))
})

test('a timeout holds the window\'s requests', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - 2 * MIN)])
  const server = fakeServer()
  server.chat = (b, n) => (n === 0 ? { hang: true } : chatAnswer(verdict()))
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await clock.advance(61000)
  const s = await w.sec.status()
  assert.equal(s.engine.counters.timeouts, 1)
  assert.equal(server.chats.length, 1, 'nothing asked during the hold')
  await clock.advance(2 * MIN)
  await until(() => w.labels('mail', 'a')[0] === 'sec:today' && w.labels('mail', 'b')[0] === 'sec:today', 'both judged')
})

test('a signed-out or capped Claude: runs back off instead of spawning every 2 s', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const claude = fakeClaude()
  claude.run = () => ({ code: 0, stdout: JSON.stringify({ ...claude.fixture, is_error: true, subtype: 'success', result: 'Not logged in' }) })
  const w = makeWindow({ clock, sources: [src], claude, model: { provider: 'claude' } })
  await w.collect()
  for (let i = 0; i < 60; i++) await clock.advance(10000)
  assert.ok(claude.runs.length <= 12, `${claude.runs.length} runs in 10 minutes`)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:pending'])
})

test('a refused key: items stay pending, never marked failed, and are judged once the key works', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  let ok = false
  server.chat = () => (ok ? chatAnswer(verdict()) : { status: 401, json: { error: 'bad key' } })
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  for (let i = 0; i < 6; i++) await clock.advance(10 * MIN)
  assert.ok(server.chats.length <= 65, `at most one try a minute (${server.chats.length})`)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:pending'])
  assert.equal(w.last('mail', 'a').line, undefined)
  const rec = await w.sec.store.getItem('mail', 'a')
  assert.ok(!rec || !rec.failed.length)
  assert.equal((await w.sec.status()).engine.model.state, 'misconfigured')
  ok = true
  await clock.advance(2 * MIN)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:today'])
})

test('a First run reads change takes effect without a restart', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('old', 'r1', clock.now() - 60 * MIN)])
  const w = makeWindow({ clock, sources: [src], model: { firstRun: 'new' } })
  await w.collect()
  await clock.advance(5000)
  assert.equal(w.server.chats.length, 0)
  const page = w.ctx.openPage('app')
  page.send({ op: 'saveModel', config: { firstRun: 'all' } })
  await until(() => page.posted.length === 1, 'saved')
  await clock.advance(5000)
  assert.equal(w.server.chats.length, 1)
  assert.deepEqual(w.labels('mail', 'old'), ['sec:today'])
})

test('the stale deadline holds from the first stale rev, however often the rev moves', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = (b, n) => (n === 0 ? chatAnswer(verdict()) : { hang: true })
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await until(() => w.labels('mail', 'a')[0] === 'sec:today', 'judged')
  for (const rev of ['r2', 'r3', 'r4']) {
    src.items[0] = item('a', rev, clock.now())
    w.set.emit('mail', 'item', src.items[0])
    await turns(30)
    assert.ok(w.labels('mail', 'a').includes('sec:stale'), rev)
    await clock.advance(25000)
  }
  // 75 s after the first stale rev: pending, though the last rev is only 25 s old.
  assert.deepEqual(w.labels('mail', 'a'), ['sec:pending'])
})

test('a cached verdict judged under the old offer: its Mark unread pick is neither shown nor logged', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const readItem = () => item('a', 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'markUnread', label: 'Mark unread' }] })
  const a = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [readItem()])] })
  await a.collect()
  await clock.advance(3000)
  // Put an old-style verdict in the cache, as an earlier version stored it.
  const rec = await a.sec.store.getItem('mail', 'a')
  rec.verdicts[0].actions = ['markUnread']
  await a.sec.store.putVerdict('mail', 'a', rec.verdicts[0])
  const b = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [readItem()])] })
  await b.collect()
  await clock.advance(3000)
  assert.equal(server.chats.length, 1, 'b took it from the cache')
  assert.ok(!b.labels('mail', 'a').some((l) => /markUnread/.test(l)))
  assert.ok((await b.sec.store.readLog()).every((e) => !(e.would || []).includes('markUnread')))
})

test('a fresh answer that picks an action not offered: dropped, no label, nothing logged as would', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ group: 'fyi', keep: 'fyi', actions: ['markUnread', 'flag'] }))
  const w = makeWindow({ clock, server, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'markUnread', label: 'Mark unread' }, { id: 'flag', label: 'Flag' }] })])] })
  await w.collect()
  await until(() => w.labels('mail', 'a').includes('sec:fyi'), 'a verdict')
  assert.deepEqual(w.labels('mail', 'a'), ['sec:fyi'])
  await clock.advance(3000)
  assert.deepEqual((await w.sec.store.readLog())[0].would, [])
})

test('a restart that takes its verdicts from the cache does not log them again', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const storage = fakeAppStorage()
  const a = makeWindow({ clock, appStorage, server, storage, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
  await a.collect()
  await clock.advance(3000)
  assert.equal((await a.sec.store.readLog()).length, 1)
  const b = makeWindow({ clock, appStorage, server, storage, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
  await b.collect()
  await clock.advance(3000)
  assert.equal(server.chats.length, 1)
  assert.equal((await b.sec.store.readLog()).length, 1)
})

test('a start prunes nothing still in its feeds: a 31-day-old record of a shown item keeps its ledger keys', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const { itemKey } = require('../dist/lib/store')
  appStorage.map.set(itemKey('mail', 'a'), { source: 'mail', id: 'a', verdicts: [], firstAt: { r1: 1 }, read: false, jira: [], ax: ['abc123:b1'], seen: clock.now() - 31 * 86400000 })
  appStorage.map.set('ax:abc123', 1)
  const w = makeWindow({ clock, appStorage, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
  await w.sec.ready
  await w.sec.store.prune()
  await w.collect()
  await clock.advance(3000)
  await w.sec.store.prune()
  assert.ok(appStorage.map.has(itemKey('mail', 'a')))
  assert.ok(appStorage.map.has('ax:abc123'))
})

test('first run "new" after a restart: an item judged because it changed keeps its placement, from the cache', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const src = fakeSource('mail', [item('old', 'r1', clock.now() - 60 * MIN)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], model: { firstRun: 'new' } })
  await w.collect()
  await clock.advance(5000)
  src.items[0] = item('old', 'r2', clock.now() - 60 * MIN)
  w.set.emit('mail', 'sync', { items: src.items, state: 'ok' })
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.equal(server.chats.length, 1)
  assert.deepEqual(w.labels('mail', 'old'), ['sec:today'])
  // The restart: a new window of the same project; r2 is all it sees, and its time is before the baseline.
  const src2 = fakeSource('mail', [item('old', 'r2', clock.now() - 60 * MIN)])
  const w2 = makeWindow({ clock, appStorage, server, sources: [src2], model: { firstRun: 'new' } })
  await w2.collect()
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.deepEqual(w2.labels('mail', 'old'), ['sec:today'])
  assert.equal(server.chats.length, 1, 'from the cache')
})

test('a failed read of the first-sight time is tried again, not kept for the window\'s life', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  appStorage.fail = (op, k) => k.startsWith('b:')
  // b is newer than the time the store will take once it can be read; nothing changes in the source meanwhile.
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() + 120000)])
  const w = makeWindow({ clock, appStorage, sources: [src], model: { firstRun: 'new' } })
  await w.collect()
  await clock.advance(5000)
  assert.equal(w.server.chats.length, 0)
  appStorage.fail = null
  for (let i = 0; i < 20; i++) await clock.advance(2000)
  assert.equal(w.server.chats.length, 1, 'the new item is judged once the time is read')
  assert.deepEqual(w.labels('mail', 'b'), ['sec:today'])
  assert.equal(w.last('mail', 'a'), undefined)
})

test('unreadable instructions: nothing is asked; a Save that fixes them judges what waited', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, appStorage, sources: [src] })
  await w.sec.ready
  // Stored by an older version, say: a global text with no groups.
  appStorage.map.set('ins', { text: '# Notes\nonly notes\n', at: clock.now() })
  await w.sec.refresh()
  await w.collect()
  for (let i = 0; i < 10; i++) await clock.advance(2000)
  assert.equal(w.server.chats.length, 0)
  assert.equal(w.sec.engine.status().due, 0, 'waiting, not due')
  const { DEFAULT_TEXT } = require('../dist/lib/instructions')
  assert.equal((await w.run(['instructions', 'set', '-'], { stdin: DEFAULT_TEXT })).code, 0)
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.equal(w.server.chats.length, 1)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:today'])
})

test('a throw while judging ends the pass but not the work: the queue is picked up again shortly', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, appStorage, sources: [src] })
  await w.sec.ready
  let fails = 1
  const claim = w.sec.store.claim
  w.sec.store.claim = async (...a) => {
    if (fails-- > 0) throw new Error('storage down')
    return claim(...a)
  }
  await w.collect()
  await clock.advance(3000)
  assert.equal(w.server.chats.length, 0)
  for (let i = 0; i < 4; i++) await clock.advance(2000)
  assert.equal(w.server.chats.length, 1)
  assert.deepEqual(w.labels('mail', 'a'), ['sec:today'])
})

test('reconcile passes of one source never overtake each other: a slow first-sight look does not bring back an old rev', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  // The start pass's first-sight lookups (reads of the items' records) wait until released.
  let release
  const gate = new Promise((r) => (release = r))
  let held = 0
  const get = appStorage.get.bind(appStorage)
  appStorage.get = async (k) => {
    if (k.startsWith('i:') && held < 2) {
      held++
      await gate
    }
    return get(k)
  }
  const src = fakeSource('mail', [item('x', 'r1', clock.now() - 60 * MIN), item('y', 'r1', clock.now() - 60 * MIN)])
  const w = makeWindow({ clock, appStorage, sources: [src], model: { firstRun: 'new' } })
  const collecting = w.collect()
  await until(() => held === 2, 'the start pass waits on its lookups')
  // Meanwhile y changes and a new mail arrives: a later pass reads them.
  src.items[1] = item('y', 'r2', clock.now() - 60 * MIN)
  src.items.push(item('n', 'r1', clock.now() + 1000))
  w.set.emit('mail', 'sync', { items: src.items, state: 'ok' })
  await turns(20)
  release()
  await collecting
  for (let i = 0; i < 6; i++) await clock.advance(2000)
  assert.equal(w.sec.engine.explain('mail', 'y').rev, 'r2')
  assert.ok(w.sec.engine.explain('mail', 'n'), 'the new mail is still there')
  assert.deepEqual(w.labels('mail', 'n'), ['sec:today'])
  assert.deepEqual(w.labels('mail', 'y'), ['sec:today'], 'y changed after the first sight: judged at r2')
})

// ---- an item read after it was judged unread: judged again, only placed ----

/** A model that answers per item: `answers[id][n]` for the item's n-th request (its last one after that). */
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

test('read after a verdict made unread: judged again once under the instructions, the new verdict placed', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  assert.equal(chats('a'), 1)
  assert.equal(w.placement('mail', 'a').group, 'now')
  readIn(w, src, 'a')
  await settleAll(clock)
  assert.equal(chats('a'), 2, 'one request for the read')
  assert.match(server.chats[1].messages[1].content, /read: yes/)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  await settleAll(clock)
  assert.equal(chats('a'), 2)
})

test('a re-judge after a read never acts, even with Trial off (a first verdict with the same answer files)', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  const filed = { group: 'filed', keep: 'rest', actions: ['markRead'] }
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, filed], c: [filed] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('c', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, appStorage, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  // The control: the same answer as the rev's first verdict acts (filed, marked read).
  assert.equal(w.placement('mail', 'c').group, 'filed')
  assert.deepEqual(src.acts, [{ id: 'c', action: 'markRead' }])
  assert.equal(w.placement('mail', 'a').group, 'now')
  readIn(w, src, 'a')
  await settleAll(clock)
  assert.equal(chats('a'), 2)
  assert.deepEqual(src.acts, [{ id: 'c', action: 'markRead' }], 'nothing run for a')
  const p = w.placement('mail', 'a')
  assert.equal(p.group, 'rest', 'not filed: placed in its keep group only')
  assert.ok(!(p.notes || []).includes('filed to Filed'))
  // The log keeps one line per rev and basis (the first verdict's); nothing done for a in it either.
  const log = (await w.sec.store.readLog()).filter((e) => e.id === 'a')
  assert.ok(log.length >= 1 && log.every((e) => e.did.length === 0))
})

test('read by the verdict itself (its Mark read, would-do in Trial mode) or filed: not judged again', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, {
    m: [{ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { group: 'rest', keep: 'rest' }],
    f: [{ group: 'filed', keep: 'rest' }, { group: 'rest', keep: 'rest' }],
    b: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }],
  })
  const src = fakeSource('mail', [item('m', 'r1', clock.now() - MIN), item('f', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  for (const id of ['m', 'f', 'b']) readIn(w, src, id)
  await settleAll(clock)
  assert.equal(chats('b'), 2, 'the control is judged again')
  assert.equal(chats('m'), 1, 'its own Mark read')
  assert.equal(chats('f'), 1, 'filed stays in Filed')
  assert.equal(w.placement('mail', 'm').group, 'fyi')
  assert.ok(w.labels('mail', 'f').includes('sec:would-file'))
})

test('a rev the person corrected is not judged again when read', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'today' }, { group: 'rest', keep: 'rest' }], b: [{ group: 'today' }, { group: 'rest', keep: 'rest' }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'now' })
  readIn(w, src, 'a')
  readIn(w, src, 'b')
  await settleAll(clock)
  assert.equal(chats('b'), 2, 'the control is judged again')
  assert.equal(chats('a'), 1)
  assert.equal(w.placement('mail', 'a').group, 'now')
})

test('read, unread, read again at the same rev: judged again once', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  for (const read of [true, false, true, false, true]) {
    readIn(w, src, 'a', read)
    await settleAll(clock)
  }
  assert.equal(chats('a'), 2)
  assert.equal(w.placement('mail', 'a').group, 'rest')
})

test('unread again before its re-judge started: judged unread then, so the next read is judged once more, and no further', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  // The re-judge's claim waits until released, so the item is unread again when the judge reads it.
  let hold = null
  let waiting = 0
  const inc = appStorage.increment.bind(appStorage)
  appStorage.increment = async (k, by) => {
    if (hold && k.startsWith('cl:')) {
      waiting++
      await hold
    }
    return inc(k, by)
  }
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, appStorage, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  let release
  hold = new Promise((r) => (release = r))
  readIn(w, src, 'a')
  await until(() => waiting === 1, 'the re-judge waits on its claim')
  readIn(w, src, 'a', false)
  await turns(20)
  hold = null
  release()
  await settleAll(clock)
  assert.equal(chats('a'), 2)
  assert.match(server.chats[1].messages[1].content, /read: no/)
  readIn(w, src, 'a')
  await settleAll(clock)
  assert.equal(chats('a'), 3, 'the re-judge that ran unread did not count')
  assert.match(server.chats[2].messages[1].content, /read: yes/)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  for (const read of [false, true, false, true]) {
    readIn(w, src, 'a', read)
    await settleAll(clock)
  }
  assert.equal(chats('a'), 3, 'once it ran read, once per rev')
})

test('read while its first judge was on the way: judged again once that verdict lands', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  let release
  const gate = new Promise((r) => (release = r))
  server.chat = (body, n) => (n === 0 ? gate.then(() => chatAnswer(verdict({ group: 'now', keep: 'now' }))) : chatAnswer(verdict({ group: 'rest', keep: 'rest' })))
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await until(() => server.chats.length === 1, 'the first request')
  readIn(w, src, 'a')
  await turns(30)
  release()
  await settleAll(clock)
  assert.match(server.chats[0].messages[1].content, /read: no/)
  assert.equal(server.chats.length, 2)
  assert.match(server.chats[1].messages[1].content, /read: yes/)
  assert.equal(w.placement('mail', 'a').group, 'rest')
})

test('read while no window watched: the next start judges it again from the verdict stored unread, once', T, async () => {
  const { itemKey } = require('../dist/lib/store')
  for (const legacy of [false, true]) {
    const clock = fakeClock()
    const appStorage = fakeAppStorage()
    const server = fakeServer()
    const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }] })
    const a = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
    await a.collect()
    await settleAll(clock)
    a.dispose()
    if (legacy) {
      // As 0.1.1 stored it: no read state on the verdict, only the record's.
      const rec = appStorage.map.get(itemKey('mail', 'a'))
      assert.equal(rec.read, false)
      for (const v of rec.verdicts) delete v.read
    }
    const readItem = () => item('a', 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'markUnread', label: 'Mark unread' }] })
    const b = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [readItem()])] })
    await b.collect()
    await settleAll(clock)
    assert.equal(chats('a'), 2, `judged again (legacy ${legacy})`)
    assert.equal(b.placement('mail', 'a').group, 'rest')
    b.dispose()
    const c = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [readItem()])] })
    await c.collect()
    await settleAll(clock)
    assert.equal(chats('a'), 2, 'the stored verdict now says read')
    assert.equal(c.placement('mail', 'a').group, 'rest')
  }
})

test('read re-judges wait behind unread items: a start after reads elsewhere asks for new unread mail first', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const chats = perItem(server, { old: [{ group: 'now', keep: 'now' }, { group: 'rest', keep: 'rest' }], n: [{ group: 'today' }] })
  const a = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [item('old', 'r1', clock.now() - MIN)])] })
  await a.collect()
  await settleAll(clock)
  a.dispose()
  const src = fakeSource('mail', [item('old', 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'markUnread', label: 'Mark unread' }] }), item('n', 'r1', clock.now() - 2 * MIN)])
  const b = makeWindow({ clock, appStorage, server, sources: [src] })
  await b.collect()
  await settleAll(clock)
  assert.equal(chats('old'), 2)
  assert.deepEqual(src.contentCalls, ['n', 'old'])
})

test('a read re-judge never acts even when the first verdict was never stored', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'filed', keep: 'rest', actions: ['markRead'] }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  // The item's record cannot be read while it is first judged: that verdict is shown, not stored.
  appStorage.fail = (op, k) => op === 'get' && k.startsWith('i:')
  const w = makeWindow({ clock, appStorage, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  appStorage.fail = null
  readIn(w, src, 'a')
  await settleAll(clock)
  assert.equal(chats('a'), 2)
  assert.equal(src.acts.length, 0)
  assert.equal(w.placement('mail', 'a').group, 'rest', 'placed in its keep group, not filed')
})

test('a re-judge whose item goes and comes back at the same rev while it runs still never acts', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }, { group: 'filed', keep: 'rest', actions: ['markRead'] }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  // The first verdict is never stored (the record cannot be read), so only the re-judge mark keeps its write from news.
  appStorage.fail = (op, k) => op === 'get' && k.startsWith('i:')
  const w = makeWindow({ clock, appStorage, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  appStorage.fail = null
  let release
  const hold = new Promise((r) => (release = r))
  const content = src.content
  let held = 0
  src.content = (id) => {
    held++
    return hold.then(() => content(id))
  }
  readIn(w, src, 'a')
  await until(() => held === 1, 'the re-judge reads the content')
  const it = { ...src.items[0] }
  w.set.emit('mail', 'sync', { items: [], state: 'ok' })
  await turns(20)
  w.set.emit('mail', 'sync', { items: [it], state: 'ok' })
  await turns(20)
  release()
  await settleAll(clock)
  assert.equal(chats('a'), 2)
  assert.equal(src.acts.length, 0)
  assert.equal(w.placement('mail', 'a').group, 'rest', 'placed in its keep group, not filed')
})

test('Wrong? whose save failed while a read re-judge waited: the re-judge ends, nothing asks again', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  let hold = null
  let waiting = 0
  const inc = appStorage.increment.bind(appStorage)
  appStorage.increment = async (k, by) => {
    if (hold && k.startsWith('cl:')) {
      waiting++
      await hold
    }
    return inc(k, by)
  }
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'today' }, { group: 'rest', keep: 'rest' }] })
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, appStorage, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  let release
  hold = new Promise((r) => (release = r))
  readIn(w, src, 'a')
  await until(() => waiting === 1, 'the re-judge waits on its claim')
  // The store cannot read the item's record: the person's verdict is shown, not saved.
  appStorage.fail = (op, k) => op === 'get' && k.startsWith('i:')
  await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'now' })
  hold = null
  release()
  await settleAll(clock)
  w.set.emit('mail', 'item', { ...src.items[0] })
  for (let i = 0; i < 4; i++) await settleAll(clock)
  assert.ok(chats('a') <= 2, `asked ${chats('a')} times`)
  assert.equal(w.placement('mail', 'a').group, 'now')
})

test("Wrong? pressed while a cache take writes its sight: the person's verdict stays", T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const a = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
  await a.collect()
  await settleAll(clock)
  a.dispose()
  let release
  const hold = new Promise((r) => (release = r))
  let waiting = 0
  const inc = appStorage.increment.bind(appStorage)
  appStorage.increment = async (k, by) => {
    if (k.startsWith('fb:')) {
      waiting++
      await hold
    }
    return inc(k, by)
  }
  const b = makeWindow({ clock, appStorage, server, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])] })
  const collecting = b.collect()
  await until(() => waiting === 1, 'the cache take writes its sight')
  const person = { rev: 'r1', basis: 'person', at: clock.now(), group: 'fyi', keep: 'fyi', score: 0, summary: '', why: 'corrected by you', due: '', actions: [], by: 'person' }
  assert.equal(b.sec.engine.showPerson('mail', 'a', person), true)
  release()
  await collecting
  await settleAll(clock)
  assert.equal(server.chats.length, 1)
  assert.equal(b.placement('mail', 'a').group, 'fyi')
})
