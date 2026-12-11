'use strict'
// The run-tab refusal: an Autopilot session's tab reads an outsider's item, so it may not rewrite the instructions
// (`instructions set`, `revert`). runtab.js reads the run records sessions.js writes; any other Claude tab (the
// person's own, or the tab Improve with Claude opens, which is no run) and a shell write as before.

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const H = require('./helpers')
const { createRunTab } = require('../dist/lib/runtab')
const { MIN, INS, goLiveSessions, sessionsWindow, cleanupSessions } = require('./sessions-window')

afterEach(cleanupSessions)
const T = { timeout: 10000 }

async function withRun() {
  const clock = H.fakeClock()
  const appStorage = H.fakeAppStorage()
  goLiveSessions(appStorage, clock)
  const src = H.fakeSource('chat', [H.item('night', 'r1', clock.now() - MIN, { title: 'CP-123 prod is down' })])
  const w = sessionsWindow({ clock, appStorage, sources: [src] })
  await w.collect()
  assert.equal(w.sess.opened.length, 1)
  return w
}

test('a run tab may not set or revert the instructions; another Claude tab and a shell may', T, async () => {
  const w = await withRun()
  const text = `${INS}\n# Notes\n- one more line\n`
  const refused = await w.run(['instructions', 'set', '-'], { tabId: 'tab-1', stdin: text })
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /refused: an Autopilot session of Secretary may not change the instructions/)
  assert.equal((await w.run(['instructions', 'revert', '1'], { tabId: 'tab-1' })).code, 1)
  // The person's own tab (or Improve's: it opens a plain Claude tab, never a run) and a shell write.
  const mine = await w.run(['instructions', 'set', '-'], { tabId: 'tab-7', stdin: text })
  assert.equal(mine.code, 0, mine.stderr)
  assert.equal((await w.run(['instructions', 'revert', '1'])).code, 0)
  // Reading stays open to the run tab.
  assert.equal((await w.run(['instructions', 'get'], { tabId: 'tab-1' })).code, 0)
})

test('isRunTab over the records sessions.js keeps: the tab while its record lives; a closed tab frees it', T, async () => {
  const w = await withRun()
  const isRunTab = createRunTab(w.storage)
  assert.equal(await isRunTab('tab-1'), 'run')
  assert.equal(await isRunTab('tab-2'), false)
  assert.equal(await isRunTab(undefined), false)
  w.sess.set('tab-1', { status: 'waiting' })
  await w.idle()
  w.sess.close('tab-1')
  await w.idle()
  assert.equal(await isRunTab('tab-1'), false)
})

const TEXT = `${INS}\n# Notes\n- one more line\n`
const night = (clock) => H.fakeSource('chat', [H.item('night', 'r1', clock.now() - MIN, { title: 'CP-123 prod is down' })])

test('while a session tab is opening (its id unknown, its prompt may run) every Claude tab is refused; then only the run tab', T, async () => {
  const clock = H.fakeClock()
  const appStorage = H.fakeAppStorage()
  goLiveSessions(appStorage, clock)
  const w = sessionsWindow({ clock, appStorage, sources: [night(clock)] })
  const release = w.sess.holdOpen()
  // Not collect(): its idle() waits for the sessions part's queue, which the held open() holds.
  await w.sec.ready
  await w.annotate.snapshot()
  await H.until(async () => {
    await clock.advance(1000)
    return w.sec.sessions.runs.running() === 1
  }, 'the opening entry')
  assert.equal(w.sess.opened.length, 0, 'open() in flight')
  const r = await w.run(['instructions', 'set', '-'], { tabId: 'tab-7', stdin: TEXT })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /refused for now: an Autopilot session is opening in this window .*try again in a moment/)
  assert.equal((await w.run(['instructions', 'set', '-'], { stdin: TEXT })).code, 0, 'a shell (no tab id) is never a run tab')
  release()
  await H.until(() => w.sess.opened.length === 1, 'the tab opens')
  await w.idle()
  assert.equal((await w.run(['instructions', 'set', '-'], { tabId: 'tab-7', stdin: TEXT })).code, 0)
  assert.match((await w.run(['instructions', 'set', '-'], { tabId: 'tab-1', stdin: TEXT })).stderr, /may not change the instructions/)
})

test("a run tab whose record could not be saved is still refused (the host's memory)", T, async () => {
  const clock = H.fakeClock()
  const appStorage = H.fakeAppStorage()
  goLiveSessions(appStorage, clock)
  const storage = H.fakeAppStorage()
  const set = storage.set.bind(storage)
  storage.set = async (k, v) => {
    if (k === 'runs') throw new Error('disk full')
    return set(k, v)
  }
  const w = sessionsWindow({ clock, appStorage, storage, sources: [night(clock)] })
  await w.collect()
  await H.until(() => w.sess.opened.length === 1, 'the tab opens')
  await w.idle()
  assert.equal(storage.map.get('runs'), undefined, 'nothing stored')
  assert.match((await w.run(['instructions', 'set', '-'], { tabId: 'tab-1', stdin: TEXT })).stderr, /may not change the instructions/)
  assert.equal((await w.run(['instructions', 'set', '-'], { tabId: 'tab-7', stdin: TEXT })).code, 0)
})

test('an open that gives no tab id: every Claude tab is refused and no more sessions open until the window reloads', T, async () => {
  const clock = H.fakeClock()
  const appStorage = H.fakeAppStorage()
  goLiveSessions(appStorage, clock)
  const src = night(clock)
  const w = sessionsWindow({ clock, appStorage, sources: [src] })
  const open = w.sess.api.open
  w.sess.api.open = async (o) => {
    await open(o)
    return {}
  }
  await w.collect()
  await H.until(() => w.sess.opened.length === 1, 'the tab opens')
  await w.idle()
  const r = await w.run(['instructions', 'set', '-'], { tabId: 'tab-7', stdin: TEXT })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /opened without a tab id from the app, so no Claude tab may change the instructions until the window reloads/)
  const log = (w.storage.map.get('log') || appStorage.map.get('log') || []).filter((e) => e.kind === 'session')
  assert.ok(log.some((e) => /the app gave no tab id/.test(e.skip || '')), JSON.stringify(log))
  assert.ok(!log.some((e) => e.step === 'start'), 'not logged as a start')
  // A second item does not open a tab.
  src.items.push(H.item('night2', 'r1', clock.now() - MIN, { title: 'CP-124 prod is down again' }))
  await w.collect()
  assert.equal(w.sess.opened.length, 1)
})

test('the run\'s mark cannot be stored before opening: no tab, the claim released', T, async () => {
  const clock = H.fakeClock()
  const appStorage = H.fakeAppStorage()
  goLiveSessions(appStorage, clock)
  const storage = H.fakeAppStorage()
  const set = storage.set.bind(storage)
  storage.set = async (k, v) => {
    if (k === 'runs-opening') throw new Error('disk full')
    return set(k, v)
  }
  const w = sessionsWindow({ clock, appStorage, storage, sources: [night(clock)] })
  await w.collect()
  assert.equal(w.sess.opened.length, 0)
  const log = (storage.map.get('log') || appStorage.map.get('log') || []).filter((e) => e.kind === 'session')
  assert.ok(log.some((e) => /could not be recorded before opening \(disk full\): not opened/.test(e.skip || '')), JSON.stringify(log))
  assert.equal([...appStorage.map.keys()].filter((k) => k.startsWith('pc:') || k.startsWith('po:')).length, 0, 'the claim is released')
  assert.equal(w.ctx.started.length, 0)
})

test('the refusal texts name a suspect tab and a restart in progress', T, async () => {
  const { runTabRefusal } = require('../dist/lib/runtab')
  assert.match(runTabRefusal('suspect', 'set the instructions'), /could not be matched.*until it closes/)
  assert.match(runTabRefusal('restoring', 'set the instructions'), /try again in a minute/)
})

test('isRunTab fails closed: an unreadable or malformed record list, a memory that throws', T, async () => {
  const bad = (v) => ({ get: async () => v })
  assert.equal(await createRunTab(bad({ tabId: 'tab-1' }))('tab-1'), 'unreadable', 'not a list')
  assert.equal(await createRunTab(bad('x'))('tab-2'), 'unreadable')
  assert.equal(await createRunTab(bad(undefined))('tab-2'), false, 'no records yet')
  assert.equal(await createRunTab({ get: async () => { throw new Error('x') } })('tab-2'), 'unreadable')
  assert.equal(await createRunTab(bad([]), () => { throw new Error('x') })('tab-2'), 'unreadable')
  assert.equal(await createRunTab(bad([]), () => 'opening')('tab-2'), 'opening')
  assert.equal(await createRunTab(bad([]), () => 'opening')(undefined), false, 'no tab id: never a run tab')
})
