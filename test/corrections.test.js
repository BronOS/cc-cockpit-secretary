'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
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

test('Wrong? "filed" files it now, with no would-note, even in Trial; Undo takes it back to keep', T, async () => {
  const x = await win({ group: 'fyi', keep: 'fyi', actions: [] })
  const ref = { source: 'mail', id: 'a', rev: 'r1' }
  assert.deepEqual(await x.svc.rowAction(ref, 'wrong', { group: 'filed' }), { ok: true })
  let p = x.w.placement('mail', 'a')
  assert.equal(p.group, 'filed')
  assert.equal(p.notes, undefined)
  assert.deepEqual(p.rowActions.map((a) => a.id), ['wrong', 'undo'])
  assert.equal(x.w.lastSync().data.groups.find((g) => g.id === 'filed').today, 1)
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
  const text = (await x.w.run(['instructions', 'get', '--global'])).stdout + '\n# Notes\nmore\n'
  assert.equal((await x.w.run(['instructions', 'set', '-'], { stdin: text })).code, 0)
  await x.clock.advance(5000)
  assert.equal(x.w.placement('mail', 'a').group, 'now')
  assert.equal(x.server.chats.length, 1, 'no re-judge of a corrected rev')
  await newRev(x, 'r2')
  assert.equal(x.w.placement('mail', 'a').group, 'fyi')
  assert.match(x.server.chats[1].messages[1].content, /you corrected an earlier version: group now/)
})
