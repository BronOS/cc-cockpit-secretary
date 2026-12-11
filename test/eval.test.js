'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { fakeClock, fakeAppStorage, tempDir, cleanup, verdict } = require('./helpers')
const { createCases, meets, MAX_CASES } = require('../dist/lib/cases')
const { merge, DEFAULT_TEXT } = require('../dist/lib/instructions')

afterEach(cleanup)
const T = { timeout: 10000 }
const NOW = Date.UTC(2026, 11, 10, 9, 0, 0)

const feedItem = (o = {}) => ({ id: 'm1', rev: 'r1', title: 'Lunch on Friday?', preview: 'Are you free?', time: NOW - 3600000, read: false, from: { name: 'Dana', address: 'dana@example.com' }, actions: [{ id: 'markRead', label: 'Mark read' }, { id: 'done', label: 'Archive' }], ...o })
const seed = (o = {}) => ({
  source: { pluginId: 'mail', label: 'Mail', kind: 'mail', hasContent: true },
  item: feedItem(),
  rev: 'r1',
  now: NOW,
  tz: 'Europe/Test',
  history: ['sender: 3 earlier items: 3 today'],
  lookups: [],
  kept: { history: true, lookups: true },
  expected: { group: 'today', file: false, not: ['markRead'] },
  got: { group: 'filed', actions: ['markRead'] },
  note: 'from my manager',
  improve: false,
  ...o,
})
const contentFor = (rev, text = 'Are you free on Friday for lunch?') => async () => ({ rev, parts: [{ from: 'Dana', time: NOW - 3600000, text }], pictures: 0, dropped: 0 })
const { createEval, LAST_KEY } = require('../dist/lib/eval')

/** A model that answers from `answer(user, n)`, recording every user message; capped. */
function fakeModel(answer) {
  const m = { calls: [], systems: [], budgetTokens: () => 32000 }
  m.judge = async ({ system, user }) => {
    m.calls.push(user)
    m.systems.push(system)
    if (m.calls.length > 200) throw new Error('fake model: call cap reached (a loop?)')
    const a = answer(user, m.calls.length)
    return a.ok === false ? a : { ok: true, json: a, ms: 5 }
  }
  return m
}

async function setup(answer, o = {}) {
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  const ids = []
  for (const s of o.seeds || [seed()]) ids.push(await cases.add(s))
  const model = fakeModel(answer)
  const storage = fakeAppStorage()
  const st = { idle: o.idle === undefined ? true : o.idle }
  const eff = merge(o.text || DEFAULT_TEXT, null)
  const ev = createEval({ cases, model, effective: () => eff, idle: () => st.idle, storage, clock })
  return { clock, cases, ids, model, storage, st, ev }
}

test('a re-check replays with the case\'s own now and time zone, and returns at once', T, async () => {
  const x = await setup(() => verdict({ group: 'today' }))
  const r = x.ev.start({ runs: 1, reason: 'save' })
  assert.deepEqual(r, { started: true, runs: 1 })
  assert.ok((await x.ev.status()).running)
  const res = await x.ev.wait()
  assert.equal(res.right, 1)
  assert.equal(res.counted, 1)
  assert.match(x.model.calls[0], /Now: Thu 10 Dec 2026 .* your local time \(Europe\/Test\)/)
  assert.match(x.model.calls[0], /Are you free on Friday for lunch\?/)
  assert.doesNotMatch(x.model.calls[0], /\bdone \(Archive\)/)
  const again = await setup(() => verdict({ group: 'today' }))
  await again.clock.advance(5 * 86400000)
  again.ev.start({ runs: 1 })
  await again.ev.wait()
  assert.equal(again.model.calls[0].split('\n').find((l) => l.startsWith('Now:')), x.model.calls[0].split('\n').find((l) => l.startsWith('Now:')), 'the same moment, days later')
  const st = await x.ev.status()
  assert.equal(st.running, null)
  assert.equal(st.last.right, 1)
  assert.deepEqual(Object.keys(st.last).sort(), ['at', 'changed', 'counted', 'errors', 'flaky', 'partial', 'passed', 'reason', 'right', 'runs', 'skipped', 'total', 'wrong'])
})

test('the lowest priority: nothing is asked while the live queue waits; a Save cancels a Save\'s run', T, async () => {
  const x = await setup(() => verdict({ group: 'today' }), { idle: false, seeds: [seed(), seed()] })
  x.ev.start({ runs: 1, reason: 'save' })
  await x.clock.advance(10000)
  assert.equal(x.model.calls.length, 0)
  assert.deepEqual(x.ev.start({ runs: 3, reason: 'recheck' }), { started: false, why: 'a re-check is running' })
  const first = x.ev.wait()
  assert.equal(x.ev.start({ runs: 1, reason: 'save' }).started, true, 'a newer Save starts over')
  await x.clock.advance(2000)
  assert.equal(await first, null, 'the old run gave no result')
  x.st.idle = true
  await x.clock.advance(2000)
  const res = await x.ev.wait()
  assert.equal(res.right, 2)
  assert.equal(x.model.calls.length, 2)
  assert.deepEqual(x.ev.start({ runs: 3, reason: 'save' }), { started: false, why: 'a re-check after a save runs once' })
})

test('right, wrong, flaky, skipped and partial; a change counts only between runs of 3', T, async () => {
  const seeds = [seed(), seed({ expected: { group: 'now', file: false, not: [] } }), seed({ expected: { group: 'gone', file: false, not: [] } }), seed({ expected: { group: 'fyi', file: false, not: [] } })]
  let flip = 0
  const answer = (user) => {
    if (/Lunch/.test(user) && flip++ % 3 === 1) return verdict({ group: 'fyi' })
    return verdict({ group: 'today' })
  }
  const x = await setup(answer, { seeds })
  x.ev.start({ runs: 3, reason: 'recheck' })
  const r1 = await x.ev.wait()
  assert.equal(r1.total, 4)
  assert.deepEqual(r1.skipped, [x.ids[2]])
  assert.equal(r1.counted, 3)
  assert.ok(r1.flaky.length >= 1)
  assert.deepEqual(r1.changed, [])
  assert.ok(!JSON.stringify(r1).includes('Lunch'), 'ids and counts only')
  // Next run: everything answers today: the "now" case stays wrong, the "fyi" case wrong; a flaky one is no change.
  flip = -1e9
  x.ev.start({ runs: 3, reason: 'cli' })
  const r2 = await x.ev.wait()
  for (const id of r2.changed) assert.ok(!r1.flaky.includes(id))
  assert.deepEqual(await x.storage.get(LAST_KEY), r2)
})

test('model errors are not counted; the cost line counts calls', T, async () => {
  const x = await setup(() => ({ ok: false, kind: 'down' }), { seeds: [seed(), seed()] })
  assert.equal(x.ev.cost(3), 6)
  x.ev.start({ runs: 1 })
  const r = await x.ev.wait()
  assert.equal(r.counted, 0)
  assert.equal(r.errors.length, 2)
})

test('a draft is checked like the saved text and kept apart from its result', T, async () => {
  const x = await setup((user) => verdict({ group: 'today' }))
  const draft = merge(DEFAULT_TEXT.replace('- Today:', '- Later: Later.\n- Today:'), null)
  assert.equal(x.ev.start({ runs: 3, reason: 'cli', effective: merge('# Groups\n- Bad', null) }).started, false)
  assert.deepEqual(x.ev.start({ runs: 3, reason: 'cli', effective: draft }), { started: true, runs: 3 })
  const r = await x.ev.wait()
  assert.equal(r.draft, true)
  assert.equal(r.right, 1)
  const st = await x.ev.status()
  assert.equal(st.last, null, 'the saved text\'s result is untouched')
  assert.equal(st.draft.right, 1)
  assert.match(x.model.systems[0], /- later: Later\./, 'the draft is the instructions the model gets')
})

test('a result for a text no longer in force, a cancelled run, or one with nothing counted is not written', T, async () => {
  const { merge: m2 } = require('../dist/lib/instructions')
  let eff = merge(DEFAULT_TEXT, null)
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  await cases.add(seed())
  const storage = fakeAppStorage()
  let answer = () => verdict({ group: 'today' })
  const model = fakeModel((u, n) => answer(u, n))
  const ev = createEval({ cases, model, effective: () => eff, idle: () => true, storage, clock })
  ev.start({ runs: 1, reason: 'cli' })
  assert.equal((await ev.wait()).right, 1)
  const good = storage.map.get(LAST_KEY)
  // The text changes while a run waits for its answer: its result is not the new text's.
  let release
  answer = () => new Promise((r) => (release = () => r(verdict({ group: 'fyi' }))))
  model.judge = async () => ({ ok: true, json: await answer(), ms: 5 })
  ev.start({ runs: 1, reason: 'cli' })
  await new Promise((r) => setImmediate(r))
  eff = m2(DEFAULT_TEXT + '\n# Notes\nchanged\n', null)
  release()
  assert.equal(await ev.wait(), null)
  assert.deepEqual(storage.map.get(LAST_KEY), good)
  // A model gone for the whole run: errors only, the last good result stays.
  model.judge = async () => ({ ok: false, kind: 'down' })
  ev.start({ runs: 1, reason: 'cli' })
  assert.equal((await ev.wait()).errors.length, 1)
  assert.deepEqual(storage.map.get(LAST_KEY), good)
})

test('"changed" compares with the last 3-run result only, and only cases counted in both', T, async () => {
  let group = 'today'
  const x = await setup(() => verdict({ group }), { seeds: [seed(), seed({ note: 'second' })] })
  x.ev.start({ runs: 3, reason: 'recheck' })
  assert.deepEqual((await x.ev.wait()).changed, [])
  // A new case, never counted before (and wrong now), is no change.
  await x.cases.add(seed({ note: 'third', expected: { group: 'fyi', file: false, not: [] } }))
  x.ev.start({ runs: 3, reason: 'recheck' })
  const r1 = await x.ev.wait()
  assert.equal(r1.wrong.length, 1)
  assert.deepEqual(r1.changed, [])
  // Now every case answers fyi; a Save's 1-run result in between does not replace the 3-run baseline.
  group = 'fyi'
  x.ev.start({ runs: 1, reason: 'save' })
  await x.ev.wait()
  x.ev.start({ runs: 3, reason: 'recheck' })
  const r2 = await x.ev.wait()
  assert.equal(r2.changed.length, 3, 'two right ones went wrong, the third went right')
})

test('a Save cancels a Re-check that runs', T, async () => {
  const x = await setup(() => verdict({ group: 'today' }), { idle: false })
  assert.equal(x.ev.start({ runs: 3, reason: 'recheck' }).started, true)
  assert.equal(x.ev.start({ runs: 1, reason: 'save' }).started, true)
  x.st.idle = true
  await x.clock.advance(5000)
  const r = await x.ev.wait()
  assert.equal(r.runs, 1)
  assert.equal((await x.ev.status()).last.runs, 1)
})

test('a run with an error partway keeps the last good result; a model change during a run writes nothing', T, async () => {
  const eff = merge(DEFAULT_TEXT, null)
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  await cases.add(seed())
  await cases.add(seed({ note: 'second' }))
  const storage = fakeAppStorage()
  let tag = 'model-a'
  const model = fakeModel(() => verdict({ group: 'today' }))
  const ev = createEval({ cases, model, effective: () => eff, tag: () => tag, idle: () => true, storage, clock })
  ev.start({ runs: 1, reason: 'cli' })
  assert.equal((await ev.wait()).right, 2)
  const good = storage.map.get(LAST_KEY)
  // The model goes away after the first case: one counted, one error. Not written.
  let n = 0
  model.judge = async () => (++n === 1 ? { ok: true, json: verdict({ group: 'fyi' }), ms: 5 } : { ok: false, kind: 'down' })
  ev.start({ runs: 1, reason: 'cli' })
  const partly = await ev.wait()
  assert.equal(partly.errors.length, 1)
  assert.equal(partly.counted, 1)
  assert.deepEqual(storage.map.get(LAST_KEY), good)
  // The model is switched while a run waits for an answer: its result is not the new model's.
  let release
  model.judge = () => new Promise((r) => (release = () => r({ ok: true, json: verdict({ group: 'fyi' }), ms: 5 })))
  ev.start({ runs: 1, reason: 'cli' })
  await new Promise((r) => setImmediate(r))
  tag = 'model-b'
  release()
  await new Promise((r) => setImmediate(r))
  release()
  assert.equal(await ev.wait(), null)
  assert.deepEqual(storage.map.get(LAST_KEY), good)
})

test('one call without the model in a 3-run keeps the last result; a case whose answer never validates is still written', T, async () => {
  const eff = merge(DEFAULT_TEXT, null)
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  await cases.add(seed())
  await cases.add(seed({ note: 'second' }))
  const storage = fakeAppStorage()
  const model = fakeModel(() => verdict({ group: 'today' }))
  const ev = createEval({ cases, model, effective: () => eff, tag: () => 't', idle: () => true, storage, clock })
  ev.start({ runs: 3, reason: 'cli' })
  assert.equal((await ev.wait()).right, 2)
  const good = storage.map.get(LAST_KEY)
  // The model is gone for one call of six: not written (that case would read as flaky).
  let n = 0
  model.judge = async () => (++n === 2 ? { ok: false, kind: 'down' } : { ok: true, json: verdict({ group: 'today' }), ms: 5 })
  ev.start({ runs: 3, reason: 'cli' })
  await ev.wait()
  assert.deepEqual(storage.map.get(LAST_KEY), good)
  // One case's answer never validates: that is its result, and the run is written.
  let k = 0
  model.judge = async () => (++k === 1 ? { ok: true, json: { nonsense: true }, ms: 5 } : { ok: true, json: verdict({ group: 'today' }), ms: 5 })
  ev.start({ runs: 1, reason: 'cli' })
  const r = await ev.wait()
  assert.equal(r.errors.length + r.counted, 2)
  assert.notDeepEqual(storage.map.get(LAST_KEY), good, 'written')
  assert.equal(storage.map.get(LAST_KEY).errors.length, 1)
})

test('a case cut at the token limit every time is its own result; Claude saying it cannot answer keeps the last', T, async () => {
  const eff = merge(DEFAULT_TEXT, null)
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  const long = await cases.add(seed({ item: feedItem({ title: 'A very long thread' }) }))
  await cases.add(seed({ note: 'second' }))
  const storage = fakeAppStorage()
  const model = fakeModel(() => verdict({ group: 'today' }))
  const ev = createEval({ cases, model, effective: () => eff, tag: () => 't', idle: () => true, storage, clock })
  ev.start({ runs: 1, reason: 'cli' })
  assert.equal((await ev.wait()).right, 2)
  const good = storage.map.get(LAST_KEY)
  // The long case runs the local model past its token limit (finish_reason "length"): the model layer's "invalid".
  model.judge = async ({ user }) => (/A very long thread/.test(user) ? { ok: false, kind: 'invalid' } : { ok: true, json: verdict({ group: 'today' }), ms: 5 })
  ev.start({ runs: 1, reason: 'cli' })
  await ev.wait()
  assert.deepEqual(storage.map.get(LAST_KEY).errors, [long], 'written, with that case as "without a usable answer"')
  const withLong = storage.map.get(LAST_KEY)
  // Claude says it cannot answer now (a plan limit): an outage, the last result stays.
  model.judge = async () => ({ ok: false, kind: 'invalid', unavailable: true })
  ev.start({ runs: 1, reason: 'cli' })
  await ev.wait()
  assert.deepEqual(storage.map.get(LAST_KEY), withLong)
  assert.notDeepEqual(withLong, good)
})

test('a server error (5xx) keeps the last result; a 4xx is the case\'s own result', T, async () => {
  const eff = merge(DEFAULT_TEXT, null)
  const clock = fakeClock()
  const cases = createCases({ dir: tempDir(), content: contentFor('r1'), clock })
  const one = await cases.add(seed())
  const storage = fakeAppStorage()
  const model = fakeModel(() => verdict({ group: 'today' }))
  const ev = createEval({ cases, model, effective: () => eff, tag: () => 't', idle: () => true, storage, clock })
  ev.start({ runs: 1, reason: 'cli' })
  assert.equal((await ev.wait()).right, 1)
  const good = storage.map.get(LAST_KEY)
  model.judge = async () => ({ ok: false, kind: 'http', code: 503 })
  ev.start({ runs: 1, reason: 'cli' })
  await ev.wait()
  assert.deepEqual(storage.map.get(LAST_KEY), good, 'a 503 keeps it')
  model.judge = async () => ({ ok: false, kind: 'http', code: 400 })
  ev.start({ runs: 1, reason: 'cli' })
  await ev.wait()
  assert.deepEqual(storage.map.get(LAST_KEY).errors, [one], 'a 400 is written as the case\'s')
})
