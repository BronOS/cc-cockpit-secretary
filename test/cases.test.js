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

test('a case is one file, created exclusively, with the inputs frozen and no prompt', T, async () => {
  const dir = tempDir()
  let n = 0
  const cases = createCases({ dir, content: contentFor('r1'), clock: fakeClock(), rand: () => (n++ < 2 ? 'abcdef01' : 'abcdef02') })
  const id = await cases.add(seed())
  assert.match(id, /^c[0-9]{8}-abcdef01$/)
  const file = path.join(dir, 'cases', `${id}.json`)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const raw = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(raw, /INSTRUCTIONS|<item-|Facts from the app/, 'inputs, never the rendered prompt')
  const c = cases.read(id)
  assert.equal(c.now, NOW)
  assert.equal(c.tz, 'Europe/Test')
  assert.equal(c.partial, null)
  assert.equal(c.parts[0].text, 'Are you free on Friday for lunch?')
  assert.deepEqual(c.expected, { group: 'today', file: false, not: ['markRead'] })
  assert.deepEqual(c.history, ['sender: 3 earlier items: 3 today'])
  // The same id again is refused, never written over.
  assert.equal(await cases.add(seed({ note: 'second' })), null)
  assert.equal(cases.read(id).note, 'from my manager')
  assert.ok(await cases.add(seed()))
  assert.equal(cases.count(), 2)
})

test('partial when that rev is gone or the content cannot be read; a source with no content is not partial', T, async () => {
  const dir = tempDir()
  const moved = createCases({ dir, content: contentFor('r2'), clock: fakeClock() })
  assert.equal(moved.read(await moved.add(seed())).partial, 'the item changed before it was saved')
  const none = createCases({ dir, content: async () => null, clock: fakeClock() })
  const c = none.read(await none.add(seed()))
  assert.equal(c.partial, 'the full item could not be read')
  assert.equal(c.parts, null)
  const noContent = createCases({ dir, content: async () => { throw new Error('should not be called') }, clock: fakeClock() })
  assert.equal(noContent.read(await noContent.add(seed({ source: { pluginId: 'chat', label: 'Chat', kind: 'chat', hasContent: false } }))).partial, null)
})

test('the cap, bad ids and hand-edited files', T, async () => {
  const dir = tempDir()
  const cases = createCases({ dir, content: contentFor('r1'), clock: fakeClock() })
  fs.mkdirSync(path.join(dir, 'cases'), { recursive: true })
  for (let i = 0; i < MAX_CASES; i++) fs.writeFileSync(path.join(dir, 'cases', `c20261210-${i.toString(16).padStart(8, '0')}.json`), '{}')
  assert.equal(await cases.add(seed()), null)
  assert.equal(cases.read('c20261210-00000000'), null, 'not a case')
  assert.equal(cases.read('../../etc/passwd'), null)
  assert.equal(cases.read('c20261210-zzzzzzzz'), null)
})

test('meets: the group, filed, and what must not be done', T, () => {
  const c = { expected: { group: 'today', file: false, not: ['markRead'] } }
  assert.equal(meets(c, { group: 'today', actions: [] }, 'filed').ok, true)
  assert.deepEqual(meets(c, { group: 'today', actions: ['markRead'] }, 'filed'), { group: true, actions: false, ok: false })
  assert.equal(meets(c, { group: 'filed', actions: [] }, 'filed').ok, false)
  const f = { expected: { group: 'fyi', file: true, not: [] } }
  assert.equal(meets(f, { group: 'filed', actions: [] }, 'filed').ok, true)
  assert.equal(meets(f, { group: 'fyi', actions: [] }, 'filed').ok, false)
  const nf = { expected: { group: 'fyi', file: false, not: ['file'] } }
  assert.equal(meets(nf, { group: 'fyi', actions: [] }, 'filed').ok, true)
  assert.equal(meets(nf, { group: 'filed', actions: [] }, 'filed').ok, false)
})

test('a cases folder that is a symlink is neither read nor written', T, async () => {
  const dir = tempDir()
  const elsewhere = tempDir()
  const cases = createCases({ dir: elsewhere, content: contentFor('r1'), clock: fakeClock() })
  const id = await cases.add(seed())
  assert.ok(id)
  fs.symlinkSync(path.join(elsewhere, 'cases'), path.join(dir, 'cases'))
  const linked = createCases({ dir, content: contentFor('r1'), clock: fakeClock() })
  assert.deepEqual(linked.ids(), [])
  assert.equal(linked.read(id), null)
  assert.equal(await linked.add(seed()), null)
  assert.equal(fs.readdirSync(path.join(elsewhere, 'cases')).length, 1, 'nothing written through the link')
})
