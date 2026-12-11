'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { DEFAULT_TEXT } = require('../dist/lib/instructions')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, turns, cleanup, goLive } = require('./helpers')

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

test('a policy change in another window stops acting at once, not after the minute\'s refresh', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { live: true })
  assert.equal(x.src.acts.length, 1)
  x.appStorage.map.set('policy', { ...x.appStorage.map.get('policy'), trial: true })
  x.src.items.push(item('b', 'r1', x.clock.now()))
  x.w.set.emit('mail', 'item', x.src.items[1])
  await x.clock.advance(3000)
  assert.equal(x.src.acts.length, 1)
  assert.deepEqual(x.w.placement('mail', 'b').notes, ['would mark read'])
  assert.deepEqual(x.w.placement('mail', 'a').notes, ['marked read'], 'done already: says so, no would-note')
})

test('another project places by its own verdict, with a note when the first marked it read', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  goLive(appStorage, clock, ['mail'], '/projects/other')
  const s1 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const s2 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }))
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  await w1.collect()
  await clock.advance(3000)
  assert.equal(s1.acts.length, 1)
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server, projectDir: '/projects/other' })
  await w2.sec.ready
  assert.equal((await w2.run(['instructions', 'set', '-', '--project'], { stdin: '# Notes\nanother project\n' })).code, 0)
  await w2.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 2, 'judged again under its own instructions')
  assert.equal(s2.acts.length, 0)
  assert.deepEqual(w2.placement('mail', 'a').notes, ['marked read by another project'])
})

test('each project acts by its own first verdict, whichever project judged the rev first', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  goLive(appStorage, clock, ['mail'], '/projects/other')
  const s1 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const s2 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  // The other project's own instructions say nothing may be marked read; the global ones mark the digest read.
  server.chat = (body) =>
    chatAnswer(verdict(/nothing may be marked read/.test(body.messages[0].content) ? { group: 'fyi', keep: 'fyi', actions: [] } : { group: 'fyi', keep: 'fyi', actions: ['markRead'] }))
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server, projectDir: '/projects/other' })
  await w2.sec.ready
  assert.equal((await w2.run(['instructions', 'set', '-', '--project'], { stdin: '# Notes\nnothing may be marked read\n' })).code, 0)
  await w2.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 1)
  assert.equal(s2.acts.length, 0)
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  await w1.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 2)
  assert.deepEqual(s1.acts, [{ id: 'a', action: 'markRead' }], 'its own first verdict of the rev acts')
  assert.deepEqual(w1.placement('mail', 'a').notes, ['marked read'], 'its own act, not "by another project"')
})

test('wrongChoices keep their label after a mark read; gone rows are cleared; memory is capped', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: ['markRead'] }, { live: true })
  assert.deepEqual(x.w.placement('mail', 'a').wrongChoices, [{ id: 'file', label: 'Should be filed' }, { id: 'not:markRead', label: 'Should not mark read' }])
  const entries = Array.from({ length: 1000 }, (_, i) => ({ source: 'mail', id: `m${i}`, rev: 'r', kind: 'done', at: i }))
  for (let k = 0; k < 6; k++) assert.deepEqual(await x.svc.memory({ entries: entries.map((e) => ({ ...e, id: `${e.id}-${k}` })) }), { ok: true })
  assert.equal(x.w.sec.provider.memoryOf('mail', 'm0-0'), null, 'the oldest went')
  assert.ok(x.w.sec.provider.memoryOf('mail', 'm999-5'))
  x.w.set.emit('mail', 'gone', { ids: ['a'] })
  await turns(50)
  assert.deepEqual(x.w.placement$('cleared').at(-1), { keys: [{ source: 'mail', id: 'a' }] })
})

test('the Wrong? choice for a playbook pick reads "Should not start <playbook>"', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ group: 'now', keep: 'now', actions: ['autopilot:night-incident'] }))
  const instructions = '# Groups\n- Now: x\n- Rest: y\n\n# Autopilot\n- night-incident: an alert at night\n'
  const w = makeWindow({ clock, sources: [src], server, instructions })
  await w.collect()
  await clock.advance(3000)
  const p = w.placement('mail', 'a')
  assert.deepEqual(p.notes, ['would start night-incident'])
  assert.deepEqual(p.wrongChoices, [{ id: 'not:autopilot:night-incident', label: 'Should not start night-incident' }])
})

test('a project that placed another project\'s cached verdict does not act on its re-judge after an instructions edit', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  goLive(appStorage, clock, ['mail'], '/projects/other')
  const s1 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const s2 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  // Before the edit nothing is marked read; after it, the digest is.
  server.chat = (body) => chatAnswer(verdict(/mark the digest read/.test(body.messages[0].content) ? { group: 'fyi', keep: 'fyi', actions: ['markRead'] } : { group: 'fyi', keep: 'fyi', actions: [] }))
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  await w1.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server, projectDir: '/projects/other' })
  await w2.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 1, 'the other project took the verdict from the cache')
  // Only the other project still has the item, so its window re-judges.
  w1.set.emit('mail', 'gone', { ids: ['a'] })
  assert.equal((await w2.run(['instructions', 'set', '-', '--global'], { stdin: DEFAULT_TEXT + '\n# Notes\nmark the digest read\n' })).code, 0)
  for (let i = 0; i < 10; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 2, 'the re-judge ran')
  assert.deepEqual([...s1.acts, ...s2.acts], [], 'a re-judge only re-places')
})

test('a person\'s verdict from a project whose Groups differ does not stand here: this project judges the rev', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const s1 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const s2 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = (body) => chatAnswer(verdict(/- mine:/.test(body.messages[0].content) ? { group: 'mine', keep: 'mine', actions: [] } : { group: 'fyi', keep: 'fyi', actions: [] }))
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  await w1.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.deepEqual(await w1.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'today' }), { ok: true })
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server, projectDir: '/projects/other' })
  await w2.sec.ready
  assert.equal((await w2.run(['instructions', 'set', '-', '--project'], { stdin: '# Groups\n- mine: what is mine\n' })).code, 0)
  await w2.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(w2.placement('mail', 'a').group, 'mine')
  assert.equal(w1.placement('mail', 'a').group, 'today', 'the person\'s verdict still stands where it was given')
})

test('a cache take whose sight cannot be written: the re-judge there still does not act (fail closed)', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  goLive(appStorage, clock, ['mail'], '/projects/other')
  const s1 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const s2 = fakeSource('mail', [item('a', 'r1', clock.now() - MIN)])
  const server = fakeServer()
  server.chat = (body) => chatAnswer(verdict(/mark the digest read/.test(body.messages[0].content) ? { group: 'fyi', keep: 'fyi', actions: ['markRead'] } : { group: 'fyi', keep: 'fyi', actions: [] }))
  const w1 = makeWindow({ clock, appStorage, sources: [s1], server })
  await w1.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  appStorage.fail = (op, k) => op === 'increment' && k.startsWith('fb:')
  const w2 = makeWindow({ clock, appStorage, sources: [s2], server, projectDir: '/projects/other' })
  await w2.collect()
  for (let i = 0; i < 3; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 1, 'taken from the cache, its sight not written')
  appStorage.fail = null
  w1.set.emit('mail', 'gone', { ids: ['a'] })
  assert.equal((await w2.run(['instructions', 'set', '-', '--global'], { stdin: DEFAULT_TEXT + '\n# Notes\nmark the digest read\n' })).code, 0)
  for (let i = 0; i < 10; i++) await clock.advance(3000)
  assert.equal(server.chats.length, 2, 'the re-judge ran')
  assert.deepEqual([...s1.acts, ...s2.acts], [], 'not news')
})
