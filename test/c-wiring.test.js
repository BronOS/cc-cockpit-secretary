'use strict'
// Task C through the plugin's own wiring: Wrong? saves a case, a Save re-checks the cases once, ccc secretary eval,
// eval status and case, the Saved corrections card, Improve with Claude.

const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, fakeSource, fakeClock, fakeServer, item, chatAnswer, verdict, turns, until, cleanup } = require('./helpers')
const { promptOf } = require('../dist/lib/improve')
const { DEFAULT_TEXT } = require('../dist/lib/instructions')

afterEach(cleanup)
const T = { timeout: 15000 }
const MIN = 60000

/** The model's answer by the item's title: "Title a" and "Title b" are today, anything else fyi. */
const byTitle = (body) => chatAnswer(verdict({ group: /Title: Title [ab]\n/.test(body.messages[1].content) ? 'today' : 'fyi', keep: 'fyi', actions: [] }))

async function setup(o = {}) {
  const clock = fakeClock()
  const src = fakeSource('mail', ['a', 'b', 'c'].map((id, i) => item(id, 'r1', clock.now() - (i + 1) * MIN)), o.sourceOpts)
  const server = fakeServer()
  // Live judging first answers fyi for everything (so each row can be corrected); replays answer by title.
  server.chat = () => chatAnswer(verdict({ group: 'fyi', keep: 'fyi', actions: [] }))
  const opened = []
  const sessions = { open: async (x) => (opened.push(x), { tabId: `t${opened.length}` }) }
  const w = makeWindow({ clock, sources: [src], server, sessions })
  await w.collect()
  for (let i = 0; i < 5; i++) await clock.advance(3000)
  const svc = w.ctx.provided['inbox-placement']
  return { clock, src, server, w, svc, opened }
}
const wrong = (x, id, data) => x.svc.rowAction({ source: 'mail', id, rev: 'r1' }, 'wrong', data)
async function settle(x) {
  for (let i = 0; i < 20; i++) await x.clock.advance(2500)
}

test('Wrong? saves a case; a Save re-checks every case once and the result reads "N of M still right"', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await wrong(x, 'b', { group: 'today' })
  await wrong(x, 'c', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 3, 'three cases saved')
  const live = x.server.chats.length
  x.server.chat = byTitle
  const set = await x.w.run(['instructions', 'set', '-'], { stdin: DEFAULT_TEXT + '\n# Notes\nmore\n' })
  assert.equal(set.code, 0, set.stderr)
  await settle(x)
  // Corrected revs are never re-judged live: every request after the Save is a replay of a case.
  assert.equal(x.server.chats.length - live, 3)
  for (const id of ['a', 'b', 'c']) assert.equal(x.w.placement('mail', id).group, 'today', 'a replay changes no row')
  const st = await x.w.run(['eval', 'status'])
  assert.match(st.stdout, /Saved corrections: 3/)
  assert.match(st.stdout, /one run: 2 of 3 still right; wrong: c[0-9]{8}-[0-9a-f]{8}/)
  const card = (await x.w.sec.status()) && x.w.ctx.openPage('app')
  card.send({ op: 'state' })
  await until(() => card.posted.length === 1, 'state')
  const c = card.posted[0].state.corrections
  assert.deepEqual({ count: c.count, right: c.last.right, counted: c.last.counted, wrong: c.last.wrong, turns: c.turns }, { count: 3, right: 2, counted: 3, wrong: 1, turns: null })
  assert.deepEqual(c.wrong.map((r) => [r.title, r.expected, r.expectedName, r.not, r.notLabels]), [['Title c', 'today', 'Today', [], []]])
})

test('a case whose item cannot be read is partial, replayed and listed', T, async () => {
  const x = await setup()
  // Judged from the full item; by the time of Wrong? the source no longer gives it.
  x.src.content = async () => null
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  const id = x.w.sec.cases.ids()[0]
  assert.equal(x.w.sec.cases.read(id).partial, 'the full item could not be read')
  x.server.chat = byTitle
  assert.match((await x.w.run(['eval'])).stdout, /started: one run/)
  await settle(x)
  assert.match((await x.w.run(['eval', 'status'])).stdout, /1 of 1 still right; 1 partial/)
})

test('ccc secretary eval, eval --draft and case; refused from an Autopilot run tab', T, async () => {
  const x = await setup()
  assert.match((await x.w.run(['eval'])).stderr, /not started: there are no saved corrections yet/)
  await wrong(x, 'a', { group: 'today', note: 'my manager' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  const id = x.w.sec.cases.ids()[0]
  const c = await x.w.run(['case', id])
  assert.equal(c.code, 0, c.stderr)
  assert.match(c.stdout, /Secretary decided: group fyi, actions \[\]\nYou expected: group today\nYour note: my manager/)
  const tag = /the item is between <(item-[0-9a-f]+)>/.exec(c.stdout)[1]
  assert.match(c.stdout, new RegExp(`<${tag}>\\nTitle: Title a[\\s\\S]*Full text of a[\\s\\S]*</${tag}>`))
  assert.match((await x.w.run(['case', '../etc'])).stderr, /usage/)
  assert.match((await x.w.run(['case', 'c20200101-00000000'])).stderr, /no such saved correction/)
  assert.match((await x.w.run(['eval', '--draft', '-'], { stdin: '# Groups\n- 9 lives: x' })).stderr, /the draft cannot be read/)
  x.server.chat = byTitle
  const d = await x.w.run(['eval', '--runs', '3', '--draft', '-'], { stdin: DEFAULT_TEXT.replace('- Today:', '- Later: Later.\n- Today:') })
  assert.match(d.stdout, /three runs of the saved corrections against a draft of the global text/)
  await settle(x)
  const st = (await x.w.run(['eval', 'status'])).stdout
  assert.match(st, /Last: never re-checked/)
  assert.match(st, /Last draft: .*three runs: 1 of 1 still right/)
  assert.match((await x.w.run(['eval', '--runs', '2'])).stderr, /usage/)
  x.w.sec.store // run tabs: the project's run records name the tab
  await x.w.ctx.storage.set('runs', [{ source: 'mail', itemId: 'a', tabId: 'tab-run', sessionId: 's' }])
  assert.match((await x.w.run(['eval'], { tabId: 'tab-run' })).stderr, /may not start a re-check/)
  assert.match((await x.w.run(['case', id], { tabId: 'tab-run' })).stderr, /may not read the saved corrections/)
  assert.equal((await x.w.run(['eval', 'status'], { tabId: 'tab-run' })).code, 0, 'status is counts and ids only')
})

test('every command the Improve tab is told to run is one ccc secretary knows', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  const id = x.w.sec.cases.ids()[0]
  const cmds = [...promptOf(id).matchAll(/\`ccc secretary ([^\`]+)\`/g)].map((m) => m[1])
  assert.deepEqual(cmds.map((c) => c.split(' ').slice(0, 2).join(' ')), [`case ${id}`, 'instructions get', 'eval --runs', 'eval status', 'instructions set'])
  for (const cmd of cmds) {
    const argv = cmd.replace(/ < .*$/, '').replace('[--global|--project]', '--global').split(' ')
    const r = await x.w.run(argv, { stdin: DEFAULT_TEXT })
    assert.equal(r.code, 0, `${cmd}: ${r.stderr}`)
  }
})

test('Improve with Claude: one focused Claude tab on the saved case; Re-check and Open on the card', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today', improve: true })
  await until(() => x.opened.length === 1, 'a tab opened')
  const id = x.w.sec.cases.ids()[0]
  assert.equal(x.opened[0].focus, true, 'the person is put in front of the tab that may save')
  assert.match(x.opened[0].prompt, new RegExp(`case ${id}`))
  assert.doesNotMatch(x.opened[0].prompt, /Title a|Full text/)
  const page = x.w.ctx.openPage('app')
  page.send({ op: 'recheck' })
  await until(() => page.posted.length === 1, 'recheck')
  assert.deepEqual(page.posted[0].result, { started: true, runs: 3 })
  await settle(x)
  page.send({ op: 'openCase', id })
  await until(() => page.posted.length === 2, 'open')
  assert.equal(page.posted[1].error, undefined)
  assert.deepEqual(x.src.acts, [{ id: 'a', action: 'open' }])
  page.send({ op: 'openCase', id: 'c20200101-00000000' })
  await until(() => page.posted.length === 3, 'unknown')
  assert.equal(page.posted[2].error, 'no such saved correction')
  await turns(10)
})

test('the watch asks Jira nothing before Inbox collects this window', T, async () => {
  const { fakeJira } = require('./c-helpers')
  const clock = fakeClock()
  const jira = fakeJira({ 'CP-5': {} })
  const src = fakeSource('mail', [item('m1', 'r1', clock.now() - MIN, { title: 'About CP-5' })])
  const w = makeWindow({ clock, sources: [src], server: fakeServer(), used: { jira } })
  await w.sec.ready
  await w.sec.watch.tick()
  assert.equal(jira.calls.length, 0)
  await w.collect()
  await clock.advance(3000)
  const before = jira.calls.length
  await w.sec.watch.tick()
  assert.ok(jira.calls.slice(before).includes('issue:CP-5'))
})

test('a re-check does not wait for an item waiting out its retry', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  // Item c's answers never validate from now on: it waits 1, 5 and 30 minutes between tries.
  x.server.chat = (body) => (/Title: Title c\n/.test(body.messages[1].content) ? chatAnswer('not a verdict') : byTitle(body))
  const set = await x.w.run(['instructions', 'set', '-'], { stdin: DEFAULT_TEXT + '\n# Notes\nmore\n' })
  assert.equal(set.code, 0, set.stderr)
  await settle(x)
  assert.ok(x.w.sec.engine.status().queue >= 1, 'c still queued for its retry')
  assert.match((await x.w.run(['eval', 'status'])).stdout, /one run: 1 of 1 still right/)
})

test('a Save in another window does not re-check here: the last result reads as stale until a re-check', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  x.server.chat = byTitle
  assert.equal((await x.w.run(['eval'])).code, 0)
  await settle(x)
  assert.match((await x.w.run(['eval', 'status'])).stdout, /one run: 1 of 1 still right/)
  assert.doesNotMatch((await x.w.run(['eval', 'status'])).stdout, /changed since/)
  const lastAt = (await x.w.sec.evals.status()).last.at
  await x.clock.advance(1000)
  // Another window saved the global text: this one reads it at its refresh, and does not spend a re-check on it.
  x.w.appStorage.map.set('ins', { text: DEFAULT_TEXT + '\n# Notes\nfrom another window\n', at: x.clock.now() })
  await x.w.sec.refresh()
  await settle(x)
  assert.equal((await x.w.sec.evals.status()).running, null)
  assert.equal((await x.w.sec.evals.status()).last.at, lastAt, 'no re-check ran here')
  assert.match((await x.w.run(['eval', 'status'])).stdout, /changed since/)
  // This window's own Save re-checks.
  assert.equal((await x.w.run(['instructions', 'set', '-', '--global'], { stdin: DEFAULT_TEXT + '\n# Notes\nfrom here\n' })).code, 0)
  await settle(x)
  assert.doesNotMatch((await x.w.run(['eval', 'status'])).stdout, /changed since/)
})

test('a model Save on the page re-checks here; another window\'s change stops a re-check running here', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  x.server.chat = byTitle
  const page = x.w.ctx.openPage('app')
  page.send({ op: 'state' })
  await until(() => page.posted.length === 1, 'state')
  page.send({ op: 'saveModel', base: page.posted[0].state.configBase, config: { model: 'another-model' } })
  await until(() => page.posted.length === 2, 'saved')
  await settle(x)
  const st = await x.w.sec.evals.status()
  assert.ok(st.last, 'the model Save re-checked')
  assert.equal(st.stale, false)
  // A Re-check waits behind live work; meanwhile another window saves the global text: it stops here.
  let busy = true
  const idle = x.w.sec.engine.status
  x.w.sec.engine.status = () => ({ ...idle(), due: busy ? 1 : idle().due })
  assert.equal((await x.w.run(['eval', '--runs', '3'])).code, 0)
  assert.ok((await x.w.sec.evals.status()).running)
  x.w.appStorage.map.set('ins', { text: DEFAULT_TEXT + '\n# Notes\nfrom another window\n', at: x.clock.now() })
  await x.w.sec.refresh()
  const before = x.server.chats.length
  busy = false
  await settle(x)
  // Only the live re-judges of the two rows the person did not correct: none of the stopped re-check's three replays.
  assert.equal(x.server.chats.length - before, 2)
  assert.equal((await x.w.sec.evals.status()).running, null)
  assert.equal(await x.w.sec.evals.wait(), null, 'cancelled, nothing written')
})

test('a refresh that started before a Save does not cancel that Save\'s re-check', T, async () => {
  const x = await setup()
  await wrong(x, 'a', { group: 'today' })
  await until(() => x.w.sec.cases.count() === 1, 'saved')
  x.server.chat = byTitle
  // A minute's refresh reads the old state, then waits on the model settings' read.
  let release
  const gate = new Promise((r) => (release = r))
  const get = x.w.appStorage.get.bind(x.w.appStorage)
  let hold = true
  x.w.appStorage.get = async (k) => {
    if (k === 'model' && hold) {
      hold = false
      await gate
    }
    return get(k)
  }
  const tick = x.w.sec.refresh()
  await turns(10)
  const saving = x.w.run(['instructions', 'set', '-', '--global'], { stdin: DEFAULT_TEXT + '\n# Notes\nfrom here\n' })
  await turns(20)
  release()
  await tick
  assert.equal((await saving).code, 0)
  await settle(x)
  const st = await x.w.sec.evals.status()
  assert.ok(st.last, 'the Save re-checked')
  assert.equal(st.stale, false)
})
