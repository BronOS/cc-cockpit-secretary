'use strict'
// The settings page's pure parts (settings/logic.js): what the page decides, without a browser.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../settings/logic.js')

test('refillModel: the first state and the page\'s own Save refill the model fields, a key\'s reply does not', () => {
  assert.equal(P.refillModel({ first: true, op: 'state', ownSave: false }), true)
  assert.equal(P.refillModel({ first: false, op: 'saved', ownSave: true }), true)
  // Set key / Clear key answer with op 'saved' too: a URL typed but not saved must survive them.
  assert.equal(P.refillModel({ first: false, op: 'saved', ownSave: false }), false)
  assert.equal(P.refillModel({ first: false, op: 'state', ownSave: true }), false)
  assert.equal(P.refillModel({ first: false, op: 'test', ownSave: false }), false)
})

test('testText: an error reply says so (Test is re-enabled for every reply)', () => {
  assert.equal(P.testText({ op: 'test', error: 'boom' }), 'Test failed: boom')
  assert.equal(P.testText({ op: 'test' }), 'Test failed: no answer.')
  assert.equal(P.testText({ test: { health: { state: 'down', reason: 'connection refused' } } }), 'Not ready: connection refused')
  assert.equal(P.testText({ test: { health: { state: 'ready' } } }), 'Ready.')
  assert.equal(P.testText({ test: { health: { state: 'ready' }, judge: { ok: true, group: 'fyi', summary: 'Lunch.' }, ms: 900 } }), 'Works (0.9 s): put a sample lunch invitation in "fyi": Lunch.')
  assert.equal(P.testText({ test: { health: { state: 'ready' }, judge: { ok: false, why: 'not JSON' } } }), 'Reachable, but the answer was not usable (not JSON).')
})

test('sendsToText: worked out from the URL as typed, before any Save or Test makes it live', () => {
  assert.equal(P.sendsToText({ selected: 'claude', url: 'http://127.0.0.1:8000/v1' }), 'Your items are sent to Anthropic.')
  assert.equal(P.sendsToText({ selected: 'other', url: ' http://127.0.0.1:8000/v1 ' }), 'Your items stay on this computer.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'http://localhost:11434/v1' }), 'Your items stay on this computer.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'http://[::1]:8000/v1' }), 'Your items stay on this computer.')
  // A URL typed and not saved: named at once (it used to say "Save to see where your items go").
  assert.equal(P.sendsToText({ selected: 'other', url: 'https://openrouter.ai/api/v1' }), 'Your items are sent to openrouter.ai.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'http://10.0.0.5:8000/v1' }), 'Your items are sent to 10.0.0.5:8000.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'http://127.0.0.1.evil.com/v1' }), 'Your items are sent to 127.0.0.1.evil.com.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'ftp://x' }), 'The URL is not an http(s) address.')
  assert.equal(P.sendsToText({ selected: 'other', url: '' }), 'Enter the server URL.')
  assert.equal(P.sendsToText({ selected: undefined, url: '' }), '')
})

test('sendsToHost names the host the backend\'s describe() names, for the same URL', () => {
  // The page's copy of baseUrl / isLoopback must not drift from the host's: run the real describe() on each URL.
  const { createModel } = require('../dist/lib/model.js')
  const urls = ['http://127.0.0.1:8000/v1', 'http://127.255.255.255/v1', 'http://128.0.0.1/v1', 'http://localhost/v1', 'http://LOCALHOST:1/v1',
    'http://[::1]:8000/v1', 'http://[0:0:0:0:0:0:0:1]/v1', 'https://openrouter.ai/api/v1/chat/completions', 'http://10.0.0.5:8000/v1',
    'http://127.0.0.1.evil.com/v1', 'http://user:pw@127.0.0.1/v1', 'http://0.0.0.0/v1', 'https://api.openai.com/v1/', 'http://127.1/v1']
  for (const url of urls) {
    const conf = { provider: 'other', url, model: 'm' }
    let m
    try {
      m = createModel(() => conf, {})
    } catch {
      m = null
    }
    const page = P.sendsToHost(url)
    const mine = P.baseUrl(url) ? (P.isLoopback(new URL(P.baseUrl(url)).hostname) ? null : new URL(P.baseUrl(url)).host) : undefined
    assert.equal(page, mine, url)
    if (m && typeof m.describe === 'function' && page !== undefined) assert.equal(page, m.describe().sendsTo, url)
  }
  const M = require('../dist/lib/model.js')
  for (const url of urls) assert.equal(P.baseUrl(url), M.baseUrl(url), `baseUrl ${url}`)
  for (const url of [...urls, '', '  ', 'ftp://x', 'not a url', 'http://h/v1?x=1', 'http://h/v1#f', 'https://k@h/v1']) assert.equal(P.urlProblem(url), M.urlProblem(url), `urlProblem ${url}`)
  for (const host of ['localhost', '::1', '[::1]', '127.0.0.1', '127.256.0.1', '127.1', '0:0:0:0:0:0:0:1', 'example.com']) assert.equal(P.isLoopback(host), M.isLoopback(host), `isLoopback ${host}`)
})

test('errorTarget: each op\'s error beside its control, the poll\'s at the top', () => {
  assert.equal(P.errorTarget('state'), 'error')
  assert.equal(P.errorTarget('saved'), 'modelResult')
  assert.equal(P.errorTarget('savedPolicy'), 'policyResult')
  // A server's Test answers on that server's own line (the row that asked), never at the top.
  assert.equal(P.errorTarget('test'), null)
  assert.equal(P.errorTarget('recheck'), 'corrResult')
  assert.equal(P.errorTarget('openCase'), 'corrResult')
  assert.equal(P.errorTarget('savedIns'), 'insResult')
  assert.equal(P.errorTarget('toString'), 'error')
  assert.equal(P.errorTarget(undefined), 'error')
})

test('dataKey: the same data gives the same key, a change a new one', () => {
  const a = [{ pluginId: 'bronos.gmail', label: 'Mail', act: true, sessions: false }]
  assert.equal(P.dataKey(a), P.dataKey(JSON.parse(JSON.stringify(a))))
  assert.notEqual(P.dataKey(a), P.dataKey([{ ...a[0], act: false }]))
  assert.equal(P.dataKey(undefined), P.dataKey(null))
})

test('insSync: text saved elsewhere replaces an untouched box, and is flagged over an edited one', () => {
  assert.equal(P.insSync({ saved: 'a', shown: 'a', edited: false }), 'same')
  assert.equal(P.insSync({ saved: 'a', shown: 'a', edited: true }), 'same')
  assert.equal(P.insSync({ saved: 'b', shown: 'a', edited: false }), 'redraw')
  assert.equal(P.insSync({ saved: 'b', shown: 'a', edited: true }), 'stale')
})

// ---- the restyle (batch c): times, the merged log, the Trial card, the corrections card ----------------------------
const UTC = { timeZone: 'UTC' }
const at = (s) => Date.parse(s)

test('groupName: the name as written, an unknown id or no map as it is', () => {
  const names = { fyi: 'FYI', now: 'Now' }
  assert.equal(P.groupName('fyi', names), 'FYI')
  assert.equal(P.groupName('rest', names), 'rest')
  assert.equal(P.groupName('fyi', undefined), 'fyi')
  assert.equal(P.groupName('toString', names), 'toString')
  assert.equal(P.testText({ test: { health: { state: 'ready' }, judge: { ok: true, group: 'fyi', summary: 'Lunch.' }, ms: 900 } }, names), 'Works (0.9 s): put a sample lunch invitation in "FYI": Lunch.')
})

test('shortTime: today, yesterday, this week, earlier, another year; the day is the local one', () => {
  const now = at('2026-12-10T12:00:00Z')
  assert.equal(P.shortTime(at('2026-12-10T09:02:00Z'), now, UTC), '09:02')
  assert.equal(P.shortTime(at('2026-12-09T18:40:00Z'), now, UTC), 'Yest 18:40')
  assert.equal(P.shortTime(at('2026-12-07T11:02:00Z'), now, UTC), 'Mon 11:02')
  assert.equal(P.shortTime(at('2026-12-01T08:00:00Z'), now, UTC), '1 Dec')
  assert.equal(P.shortTime(at('2025-12-08T08:00:00Z'), now, UTC), '8 Dec 2025')
  // 23:30 UTC on the 9th is already the 10th in Berlin: today there, yesterday in UTC.
  const late = at('2026-12-09T23:30:00Z')
  assert.equal(P.shortTime(late, now, UTC), 'Yest 23:30')
  assert.equal(P.shortTime(late, now, { timeZone: 'Europe/Berlin' }), '00:30')
  assert.equal(P.fullTime(at('2026-12-10T09:02:00Z'), UTC), 'Thu, 10 Dec 2026, 09:02')
  assert.notEqual(P.dayOf(at('2026-12-10T23:59:00Z'), UTC), P.dayOf(at('2026-12-11T00:01:00Z'), UTC), 'a new day changes the key')
})

test('logRows: would-do, sessions and done in one list, newest first, each action with its kind', () => {
  const rows = P.logRows(
    [
      { at: 300, title: 'CP-123 moved', group: 'fyi', groupName: 'FYI', would: ['markRead'], wouldLabels: ['Mark read'], refused: [], why: 'Automation notice.' },
      { at: 200, title: '@you CP-456 down', kind: 'session', playbook: 'night-incident', note: 'started in tab 4 (run r1, investigate)' },
      { at: 100, title: 'CP-77', group: 'fyi', groupName: 'FYI', would: ['autopilot:night-incident'], wouldLabels: ['Start night-incident'], refused: ['not allowed: mark read', 'cap reached'] },
      { at: 50, title: 'old host', group: 'filed', would: ['file'], refused: [] },
    ],
    [
      { at: 250, title: 'Promo', action: 'markRead', actionLabel: 'Mark read' },
      { at: 150, title: 'Shipped', action: 'file', actionLabel: 'File', undone: true },
      { at: 120, title: 'Odd', action: 'archiveIt' },
    ],
  )
  assert.deepEqual(rows.map((r) => r.at), [300, 250, 200, 150, 120, 100, 50])
  assert.deepEqual(rows[0], { at: 300, title: 'CP-123 moved', why: 'Automation notice.', group: 'FYI', acts: [{ text: 'Would mark read', kind: 'would' }] })
  assert.deepEqual(rows[1].acts, [{ text: 'Marked read', kind: 'done' }])
  assert.deepEqual(rows[2], { at: 200, title: '@you CP-456 down', why: 'started in tab 4 (run r1, investigate)', group: '', acts: [{ text: 'Started night-incident', kind: 'auto' }] })
  assert.deepEqual(rows[3].acts, [{ text: 'Filed, undone', kind: 'undone' }])
  assert.deepEqual(rows[4].acts, [{ text: 'archiveIt', kind: 'done' }], 'a label the page does not know is shown as it is')
  assert.deepEqual(rows[5].acts, [{ text: 'Would start night-incident', kind: 'auto' }, { text: 'Not allowed: mark read', kind: 'refused' }, { text: 'Cap reached', kind: 'cap' }])
  assert.deepEqual([rows[6].group, rows[6].acts], ['filed', [{ text: 'Would file', kind: 'would' }]], 'an older host: ids as they are')
  assert.deepEqual(P.logRows(undefined, [null, 7]), [])
  // A filing names where it goes, beside the keep group it waits in (QA V1).
  const filing = [{ at: 1, title: 'Digest', group: 'fyi', groupName: 'FYI', would: ['markRead', 'file'], wouldLabels: ['Mark read', 'File'], refused: [] }]
  assert.deepEqual(P.logRows(filing, [], { groupNames: { filed: 'Filed' }, special: 'filed' })[0].acts, [{ text: 'Would mark read', kind: 'would' }, { text: 'Would file to Filed', kind: 'would' }])
  assert.deepEqual(P.logRows(filing, [], { groupNames: {}, special: null })[0].acts[1], { text: 'Would file', kind: 'would' }, 'no special group: nothing to name')
})

test('heroStatus and heroToday: the Trial card\'s lines from engine.status()', () => {
  const d = { label: 'qwen-test' }
  assert.deepEqual(P.heroStatus({ model: { state: 'ready' }, medianMs: 900 }, d), { text: 'Ready. qwen-test answers in 0.9 s an item.', dot: 'ok' })
  assert.deepEqual(P.heroStatus({ model: { state: 'ready' }, medianMs: null }, d), { text: 'Ready. qwen-test.', dot: 'ok' })
  assert.deepEqual(P.heroStatus({ model: { state: 'down', reason: 'connection refused' } }, d), { text: 'qwen-test does not answer: connection refused', dot: 'down' })
  assert.deepEqual(P.heroStatus({ model: { state: 'misconfigured', reason: 'update Claude Code' } }, d), { text: 'qwen-test cannot be used: update Claude Code', dot: 'down' })
  assert.deepEqual(P.heroStatus({ model: { state: 'unknown', reason: '' } }, d), { text: 'qwen-test: not checked yet.', dot: 'idle' })
  assert.deepEqual(P.heroToday({ collected: true, today: { placed: 412, did: 0, would: 12 }, pending: 3, failed: 0 }), { text: 'Today: 412 sorted, 0 acted on, 12 it would have acted on, 3 waiting to be read.', waiting: false })
  assert.deepEqual(P.heroToday({ collected: false, today: { placed: 0, did: 0, would: 0 }, pending: 0, failed: 2 }), { text: 'Today: 0 sorted, 0 acted on, 0 it would have acted on, 2 with no usable answer.', waiting: true })
  assert.match(P.trialHelp(true), /^On: /)
  // The read rule's warning: only while it is on with no group named Rest.
  assert.equal(P.restWarning({ readRest: { on: false, rest: null } }), '')
  assert.equal(P.restWarning({ readRest: { on: true, rest: 'rest' } }), '')
  assert.equal(P.restWarning({}), '')
  assert.match(P.restWarning({ readRest: { on: true, rest: null } }), /no group is named Rest/)
  assert.match(P.trialHelp(false), /^Off: /)
})

test('corrSummary and caseHelp: the Saved corrections card', () => {
  const when = () => 'today 09:12'
  assert.equal(P.corrSummary({ count: 0 }, when), 'None saved yet. Press Wrong? on a row in Inbox to save one.')
  assert.equal(P.corrSummary({ count: 64, running: { done: 40, total: 192 } }, when), '64 saved. Re-checking: 40 of 192.')
  assert.equal(P.corrSummary({ count: 64, last: { at: 1, right: 61, counted: 64, flaky: 1 } }, when), '64 saved. Last re-check today 09:12: 61 of 64 still right, 1 gives a different answer from run to run.')
  assert.equal(P.corrSummary({ count: 64, last: { at: 1, right: 64, counted: 64, flaky: 0 } }, when), '64 saved. Last re-check today 09:12: 64 of 64 still right.')
  assert.equal(P.corrSummary({ count: 3, last: null }, when), '3 saved. Not re-checked yet.')
  assert.equal(P.caseHelp({ source: 'Mail', expected: 'today', expectedName: 'Today', notLabels: ['Mark read'] }), 'Mail · should be Today, not mark read')
  assert.equal(P.caseHelp({ source: 'Jira', expected: 'filed', expectedName: 'Filed', file: true, not: [] }, 'filed'), 'Jira · should be Filed')
  assert.equal(P.caseHelp({ source: 'Jira', expected: 'fyi', file: true, not: [] }, 'filed'), 'Jira · should be fyi, filed')
})

test('the page: every id index.js reaches is in index.html; logic.js loads first; no markup sink', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const dir = path.join(__dirname, '..', 'settings')
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
  const js = fs.readFileSync(path.join(dir, 'index.js'), 'utf8')
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((x) => x[1]))
  // A missing id throws inside onMessage, which can leave the page on "Loading…" for good.
  const used = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((x) => x[1]))
  for (const op of ['state', 'saved', 'savedPolicy', 'recheck', 'openCase', 'savedIns']) used.add(P.errorTarget(op))
  for (const m of js.matchAll(/(?:say|policy)\('([A-Za-z]+)'/g)) used.add(m[1])
  for (const id of used) assert.ok(ids.has(id), `#${id} is in index.html`)
  assert.deepEqual([...html.matchAll(/<script src="([^"]+)"/g)].map((x) => x[1]), ['/__sdk/panel.js', 'logic.js', 'index.js'])
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
})

test('sendsToText: a URL Save would refuse says why, in the host\'s words', () => {
  assert.equal(P.sendsToText({ selected: 'other', url: 'https://user:pw@api.example.com/v1' }), 'A URL with a user name, password, query or fragment is not saved: put the key in the API key field.')
  assert.equal(P.sendsToText({ selected: 'other', url: 'ftp://x' }), 'The URL is not an http(s) address.')
  assert.equal(P.sendsToText({ selected: 'other', url: '' }), 'Enter the server URL.')
})

test('keyLine: the key\'s server on its badge, and why it is not sent to the URL on screen', () => {
  const local = 'http://127.0.0.1:8000/v1'
  assert.deepEqual(P.keyLine({ keySet: false, keyServer: null, selected: 'other', url: local, savedUrl: local }), { badge: 'Not set', tone: 'grey', note: '' })
  assert.deepEqual(P.keyLine({ keySet: true, keyServer: 'http://127.0.0.1:8000', selected: 'other', url: local, savedUrl: local }), { badge: 'Set for 127.0.0.1:8000', tone: 'green', note: '' })
  // Another server typed and not saved: Set key would tie the key to the saved one.
  assert.deepEqual(P.keyLine({ keySet: true, keyServer: 'http://127.0.0.1:8000', selected: 'other', url: 'https://openrouter.ai/api/v1', savedUrl: local }),
    { badge: 'Set for 127.0.0.1:8000', tone: 'amber', note: 'This key is for 127.0.0.1:8000, so it is not sent to openrouter.ai. Save this URL, then set the key again.' })
  assert.equal(P.keyLine({ keySet: true, keyServer: 'http://127.0.0.1:8000', selected: 'other', url: 'https://openrouter.ai/api/v1', savedUrl: 'https://openrouter.ai/api/v1' }).note,
    'This key is for 127.0.0.1:8000, so it is not sent to openrouter.ai. Set the key again.')
  // A key from before keys were tied to a server.
  const old = P.keyLine({ keySet: true, keyServer: null, selected: 'other', url: local, savedUrl: local })
  assert.equal(old.badge, 'Set')
  assert.equal(old.tone, 'amber')
  assert.match(old.note, /before keys were tied to a server/)
  // Plain http to another machine: sent, with a warning.
  assert.deepEqual(P.keyLine({ keySet: true, keyServer: 'http://10.0.0.5:8000', selected: 'other', url: 'http://10.0.0.5:8000/v1', savedUrl: 'http://10.0.0.5:8000/v1' }),
    { badge: 'Set for 10.0.0.5:8000', tone: 'amber', note: 'This key is sent unencrypted over plain http to another machine: anyone on the network in between can read it. Use https if the server offers it.' })
  // Claude selected, or a URL not yet usable: the badge only.
  assert.deepEqual(P.keyLine({ keySet: true, keyServer: 'http://127.0.0.1:8000', selected: 'claude', url: 'https://x.example/v1', savedUrl: local }), { badge: 'Set for 127.0.0.1:8000', tone: 'green', note: '' })
  assert.deepEqual(P.keyLine({ keySet: true, keyServer: 'garbage', selected: 'other', url: 'nope', savedUrl: local }), { badge: 'Set', tone: 'green', note: '' })
})

test('versionText: who saved a version and why an old one is kept', () => {
  const now = new Date(2026, 11, 10, 12, 0).getTime()
  const at = new Date(2026, 11, 10, 9, 2).getTime()
  assert.deepEqual(P.versionText({ n: 4, at, by: 'page' }, now), { text: 'Version 4, 09:02', title: `${P.fullTime(at)}, saved on the page` })
  assert.deepEqual(P.versionText({ n: 5, at, by: 'cli' }, now), { text: 'Version 5, 09:02, by ccc', title: `${P.fullTime(at)}, saved by ccc` })
  assert.equal(P.versionText({ n: 1, at, by: 'page', kept: 'page' }, now).text, 'Version 1, 09:02 (kept: the last page save)')
  assert.equal(P.versionText({ n: 2, at, by: 'cli', kept: 'day' }, now).text, 'Version 2, 09:02, by ccc (kept: the last of its day)')
  // An older host sends neither field.
  assert.deepEqual(P.versionText({ n: 3, at }, now), { text: 'Version 3, 09:02', title: P.fullTime(at) })
})

test('testUnsaved: Test tried other values than the saved ones', () => {
  const saved = { provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'q', claudeModel: 'haiku', claudeEffort: 'low', firstRun: 'new' }
  assert.equal(P.testUnsaved({ ...saved }, saved), false)
  assert.equal(P.testUnsaved({ ...saved, url: ' http://127.0.0.1:8000/v1 ', firstRun: 'all' }, saved), false, 'spaces and First run do not count')
  assert.equal(P.testUnsaved({ ...saved, model: 'other' }, saved), true)
  assert.equal(P.testUnsaved({ ...saved, url: 'https://openrouter.ai/api/v1' }, saved), true)
  assert.equal(P.testUnsaved({ ...saved, provider: 'claude' }, saved), true)
  assert.equal(P.testUnsaved({ ...saved, provider: 'claude', claudeModel: 'opus' }, { ...saved, provider: 'claude' }), true)
  assert.equal(P.testUnsaved({ ...saved, provider: 'claude', url: 'x' }, { ...saved, provider: 'claude' }), false, 'Claude ignores the URL')
  assert.equal(P.testUnsaved(saved, null), false)
})

test('staleText: who changed the instructions, and whether this Save was refused for it', () => {
  assert.equal(P.staleText('page', false), 'Changed in another window since you opened it; the saved text is below. Save replaces it with yours.')
  assert.equal(P.staleText('cli', true), 'Changed with ccc since you opened it, so nothing was saved. The saved text is below: Save again to replace it with yours, or load it.')
  assert.match(P.staleText(undefined, true), /^Changed in another window/)
})

test('syncLevel: the next Save\'s base is always the newest version the page was given (review 1c should 2)', () => {
  const lv = { shown: 'A', seen: 4, stale: false, refused: false, draft: null }
  // The same text saved elsewhere (a new version, identical text): the base moves, so a later Save here is not refused.
  assert.deepEqual(P.syncLevel(lv, { saved: 'A', top: 5, mine: 'A' }), { ...lv, what: 'same', seen: 5 })
  assert.deepEqual(P.syncLevel({ ...lv, refused: true }, { saved: 'A', top: 5, mine: 'A edited' }), { ...lv, refused: true, what: 'same', seen: 5 })
  // New text, untouched here: the box shows it.
  assert.deepEqual(P.syncLevel({ ...lv, stale: true, refused: true }, { saved: 'B', top: 5, mine: 'A' }), { what: 'redraw', shown: 'B', seen: 5, stale: false, refused: false, draft: null })
  // New text, edited here: the banner shows it, the person's text stays.
  assert.deepEqual(P.syncLevel(lv, { saved: 'B', top: 5, mine: 'mine' }), { ...lv, what: 'stale', seen: 5, stale: true })
  // A level never shown takes the saved text.
  assert.deepEqual(P.syncLevel({ shown: null, seen: 0, stale: false, refused: false, draft: null }, { saved: 'P', top: 2, mine: null }), { what: 'redraw', shown: 'P', seen: 2, stale: false, refused: false, draft: null })
})

test('modelSync: the model fields against settings saved elsewhere (R7)', () => {
  assert.equal(P.modelSync({ base: 'a1', seen: 'a1', edited: true }), 'same')
  assert.equal(P.modelSync({ base: 'b2', seen: 'a1', edited: false }), 'redraw')
  assert.equal(P.modelSync({ base: 'b2', seen: 'a1', edited: true }), 'keep')
  // Unreadable then readable: null to a version is a change.
  assert.equal(P.modelSync({ base: 'a1', seen: null, edited: false }), 'redraw')
  assert.match(P.modelStaleText(false), /^Changed in another window since this page read it, so nothing was saved/)
  assert.match(P.modelStaleText(true), /^Your values are back/)
})

test('corrSummary: a re-check result from before a change elsewhere says so', () => {
  const when = () => '09:12'
  assert.equal(P.corrSummary({ count: 64, last: { at: 1, right: 61, counted: 64, flaky: 1, stale: true } }, when), '64 saved. Last re-check 09:12: 61 of 64 were right then; changed since; Re-check.')
  assert.match(P.corrSummary({ count: 64, last: { at: 1, right: 61, counted: 64, flaky: 0, stale: false } }, when), /still right\.$/)
})

test('servers: the default name is the host\'s displayName, for the same entry', () => {
  const { displayName, configOf } = require('../dist/lib/model.js')
  const entries = [{ type: 'claude' }, { type: 'other', url: 'http://127.0.0.1:8000/v1' }, { type: 'other', url: 'https://openrouter.ai/api/v1/' }, { type: 'other', url: 'ftp://x' }, { type: 'other', url: 'http://[::1]:8000/v1' }]
  for (const e of entries) {
    const host = displayName(configOf({ servers: [{ ...e, id: 'sa' }] }).servers[0])
    assert.equal(P.defaultName(e), host, JSON.stringify(e))
  }
  assert.equal(P.defaultName({ type: 'other', url: 'ftp://x' }), 'Other server')
  assert.equal(P.defaultName({ type: 'claude', name: 'Mine' }), 'Claude', 'the default, not the name typed')
})

test('servers: Test on a row says "not saved" when its fields differ from its saved twin, or it has none', () => {
  const saved = [{ id: 'sa', type: 'other', name: 'Mac', url: 'http://h/v1', model: 'm', claudeModel: 'haiku', claudeEffort: 'low' }]
  assert.equal(P.entryUnsaved({ ...saved[0], name: 'Renamed' }, saved), false)
  assert.equal(P.entryUnsaved({ ...saved[0], url: ' http://h/v1 ' }, saved), false)
  assert.equal(P.entryUnsaved({ ...saved[0], model: 'n' }, saved), true)
  assert.equal(P.entryUnsaved({ ...saved[0], type: 'claude' }, saved), true)
  assert.equal(P.entryUnsaved({ type: 'other', url: 'http://h/v1', model: 'm' }, saved), true, 'a new row')
})

test('servers: the key line is per row: one row\'s plain-http warning or wrong server never shows on another', () => {
  const vm = { keySet: true, keyServer: 'http://192.168.1.10:8000', selected: 'other', url: 'http://192.168.1.10:8000/v1', savedUrl: 'http://192.168.1.10:8000/v1' }
  const cloud = { keySet: true, keyServer: 'https://openrouter.ai', selected: 'other', url: 'https://openrouter.ai/api/v1', savedUrl: 'https://openrouter.ai/api/v1' }
  assert.match(P.keyLine(vm).note, /unencrypted over plain http/)
  assert.deepEqual([P.keyLine(cloud).tone, P.keyLine(cloud).note], ['green', ''])
  assert.equal(P.keyLine({ keySet: false }).badge, 'Not set')
})

// ---- The Model card's server list (settings/index.js renderServers, showNow)
const hm = (h, m) => new Date(2026, 11, 11, h, m).getTime()
const NOW = hm(10, 0)
const sv = (name, state, failed) => ({ id: name, type: 'other', name, label: 'q', sendsTo: null, state, ...(failed ? { failed } : {}) })

test('servers: a closed entry\'s summary is its model and where items go, from the fields as typed', () => {
  assert.equal(P.entrySummary({ type: 'other', url: 'http://192.168.64.5:8000/v1', model: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M' }), 'Qwen4-35B-A3B-GGUF:UD-Q4_K_M, sent to 192.168.64.5:8000')
  assert.equal(P.entrySummary({ type: 'other', url: ' http://127.0.0.1:8000/v1 ', model: 'qwen' }), 'qwen, on this computer')
  assert.equal(P.entrySummary({ type: 'other', url: 'http://127.0.0.1:8000/v1', model: '' }), 'No model name yet, on this computer')
  assert.equal(P.entrySummary({ type: 'other', url: '', model: 'q' }), 'No URL yet')
  assert.equal(P.entrySummary({ type: 'other', url: 'ftp://x', model: 'q' }), 'The URL is not usable yet')
  assert.equal(P.entrySummary({ type: 'claude', claudeModel: 'haiku', claudeEffort: 'low', url: 'http://x/v1' }), 'haiku, low effort, sent to Anthropic')
})

test('servers: the badge says In use or what failed, nothing for a server on standby or a new row', () => {
  assert.deepEqual(P.serverBadge(sv('a', 'inUse')), { text: 'In use', tone: 'green' })
  assert.deepEqual(P.serverBadge(sv('a', 'failed', { kind: 'unreachable' })), { text: 'Not reachable', tone: 'amber' })
  assert.deepEqual(P.serverBadge(sv('a', 'failed', { kind: 'auth' })), { text: 'Wrong key', tone: 'amber' })
  assert.deepEqual(P.serverBadge(sv('a', 'failed', { kind: 'something new' })), { text: 'Not working', tone: 'amber' })
  assert.equal(P.serverBadge(sv('a', 'standby')), null)
  assert.equal(P.serverBadge(null), null)
})

test('servers: a failed server\'s warning in the host\'s words, with its since-time and what Secretary does meanwhile', () => {
  const opts = {}
  const down = sv('omarchy VM', 'failed', { kind: 'unreachable', reason: 'the server could not be reached', since: hm(9, 40), checkAt: NOW + 40000 })
  assert.equal(P.serverWarn(down, { now: NOW, host: '192.168.64.5:8000', inUse: 'Mac (local)', above: true, opts }),
    'Not reachable since 09:40: nothing answered at 192.168.64.5:8000. Secretary tries it again every minute and goes back to it as soon as it answers.')
  // On this computer: ask whether the server runs; below the one in use, no "goes back to it".
  assert.equal(P.serverWarn(down, { now: NOW, host: '127.0.0.1:8000', loopback: true, inUse: 'Claude', above: false }),
    'Not reachable since 09:40: nothing answered at 127.0.0.1:8000. Is the server running on this computer? Secretary tries it again every minute.')
  const key = sv('omarchy VM', 'failed', { kind: 'auth', reason: 'the server refused the API key (401)', since: hm(9, 40), checkAt: NOW + 30000 })
  assert.equal(P.serverWarn(key, { now: NOW, host: '192.168.64.5:8000', inUse: 'Mac (local)', above: true }),
    'The server refused the API key (401) at 09:40. Paste the right key below and press Set key. Secretary uses Mac (local) meanwhile and tries this server again every minute.')
  // A next try further off than two minutes (the host backs off a flapping server) is named by its time.
  const flap = sv('x', 'failed', { kind: 'server', reason: 'the server answered 503', since: hm(9, 40), checkAt: hm(10, 8) })
  assert.equal(P.serverWarn(flap, { now: NOW }), 'Answering with errors since 09:40: the server answered 503. Secretary tries it again at 10:08.')
  const claude = { ...sv('Claude', 'failed', { kind: 'unavailable', reason: 'Claude reported an error (a plan limit or signed out?)', since: hm(10, 5) }), type: 'claude' }
  assert.equal(P.serverWarn(claude, { now: NOW }), 'Not available since 10:05: Claude reported an error (a plan limit or signed out?). Secretary tries it again every minute.')
  assert.equal(P.serverWarn(sv('x', 'failed', { kind: 'timeout', reason: 'did not answer in time', since: hm(9, 40) }), { now: NOW }), 'Not answering in time since 09:40. Secretary tries it again every minute.')
  // A setup problem waits for the person: no retry promised.
  assert.equal(P.serverWarn(sv('x', 'failed', { kind: 'setup', reason: 'no model name set', since: hm(9, 40) }), { now: NOW }), 'Not set up: no model name set.')
  assert.equal(P.serverWarn(sv('x', 'inUse'), { now: NOW }), '')
  assert.equal(P.serverWarn(sv('x', 'standby'), { now: NOW }), '')
})

test('servers: the top line names the server in use and what is wrong with the others', () => {
  const ready = { model: { state: 'ready' } }
  assert.deepEqual(P.modelNow({ servers: [sv('omarchy VM', 'inUse'), sv('Mac (local)', 'standby'), sv('Claude', 'standby')], status: ready, now: NOW }),
    { dot: 'ok', who: 'Using omarchy VM.', why: 'If it stops working, Secretary moves on to Mac (local) at once, then to Claude.' })
  assert.deepEqual(P.modelNow({ servers: [sv('omarchy VM', 'failed', { kind: 'unreachable', since: hm(9, 40) }), sv('Mac (local)', 'inUse'), sv('Claude', 'standby')], status: ready, now: NOW }),
    { dot: 'amber', who: 'Using Mac (local).', why: 'omarchy VM not reachable since 09:40.' })
  assert.equal(P.modelNow({ servers: [sv('omarchy VM', 'failed', { kind: 'auth', since: hm(9, 40) }), sv('Mac (local)', 'inUse')], status: ready, now: NOW }).why, 'omarchy VM has refused the API key since 09:40.')
  // Every server failed and the engine says the model is down: nothing works.
  const all = [sv('a', 'failed', { kind: 'unreachable', since: hm(9, 40) }), sv('b', 'failed', { kind: 'unreachable', since: hm(10, 5) }), sv('c', 'failed', { kind: 'unavailable', since: hm(10, 5) })]
  assert.deepEqual(P.modelNow({ servers: all, status: { model: { state: 'down' } }, now: NOW }),
    { dot: 'down', who: 'No server works.', why: 'New items wait as "Not judged yet" and are read as soon as one of the three answers.' })
  // Every server failed but the engine is not down (a timeout, an item's 4xx): the next item tries them again.
  assert.deepEqual(P.modelNow({ servers: all.slice(0, 2), status: ready, now: NOW }),
    { dot: 'amber', who: 'Trying a again.', why: 'a not reachable since 09:40; b not reachable since 10:05.' })
  // Another window's list, not run here yet: every server on standby.
  assert.equal(P.modelNow({ servers: [sv('a', 'standby'), sv('b', 'standby')], status: ready, now: NOW }).who, 'Trying a first.')
  assert.deepEqual(P.modelNow({ servers: [sv('a', 'standby'), sv('b', 'inUse')], status: ready, now: NOW }), { dot: 'ok', who: 'Using b.', why: '' })
  assert.equal(P.modelNow({ servers: [], status: ready, now: NOW }).who, '')
})

test('servers: a refused key is red on its own row; the plain-http note stays', () => {
  const vm = { keySet: true, keyServer: 'http://192.168.64.5:8000', selected: 'other', url: 'http://192.168.64.5:8000/v1', savedUrl: 'http://192.168.64.5:8000/v1' }
  assert.deepEqual(P.keyLine({ ...vm, refused: true }), { badge: 'Refused by 192.168.64.5:8000', tone: 'red', note: P.keyLine(vm).note })
  assert.deepEqual(P.keyLine({ keySet: false, refused: true }), { badge: 'Not set', tone: 'grey', note: '' })
})

test('servers: a move is said once, and Save says the order it saved', () => {
  assert.equal(P.moveText('omarchy VM', 2, 3), 'omarchy VM moved to 2 of 3.')
  assert.equal(P.savedServersText(['omarchy VM', 'Mac (local)', 'Claude']), 'Saved. Secretary tries omarchy VM, then Mac (local), then Claude.')
  assert.equal(P.savedServersText(['Mac']), 'Saved.')
})

test('servers: Set key sends the row\'s saved URL, never the field being typed; an unsaved row sends nothing', () => {
  const saved = { id: 'sa', type: 'other', name: 'VM', url: 'http://192.168.64.5:8000/v1', model: 'q' }
  // The URL sent is the saved twin's, as stored (not trimmed or rebuilt from the field).
  assert.deepEqual(P.keyTarget({ ...saved, url: ' http://192.168.64.5:8000/v1 ' }, saved), { url: 'http://192.168.64.5:8000/v1' })
  assert.deepEqual(P.keyTarget({ ...saved, name: 'Renamed', model: 'other' }, saved), { url: saved.url }, 'a name or model edit keeps the server')
  // The URL field edited: the key would be tied to the saved server, not the one typed, so nothing is sent.
  assert.match(P.keyTarget({ ...saved, url: 'https://openrouter.ai/api/v1' }, saved).why, /^Save model first: the key goes with the saved URL/)
  assert.equal(P.keyTarget({ ...saved, url: 'https://openrouter.ai/api/v1' }, saved).url, undefined)
  // A new row (no id), or a twin that is not this row's.
  assert.match(P.keyTarget({ type: 'other', url: saved.url }, saved).why, /^Save model first: a key is tied to a saved server/)
  assert.match(P.keyTarget({ ...saved, id: 'sb' }, saved).why, /^Save model first/)
  assert.match(P.keyTarget(saved, null).why, /^Save model first/)
})

test('takeAnswer: a `saved` answer is paired by what the host echoes, not by order', () => {
  const asks = () => [{ what: 'setKey', id: 'sb' }, { what: 'save' }, { what: 'clearKey', id: 'sa' }]
  // Save model finishes before the Set key sent first: the Save's answer is the Save's, and the key's stays in flight.
  let a = asks()
  assert.deepEqual(P.takeAnswer(a, { op: 'saved', req: 'saveModel' }), { what: 'save' })
  assert.deepEqual(a.map((x) => x.what), ['setKey', 'clearKey'])
  assert.deepEqual(P.takeAnswer(a, { op: 'saved', req: 'clearKey', id: 'sa', error: 'Keychain down' }), { what: 'clearKey', id: 'sa' })
  assert.deepEqual(P.takeAnswer(a, { op: 'saved', req: 'setKey', id: 'sb' }), { what: 'setKey', id: 'sb' })
  assert.equal(a.length, 0)
  // Two key asks: the server named.
  a = [{ what: 'setKey', id: 'sa' }, { what: 'setKey', id: 'sb' }]
  assert.deepEqual(P.takeAnswer(a, { op: 'saved', req: 'setKey', id: 'sb' }), { what: 'setKey', id: 'sb' })
  // Nothing in flight (reloaded since): the answer's own words; an older host with no echo: the oldest.
  assert.deepEqual(P.takeAnswer([], { op: 'saved', req: 'clearKey', id: 'sa' }), { what: 'clearKey', id: 'sa' })
  assert.deepEqual(P.takeAnswer([], { op: 'saved' }), { what: 'save' })
  a = asks()
  assert.deepEqual(P.takeAnswer(a, { op: 'saved' }), { what: 'setKey', id: 'sb' })
})

test('the page pairs answers with takeAnswer and the Test row by id; Clear key sends the saved URL', () => {
  const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'settings', 'index.js'), 'utf8')
  assert.match(js, /P\.takeAnswer\(savedAsks, m\)/)
  assert.doesNotMatch(js, /savedAsks\.shift\(\)/)
  assert.match(js, /send\(\{ op: 'clearKey', id: li\.dataset\.id, url: t\.url \}\)/)
  assert.match(js, /\(m\.id \|\| null\) === testing\.id/)
})

test('drawnTwin / clearTarget: the key buttons send the URL the rows were drawn from, not a later poll\'s', () => {
  // Drawn with sa at the Mac; a poll then carries another window's VM URL for sa while the person's edits keep the rows.
  const drawn = [{ id: 'sa', url: 'http://127.0.0.1:8000/v1' }]
  const polled = [{ id: 'sa', url: 'http://192.168.1.10:8000/v1' }]
  assert.deepEqual(P.clearTarget(P.drawnTwin(drawn, 'sa')), { url: 'http://127.0.0.1:8000/v1' })
  assert.deepEqual(P.keyTarget({ id: 'sa', url: 'http://127.0.0.1:8000/v1' }, P.drawnTwin(drawn, 'sa')), { url: 'http://127.0.0.1:8000/v1' })
  assert.notDeepEqual(P.clearTarget(P.drawnTwin(drawn, 'sa')), P.clearTarget(P.drawnTwin(polled, 'sa')))
  // A row the drawn list does not have (new, or unknown id): nothing to act on.
  assert.match(P.clearTarget(P.drawnTwin(drawn, 'sb')).why, /Save model first/)
  assert.match(P.clearTarget(P.drawnTwin(drawn, undefined)).why, /Save model first/)
  // The page: both buttons read the drawn list, which only fillModel sets (a poll that does not redraw leaves it).
  const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'settings', 'index.js'), 'utf8')
  assert.equal([...js.matchAll(/P\.drawnTwin\(drawnServers, li\.dataset\.id\)/g)].length, 2)
  assert.equal([...js.matchAll(/^\s+drawnServers = /gm)].length, 1, 'set in one place')
  const fill = js.slice(js.indexOf('function fillModel('), js.indexOf('function renderServers('))
  assert.match(fill, /drawnServers = /)
  assert.doesNotMatch(js, /keyTarget\(fields\(li\), savedOf\(li\)\)/)
})
