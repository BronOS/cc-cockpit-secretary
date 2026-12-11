'use strict'
const { fakeJira } = require('./c-helpers')
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, cleanup, goLive, turns } = require('./helpers')
const { createWatch } = require('../dist/lib/watch')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000

async function setup(o = {}) {
  const clock = o.clock || fakeClock()
  const appStorage = o.appStorage || fakeAppStorage()
  if (o.live) goLive(appStorage, clock)
  const jira = o.jira || fakeJira({ 'CP-5': { assignee: 'Oleg' } })
  const src = fakeSource('mail', [item('m1', 'r1', clock.now() - MIN, { title: 'Please look at CP-5' })])
  const server = o.server || fakeServer()
  if (!o.server) server.chat = (body, n) => chatAnswer(verdict(n === 0 ? { group: 'today' } : { group: 'fyi', actions: ['markRead'] }))
  const w = makeWindow({ clock, appStorage, sources: [src], server })
  await w.collect()
  await clock.advance(3000)
  const watch = createWatch({ engine: w.sec.engine, jira: () => jira, clock })
  return { clock, appStorage, jira, src, server, w, watch }
}

test('an issue that becomes done or changes assignee re-judges the items naming it, once per change', T, async () => {
  const x = await setup()
  await x.watch.tick()
  assert.equal(x.server.chats.length, 1, 'the first answer is only remembered')
  await x.clock.advance(MIN)
  x.jira.set('CP-5', { done: true, status: 'Done' })
  await x.watch.tick()
  await x.clock.advance(3000)
  assert.equal(x.server.chats.length, 2)
  assert.equal(x.w.placement('mail', 'm1').group, 'fyi')
  await x.watch.tick()
  await x.clock.advance(3000)
  assert.equal(x.server.chats.length, 2, 'no change, no re-judge')
  x.jira.set('CP-5', { assignee: 'Ann Lee' })
  await x.watch.tick()
  await x.clock.advance(3000)
  assert.equal(x.server.chats.length, 3)
  assert.deepEqual(x.watch.counters, { checks: 4, changes: 2, rejudged: 2, failed: 0 })
})

test('a re-judge never acts, even with Trial off', T, async () => {
  const x = await setup({ live: true })
  await x.watch.tick()
  x.jira.set('CP-5', { done: true })
  await x.clock.advance(MIN)
  await x.watch.tick()
  await x.clock.advance(3000)
  assert.equal(x.server.chats.length, 2)
  assert.equal(x.src.acts.length, 0, 'the rev already had its first verdict')
})

test('a rev the person corrected is never re-judged', T, async () => {
  const x = await setup()
  await x.watch.tick()
  await x.w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'm1', rev: 'r1' }, 'wrong', { group: 'now' })
  x.jira.set('CP-5', { done: true })
  await x.watch.tick()
  await x.clock.advance(3000)
  assert.equal(x.server.chats.length, 1)
  assert.equal(x.w.placement('mail', 'm1').group, 'now')
})

test('two windows: the model is asked once for a change; both show the new verdict', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const jira = fakeJira({ 'CP-5': {} })
  const server = fakeServer()
  server.chat = (body, n) => chatAnswer(verdict(n === 0 ? { group: 'today' } : { group: 'fyi' }))
  const a = await setup({ clock, appStorage, jira, server })
  const b = await setup({ clock, appStorage, jira, server })
  assert.equal(server.chats.length, 1)
  await a.watch.tick()
  await b.watch.tick()
  jira.set('CP-5', { done: true })
  await clock.advance(MIN)
  await Promise.all([a.watch.tick(), b.watch.tick()])
  for (let i = 0; i < 30; i++) await clock.advance(5000)
  assert.equal(server.chats.length, 2)
  assert.equal(a.w.placement('mail', 'm1').group, 'fyi')
  assert.equal(b.w.placement('mail', 'm1').group, 'fyi')
})

test('Jira unavailable: nothing changes, counted', T, async () => {
  const x = await setup()
  x.jira.fail = 'down'
  await x.watch.tick()
  assert.equal(x.watch.counters.failed, 1)
  assert.equal(x.server.chats.length, 1)
})

test('a change\'s facts go to the judge\'s lookup before the re-judge; a call that never answers ends the tick', T, async () => {
  const x = await setup()
  const remembered = []
  const watch = createWatch({ engine: x.w.sec.engine, jira: () => x.jira, lookups: { remember: (k, f) => remembered.push([k, f.done]) }, clock: x.clock })
  await watch.tick()
  x.jira.set('CP-5', { done: true, status: 'Done' })
  await watch.tick()
  assert.deepEqual(remembered, [['CP-5', true]])
  const { CALL_MS } = require('../dist/lib/watch')
  const hung = createWatch({ engine: x.w.sec.engine, jira: () => ({ pluginId: x.jira.pluginId, handle: { issue: () => new Promise(() => {}) } }), clock: x.clock })
  let ended = false
  const t = hung.tick().then(() => (ended = true))
  await x.clock.advance(CALL_MS + 1)
  await t
  assert.equal(ended, true)
  assert.equal(hung.counters.failed, 1)
})
