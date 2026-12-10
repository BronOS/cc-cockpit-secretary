'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { afterEach } = require('node:test')
const { makeWindow, fakeSource, fakeClock, fakeAppStorage, item, until, cleanup } = require('./helpers')

afterEach(cleanup)

test('status carries no title or item text', T, async () => {
  const clock = fakeClock()
  const w = makeWindow({ clock, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - 1000, { title: 'SECRET TITLE', preview: 'SECRET PREVIEW' })])] })
  await w.collect()
  await until(() => w.labels('mail', 'a')[0] === 'sec:today', 'judged')
  for (const argv of [['status'], ['status', '--json']]) {
    const r = await w.run(argv)
    assert.equal(r.code, 0)
    assert.doesNotMatch(r.stdout, /SECRET|Dana asks/)
  }
  assert.match((await w.run(['status'])).stdout, /Trial mode: on/)
  assert.ok(w.ctx.lines.every((l) => !/SECRET|Dana asks/.test(l)), 'nor do the logs')
})

test('instructions set: validated, versioned; refused from a Secretary run tab', T, async () => {
  const storage = fakeAppStorage()
  storage.map.set('runs', [{ source: 'mail', itemId: 'a', tabId: 'tab-run', sessionId: 's' }])
  const w = makeWindow({ storage })
  await w.sec.ready
  const bad = await w.run(['instructions', 'set', '-'], { stdin: '# Groups\n- Not An Id: x' })
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /refused, nothing saved/)
  const text = '# Groups\n- now: urgent\n- rest: the rest'
  const runTab = await w.run(['instructions', 'set', '-'], { stdin: text, tabId: 'tab-run' })
  assert.equal(runTab.code, 1)
  assert.match(runTab.stderr, /Autopilot session/)
  const ok = await w.run(['instructions', 'set', '-'], { stdin: text, tabId: 'tab-mine' })
  assert.equal(ok.code, 0, ok.stderr)
  assert.match(ok.stdout, /groups in force: now, rest/)
  assert.equal((await w.run(['instructions', 'get', '--global'])).stdout.trim(), text)
  assert.match((await w.run(['instructions', 'versions', '--global'])).stdout, /^1 /)
  const proj = await w.run(['instructions', 'set', '-', '--project'], { stdin: '# Notes\nthis project only' })
  assert.equal(proj.code, 0, proj.stderr)
  assert.match((await w.run(['instructions', 'get'])).stdout, /# This project/)
  const rv = await w.run(['instructions', 'revert', '1', '--global'], { tabId: 'tab-run' })
  assert.equal(rv.code, 1)
  assert.equal((await w.run(['instructions', 'set', '-', '--global', '--project'], { stdin: text })).code, 1)
})

test('a run-record list that cannot be read refuses a Claude tab', T, async () => {
  const storage = fakeAppStorage()
  const w = makeWindow({ storage })
  await w.sec.ready
  storage.fail = (op, k) => op === 'get' && k === 'runs'
  const r = await w.run(['instructions', 'set', '-'], { stdin: '# Groups\n- a: b', tabId: 'tab-x' })
  assert.equal(r.code, 1)
})

test('why and log', T, async () => {
  const clock = fakeClock()
  const w = makeWindow({ clock, sources: [fakeSource('mail', [item('a', 'r1', clock.now() - 1000)])] })
  await w.collect()
  await until(() => w.labels('mail', 'a')[0] === 'sec:today', 'judged')
  const why = await w.run(['why', 'mail:a'])
  assert.equal(why.code, 0)
  assert.match(why.stdout, /Group: today/)
  assert.match(why.stdout, /Why: asks you something/)
  assert.match(why.stdout, /Trial mode is on/)
  assert.equal((await w.run(['why', 'mail:zz'])).code, 1)
  assert.equal((await w.run(['why', 'nocolon'])).code, 1)
  await clock.advance(3000)
  assert.match((await w.run(['log'])).stdout, /Title a .*→ today/)
  assert.equal((await w.run(['log', '0'])).code, 1)
  assert.match((await w.run(['help'])).stdout, /instructions set/)
  assert.equal((await w.run(['bogus'])).code, 1)
})
