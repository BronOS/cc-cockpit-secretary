'use strict'
// "Already read items always go to Rest" (an app schema switch, off by default): a read item is placed in the group
// named Rest by the rule, with no model request and no action; the person's verdict still wins; a flip of the switch
// re-places at once (engine.js, the read rule).

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeAppStorage, fakeClock, fakeServer, item, chatAnswer, verdict, until, cleanup, goLive } = require('./helpers')
const { restGroupOf, merge } = require('../dist/lib/instructions')

afterEach(cleanup)
const T = { timeout: 10000 }
const MIN = 60000
const ON = { readToRest: true }
const RULE_WHY = 'Already read: placed in Rest by your setting.'

/** The model answers per item title, in turn (the last answer repeats); returns the number of chats for an item. */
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

const readItem = (id, clock, extra = {}) => item(id, 'r1', clock.now() - MIN, { read: true, actions: [{ id: 'open', label: 'Open' }, { id: 'markUnread', label: 'Mark unread' }], ...extra })

test('the Rest group: the one named Rest in any case, never the special group; none, null', () => {
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- REST: b\n', '')), 'rest')
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- Later: b\n', '')), null)
  assert.equal(restGroupOf(merge('# Groups\n- Now: a\n- Rest (special): b\n', '')), null)
  assert.equal(restGroupOf(null), null)
})

test('on: a read item goes to Rest with no model request; an unread one is judged by the model', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { r: [{ group: 'now', keep: 'now' }], u: [{ group: 'now', keep: 'now' }] })
  const src = fakeSource('mail', [readItem('r', clock), item('u', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(chats('r'), 0, 'no model request for the read item')
  assert.equal(src.contentCalls.filter((x) => x === 'r').length, 0, 'nor its full text read')
  const p = w.placement('mail', 'r')
  assert.equal(p.group, 'rest')
  assert.equal(p.why, RULE_WHY)
  assert.deepEqual(w.labels('mail', 'r'), ['sec:rest'])
  assert.equal(chats('u'), 1)
  assert.equal(w.placement('mail', 'u').group, 'now')
  // The rule's placement is no decision: not in the log.
  await clock.advance(3000)
  assert.ok(!(await w.sec.store.readLog()).some((e) => e.id === 'r'))
  // why and status say it is the setting's.
  assert.match((await w.run(['why', 'mail:r'])).stdout, /Judged by: your setting/)
  assert.match((await w.run(['status'])).stdout, /Already read items: always placed in Rest by your setting/)
})

test('a read item becomes unread with a new message (new rev): judged by the model again', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }] })
  const src = fakeSource('mail', [readItem('a', clock)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  src.items[0] = item('a', 'r2', clock.now())
  w.set.emit('mail', 'item', src.items[0])
  await settleAll(clock)
  assert.equal(chats('a'), 1)
  const p = w.placement('mail', 'a')
  assert.equal(p.rev, 'r2')
  assert.equal(p.group, 'now')
})

test("the person's verdict wins over the rule, also after a restart", T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }] })
  const src = fakeSource('mail', [readItem('a', clock)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  await w.ctx.provided['inbox-placement'].rowAction({ source: 'mail', id: 'a', rev: 'r1' }, 'wrong', { group: 'now' })
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  w.dispose()
  // A restart: the stored Wrong? is found at the cache look before the rule.
  const src2 = fakeSource('mail', [readItem('a', clock)])
  const w2 = makeWindow({ clock, appStorage, server, sources: [src2], settings: ON })
  await w2.collect()
  await settleAll(clock)
  assert.equal(w2.placement('mail', 'a').group, 'now')
  assert.equal(chats('a'), 0)
})

test('switched on: read items already judged elsewhere move to Rest at once, with no request; off: back to their verdicts', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  // a: judged while already read (Now). b: judged unread (Now), then read and re-judged (Now again, `again`).
  // n: judged while read into the special group: filed stays filed.
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }], b: [{ group: 'now', keep: 'now' }], u: [{ group: 'today', keep: 'today' }], n: [{ group: 'filed', keep: 'fyi' }] })
  const src = fakeSource('mail', [readItem('a', clock), item('b', 'r1', clock.now() - MIN), item('u', 'r1', clock.now() - MIN), readItem('n', clock)])
  const w = makeWindow({ clock, server, sources: [src] })
  await w.collect()
  await settleAll(clock)
  readIn(w, src, 'b')
  await settleAll(clock)
  assert.equal(chats('a'), 1)
  assert.equal(chats('b'), 2, 'the read re-judge ran with the switch off')
  assert.equal(w.placement('mail', 'a').group, 'now')
  assert.equal(w.placement('mail', 'b').group, 'now')
  const asked = server.chats.length
  assert.doesNotMatch((await w.run(['status'])).stdout, /Already read items/, 'off: status says nothing of it')
  w.setSettings(ON)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  assert.equal(w.placement('mail', 'b').group, 'rest')
  assert.deepEqual(w.labels('mail', 'n'), ['sec:rest', 'sec:would-file'], 'filed stays filed, shown in Rest until filed')
  assert.equal(w.placement('mail', 'u').group, 'today', 'an unread item keeps its verdict')
  assert.equal(server.chats.length, asked, 'no request: neither a re-judge of the read items nor of the unread one')
  // Off: the model's verdicts come back from the cache, with no request.
  w.setSettings({})
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'now')
  assert.equal(w.placement('mail', 'b').group, 'now')
  assert.equal(server.chats.length, asked)
})

test('switched off: an item only the rule ever placed is judged by the model; unread again at the same rev too', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { a: [{ group: 'now', keep: 'now' }], b: [{ group: 'today', keep: 'today' }] })
  const src = fakeSource('mail', [readItem('a', clock), readItem('b', clock)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(server.chats.length, 0)
  readIn(w, src, 'b', false)
  await settleAll(clock)
  assert.equal(chats('b'), 1, 'unread again at the same rev: the model judges it')
  assert.equal(w.placement('mail', 'b').group, 'today')
  w.setSettings({})
  await settleAll(clock)
  assert.equal(chats('a'), 1)
  assert.equal(w.placement('mail', 'a').group, 'now')
})

test('rule verdicts never act: Trial off, a read item the model would file and mark read is placed in Rest, nothing run', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  const filed = { group: 'filed', keep: 'fyi', actions: ['markRead'] }
  const chats = perItem(server, { a: [filed], c: [filed] })
  // a is read and new (after the baseline): the model's first verdict for it would act. c is the control.
  const src = fakeSource('mail', [readItem('a', clock, { time: clock.now() + 1000 }), item('c', 'r1', clock.now() + 1000)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.deepEqual(src.acts, [{ id: 'c', action: 'markRead' }], 'the control acted')
  assert.equal(chats('a'), 0)
  const p = w.placement('mail', 'a')
  assert.equal(p.group, 'rest')
  assert.equal(p.notes, undefined, 'no would-do, no refusal')
  assert.deepEqual(w.labels('mail', 'a'), ['sec:rest'])
  assert.deepEqual(w.sec.ledger.liveFor('mail', 'a', 'r1'), [])
})

test('read while its judge was on the way: the answer is dropped (not stored, not shown, no read re-judge), the rule places it', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  let release
  server.chat = () => new Promise((r) => (release = () => r(chatAnswer(verdict({ group: 'now', keep: 'now' })))))
  const src = fakeSource('mail', [item('a', 'r1', clock.now() + 1000)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await until(() => release, 'the request')
  readIn(w, src, 'a')
  await settleAll(clock)
  release()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest')
  const rec = await w.sec.store.getItem('mail', 'a')
  assert.ok(!rec || rec.verdicts.length === 0, 'the dropped answer was not stored')
  assert.equal(server.chats.length, 1)
})

test('only the special group stays: a would-do Mark read (Trial mode) goes to Rest when read; a filed item stays', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { m: [{ group: 'now', keep: 'now', actions: ['markRead'] }], f: [{ group: 'filed', keep: 'fyi' }], b: [{ group: 'now', keep: 'now' }] })
  const src = fakeSource('mail', [item('m', 'r1', clock.now() - MIN), item('f', 'r1', clock.now() - MIN), item('b', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.ok(w.labels('mail', 'm').includes('sec:would-markRead'))
  for (const id of ['m', 'f', 'b']) readIn(w, src, id)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'b').group, 'rest', 'the control moves')
  assert.equal(w.placement('mail', 'm').group, 'rest', 'a would-do Mark read keeps no read item in Now')
  assert.deepEqual(w.labels('mail', 'f'), ['sec:rest', 'sec:would-file'], 'filed stays filed, shown in Rest until filed')
  for (const id of ['m', 'f', 'b']) assert.equal(chats(id), 1, id)
})

test('Trial off: an item Secretary itself marked read goes to Rest; one it filed (and marked read) stays filed', T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  const chats = perItem(server, { m: [{ group: 'today', keep: 'today', actions: ['markRead'] }], f: [{ group: 'filed', keep: 'fyi', actions: ['markRead'] }] })
  const src = fakeSource('mail', [item('m', 'r1', clock.now() + 1000), item('f', 'r1', clock.now() + 1000)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.deepEqual(src.acts.map((a) => a.id).sort(), ['f', 'm'], 'both marked read by Secretary')
  assert.equal(w.placement('mail', 'm').group, 'rest')
  assert.equal(w.placement('mail', 'f').group, 'filed')
  assert.equal(chats('m'), 1)
  assert.equal(chats('f'), 1)
})

test('no group named Rest (or only a special one): the switch does nothing and status says so', T, async () => {
  for (const groups of ['- Now: a\n- Later: b\n- Filed (special): c\n', '- Now: a\n- Later: b\n- Rest (special): c\n']) {
    const clock = fakeClock()
    const server = fakeServer()
    const chats = perItem(server, { a: [{ group: 'later', keep: 'later' }] })
    const src = fakeSource('mail', [readItem('a', clock)])
    const w = makeWindow({ clock, server, sources: [src], settings: ON, instructions: `# Groups\n${groups}` })
    await w.collect()
    await settleAll(clock)
    assert.equal(chats('a'), 1, 'the model judges it')
    assert.equal(w.placement('mail', 'a').group, 'later')
    assert.match((await w.run(['status'])).stdout, /no group is named Rest/)
    cleanup()
  }
})

test('under the rule: no Jira re-judge of a read item, and the model being down does not hold it', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  server.health = () => ({ network: true })
  const src = fakeSource('mail', [readItem('a', clock)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.placement('mail', 'a').group, 'rest', 'placed with the model down')
  assert.equal(w.sec.engine.rejudge('mail', 'a', 'jira-change'), false)
  await settleAll(clock)
  assert.equal(server.chats.length, 0)
})

test("a rule placement is no news: the rev's later model verdict only places, in the window and after a restart and a prune", T, async () => {
  const clock = fakeClock()
  const appStorage = fakeAppStorage()
  goLive(appStorage, clock)
  const server = fakeServer()
  // A filing with Mark read: as the rev's first verdict it would act (the filing is the ledger's record).
  const filed = { group: 'filed', keep: 'fyi', actions: ['markRead'] }
  const chats = perItem(server, { a: [filed], b: [filed], c: [filed] })
  // c is the control: unread and new, its first verdict acts.
  const src = fakeSource('mail', [readItem('a', clock, { time: clock.now() + 1000 }), readItem('b', clock, { time: clock.now() + 1000 }), item('c', 'r1', clock.now() + 1000)])
  const w = makeWindow({ clock, appStorage, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.equal(w.sec.ledger.liveFor('mail', 'c', 'r1').length, 2, 'the control filed and marked read')
  assert.equal(w.placement('mail', 'a').group, 'rest')
  // Unread again at the same rev in this window: judged, placed, nothing run.
  readIn(w, src, 'a', false)
  await settleAll(clock)
  assert.equal(chats('a'), 1)
  assert.ok(w.labels('mail', 'a').includes('sec:would-file') || w.placement('mail', 'a').group === 'fyi')
  assert.deepEqual(w.sec.ledger.liveFor('mail', 'a', 'r1'), [])
  // b's sight survives a prune (it has no record), then a restart with the switch off judges it: nothing run.
  await w.sec.store.prune()
  w.dispose()
  const src2 = fakeSource('mail', src.items.map((x) => ({ ...x })))
  const w2 = makeWindow({ clock, appStorage, server, sources: [src2] })
  await w2.collect()
  await settleAll(clock)
  assert.equal(chats('b'), 1)
  assert.deepEqual(w2.sec.ledger.liveFor('mail', 'b', 'r1'), [])
  assert.deepEqual(src2.acts, [])
})

test('Trial mode: a read item the model would file waits in Rest, not its keep group; unread or switched off, back there', T, async () => {
  const clock = fakeClock()
  const server = fakeServer()
  const chats = perItem(server, { f: [{ group: 'filed', keep: 'now' }] })
  const src = fakeSource('mail', [item('f', 'r1', clock.now() - MIN)])
  const w = makeWindow({ clock, server, sources: [src], settings: ON })
  await w.collect()
  await settleAll(clock)
  assert.deepEqual(w.labels('mail', 'f'), ['sec:now', 'sec:would-file'])
  readIn(w, src, 'f')
  await settleAll(clock)
  assert.deepEqual(w.labels('mail', 'f'), ['sec:rest', 'sec:would-file'])
  assert.equal(w.placement('mail', 'f').group, 'rest')
  assert.match((await w.run(['why', 'mail:f'])).stdout, /Group: filed \(not filed; shown in rest\)/)
  // The held verdict is the model's: the cache keeps its keep group.
  assert.equal((await w.sec.store.getItem('mail', 'f')).verdicts[0].keep, 'now')
  w.setSettings({})
  await settleAll(clock)
  assert.deepEqual(w.labels('mail', 'f'), ['sec:now', 'sec:would-file'])
  w.setSettings(ON)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'f').group, 'rest')
  readIn(w, src, 'f', false)
  await settleAll(clock)
  assert.equal(w.placement('mail', 'f').group, 'now')
  assert.equal(chats('f'), 1)
})
