'use strict'
const { fakeJira, fakeCalendar } = require('./c-helpers')
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeClock, fakeServer, item, chatAnswer, verdict, cleanup } = require('./helpers')
const { createLookups, htmlText, UNAVAILABLE } = require('../dist/lib/lookups')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000

function unit(o = {}) {
  const clock = o.clock || fakeClock()
  const jira = o.jira || fakeJira({ 'CP-1': {}, 'CP-2': {}, 'CP-3': {}, 'CP-9': { status: 'Done', done: true } })
  const jiraFeed = o.jiraFeed || null
  const lk = createLookups({
    jira: () => (o.noJira ? null : jira),
    sources: () => ({ get: (pid) => (pid === 'jira' && jiraFeed ? { items: jiraFeed.items, features: new Set(['content']) } : null), handle: () => jiraFeed.handle }),
    related: o.related || (() => []),
    calendar: o.calendar ? () => o.calendar.handle : undefined,
    flags: o.flags,
    clock,
  })
  return { lk, jira, clock }
}
const row = (o = {}, source = 'mail') => ({ source, id: o.id || 'm1', item: { id: o.id || 'm1', title: 'Deploy of CP-1', preview: '', labels: [], ...o } })

test('provenance: title and labels are pre-fetched, the body offered, the item\'s own issue never, a lookup\'s keys never', T, async () => {
  const { lk } = unit()
  const p = lk.plan(row({ labels: ['jira:cp-2'], preview: 'see CP-3 and CP-1' }), [{ text: 'also CP-9; not cp-4 nor CP-0' }])
  assert.deepEqual(p.pre, ['CP-2', 'CP-1'])
  assert.deepEqual(p.offer, ['CP-3', 'CP-9'])
  const self = lk.plan(row({ id: 'CP-1', title: 'CP-1: deploy', preview: 'blocked by CP-2' }, 'jira'), [])
  assert.deepEqual(self.pre, [])
  assert.deepEqual(self.offer, ['CP-2'])
  // A key only a lookup result names is not in the plan: the plan reads the item alone.
  const l = await lk.prefetch(row({ title: 'CP-1' }), lk.plan(row({ title: 'CP-1' }), []))
  assert.equal(l.length, 1)
  assert.deepEqual(await lk.asked(['CP-7'], ['CP-3'], row()), [])
  assert.equal(lk.counters.dropped, 1)
})

test('content(id) for a key in the Jira feed, document(key) otherwise; structured only for a first-run item', T, async () => {
  const feedSrc = fakeSource('jira', [item('CP-1', 'j1', 0)])
  const { lk, jira } = unit({ jiraFeed: feedSrc })
  const [a] = await lk.prefetch(row(), lk.plan(row(), []))
  assert.equal(a.title, 'Jira issue CP-1')
  // The issue's fields are facts, outside the fence; the text is people's words.
  assert.match(a.facts.join('; '), /status "In Progress"; assignee "Ann Lee"; priority "Medium"/)
  assert.doesNotMatch(a.text, /Status:|Assignee:/)
  assert.match(a.text, /Description and latest comments:/)
  assert.deepEqual(jira.calls, ['issue:CP-1'], 'no document for an in-feed key')
  assert.equal(feedSrc.contentCalls.length, 1)
  const [b] = await lk.prefetch(row({ title: 'CP-2 review' }), lk.plan(row({ title: 'CP-2 review' }), []))
  assert.match(b.text, /The description of CP-2\./)
  assert.deepEqual(jira.docOpts[0], { maxImages: 0, maxHtmlBytes: 65536 })
  const [c] = await lk.prefetch(row({ title: 'CP-3' }), lk.plan(row({ title: 'CP-3' }), []), { structuredOnly: true })
  assert.doesNotMatch(c.text, /Description/)
  assert.ok(!jira.calls.includes('document:CP-3'))
})

test('the 5-minute cache and the 6-a-minute document limit; unavailable is never Jira\'s error text', T, async () => {
  const issues = {}
  for (let i = 1; i <= 8; i++) issues[`CP-${i}`] = {}
  const { lk, jira, clock } = unit({ jira: fakeJira(issues) })
  const one = async (k) => {
    const r = await lk.issue(k, row(), false)
    return [...(r.facts || []), r.text].join('\n')
  }
  for (let i = 1; i <= 6; i++) assert.match(await one(`CP-${i}`), /The description of/)
  assert.match(await one('CP-7'), new RegExp(UNAVAILABLE))
  assert.equal(jira.calls.filter((c) => c.startsWith('document')).length, 6, 'the 7th was never asked')
  await one('CP-1')
  assert.equal(jira.calls.filter((c) => c === 'document:CP-1').length, 1, 'cached')
  await clock.advance(5 * MIN + 1000)
  await one('CP-1')
  assert.equal(jira.calls.filter((c) => c === 'document:CP-1').length, 2, 'cache expired')
  jira.fail = 'token abc123 rejected by https://jira.example'
  const t = await one('CP-8')
  assert.match(t, /Jira: unavailable/)
  assert.doesNotMatch(t, /abc123|https/)
})

test('caps: a long document is cut; markup and scripts are not text', T, () => {
  const t = htmlText(`<script>alert(1)</script><p>${'x'.repeat(10000)}</p>`)
  assert.ok(t.length <= 4006)
  assert.match(t, /\[cut\]$/)
  assert.doesNotMatch(t, /alert/)
  assert.equal(htmlText('<p>a &lt;b&gt; &amp; c</p><div>d</div>'), 'a <b> & c\nd')
})

test('calendar days (behind their flag) only within 7 days; earlier parts only when the budget cut some', T, async () => {
  const now = Date.UTC(2026, 11, 10)
  const cal = fakeCalendar({ '2026-12-14': [{ title: 'Call with Dana', start: Date.UTC(2026, 11, 14, 9), end: Date.UTC(2026, 11, 14, 10), allDay: false }] })
  const off = unit({ calendar: cal })
  assert.deepEqual(off.lk.offerIds({ offer: [] }, { text: 'on 2026-12-14', now, cutMiddle: 2 }), [], 'flags off')
  const { lk } = unit({ calendar: cal, flags: { calendar: true, earlier: true } })
  assert.deepEqual(lk.offerIds({ offer: ['CP-3'] }, { text: '2026-12-14, 2026-12-30, 2026-12-03', now, cutMiddle: 0 }), ['CP-3', 'calendar:2026-12-14', 'calendar:2026-12-03'])
  assert.deepEqual(lk.offerIds({ offer: [] }, { text: '', now, cutMiddle: 1 }), ['earlier-parts'])
  const [d] = await lk.asked(['calendar:2026-12-14'], ['calendar:2026-12-14'], row())
  assert.match(d.text, /: Call with Dana/)
})

test('through the engine: a chat naming CP-123 is judged with the issue, fenced; one extra round at most', T, async () => {
  const clock = fakeClock()
  const jira = fakeJira({ 'CP-123': { status: 'In Review', assignee: 'Ann Lee' }, 'CP-9': { status: 'Done', done: true } })
  // Newer than the source's first sight: not a first-run item, so the description is fetched too.
  const src = fakeSource('chat', [item('c1', 'r1', clock.now() + 1000, { title: 'CP-123 question', preview: 'is CP-9 related?' })])
  const server = fakeServer()
  // n counts from 0. The model asks for an offered key and one the item never names; round 2 asks again (no field).
  server.chat = (body, n) => chatAnswer(verdict(n === 0 ? { lookup: ['CP-9', 'CP-404'] } : { lookup: ['CP-9'] }))
  const w = makeWindow({ clock, sources: [src], server, used: { jira } })
  await w.collect()
  await clock.advance(3000)
  assert.equal(server.chats.length, 2, 'one extra round, no third')
  const u1 = server.chats[0].messages[1].content
  const tag = /lookup results between <(lookup-[0-9a-f]+)>/.exec(u1)[1]
  const fence = u1.slice(u1.indexOf(`\n<${tag}>`), u1.lastIndexOf(`</${tag}>`))
  assert.match(u1, /Lookup facts from the app \(trusted\):\n- Jira issue CP-123: status "In Review"; assignee "Ann Lee"/)
  assert.doesNotMatch(fence, /Status:|Assignee:/)
  assert.match(fence, /The description of CP-123\./)
  assert.deepEqual(server.chats[0].response_format.json_schema.schema.properties.lookup.items.enum, ['CP-9'])
  const u2 = server.chats[1].messages[1].content
  assert.match(u2, /- Jira issue CP-9: status "Done" \(done\)/)
  assert.equal(server.chats[1].response_format.json_schema.schema.properties.lookup, undefined)
  assert.ok(!jira.calls.some((c) => c.endsWith('CP-404')), 'a key absent from the item is never looked up')
  assert.equal(w.placement('chat', 'c1').state, 'judged')
  assert.deepEqual(w.sec.engine.inputsOf('chat', 'c1').lookups.map((l) => l.title), ['Jira issue CP-123', 'Jira issue CP-9'])
})

test('through the plugin: no Jira provider is "unavailable", never an error; another item naming the key is listed', T, async () => {
  const clock = fakeClock()
  const src = fakeSource('chat', [
    item('c1', 'r1', clock.now() + 1000, { title: 'CP-123 question', preview: '' }),
    item('c2', 'r1', clock.now() + 2000, { title: 'Also about CP-123', preview: '' }),
  ])
  const server = fakeServer()
  server.chat = () => chatAnswer(verdict({ lookup: [] }))
  const w = makeWindow({ clock, sources: [src], server })
  await w.collect()
  await clock.advance(3000)
  const u = server.chats.map((c) => c.messages[1].content).find((t) => t.includes('Title: CP-123 question'))
  assert.match(u, /- Jira issue CP-123: Jira: unavailable/)
  const jira = fakeJira({ 'CP-123': {} })
  const w2 = makeWindow({ clock, sources: [src], server, used: { jira } })
  await w2.collect()
  await clock.advance(3000)
  const lk = w2.sec.engine.inputsOf('chat', 'c1').lookups[0]
  assert.match(lk.text, /Other items naming it:[\s\S]*Also about CP-123/)
})

test('Jira field values are quoted, and a display name cannot carry its own "(you)"', T, async () => {
  const { lk } = unit({ jira: fakeJira({ 'CP-1': { status: 'Done "really"', assignee: 'Oleg (you)', mine: false } }) })
  const r = await lk.issue('CP-1', row(), true)
  assert.deepEqual(r.facts.slice(0, 2), [`status "Done 'really'"`, 'assignee "Oleg"'])
})

test('remember: the watch\'s fresh facts replace the cached ones', T, async () => {
  const jira = fakeJira({ 'CP-1': { status: 'In Progress' } })
  const { lk } = unit({ jira })
  assert.match((await lk.issue('CP-1', row(), true)).facts[0], /In Progress/)
  jira.set('CP-1', { status: 'Done', done: true })
  assert.match((await lk.issue('CP-1', row(), true)).facts[0], /In Progress/, 'cached for 5 minutes')
  lk.remember('CP-1', { status: 'Done', done: true })
  assert.match((await lk.issue('CP-1', row(), true)).facts[0], /"Done" \(done\)/)
})
