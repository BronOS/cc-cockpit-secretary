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
  assert.equal(await isRunTab('tab-1'), true)
  assert.equal(await isRunTab('tab-2'), false)
  assert.equal(await isRunTab(undefined), false)
  w.sess.set('tab-1', { status: 'waiting' })
  await w.idle()
  w.sess.close('tab-1')
  await w.idle()
  assert.equal(await isRunTab('tab-1'), false)
})
