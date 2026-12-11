'use strict'
// The list of model servers (model.js createModel): order, failover, warning state, re-checks, keys per server, the
// migration from 0.1.2's single config and the connectionId.
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { createModel, configOf, storedOf, serversFrom, keyNames, legacyKeyOf, MIGRATED_ID, MAX_SERVERS, NAME_MAX, RECHECK_MS } = require('../dist/lib/model')
const { fakeClaude, fakeServer, fakeClock, chatAnswer, verdict, tempDir, until, cleanup } = require('./helpers')

afterEach(cleanup)
const req = { system: 'SYS', user: 'USER TEXT', schema: { type: 'object' } }

const A = { id: 'sa', type: 'other', name: 'Mac', url: 'http://127.0.0.1:8000/v1', model: 'qwen' }
const B = { id: 'sb', type: 'other', name: 'VM', url: 'http://192.168.1.10:8000/v1', model: 'qwen' }
const C = { id: 'sc', type: 'claude', name: '', claudeModel: 'haiku', claudeEffort: 'low' }

/** Two fake servers behind one fetch, by host: `a` at 127.0.0.1:8000, `b` at 192.168.1.10:8000. */
function twoServers() {
  const a = fakeServer()
  const b = fakeServer()
  const byHost = { '127.0.0.1:8000': a, '192.168.1.10:8000': b }
  const fetch = (url, init) => {
    const s = byHost[new URL(url).host]
    if (!s) throw new Error(`no fake server at ${url}`)
    return s.fetch(url, init)
  }
  return { a, b, fetch }
}

function list(servers, o = {}) {
  const net = o.net || twoServers()
  const clock = o.clock || fakeClock()
  const cl = o.claude || fakeClaude()
  const cfg = { connectionId: 'conn-1', servers, firstRun: 'new' }
  const m = createModel(o.cfg || (() => cfg), { fetch: net.fetch, exec: cl.exec, secrets: o.secrets, clock, dataDir: tempDir(), fresh: o.fresh, changed: o.changed })
  return { m, net, clock, cl, cfg }
}
const byId = (m, id) => m.servers().find((s) => s.id === id)
/** A server's key secret as stored: the key and its origin in one value. */
const kv = (key, origin) => JSON.stringify({ key, origin })

test('order: the first server answers while it works; the second is never asked', T, async () => {
  const { m, net } = list([A, B])
  for (let i = 0; i < 3; i++) assert.equal((await m.judge(req)).server, 'sa')
  assert.equal(net.b.calls.length, 0)
  assert.deepEqual(m.servers().map((s) => s.state), ['inUse', 'standby'])
})

test('failover on each failure kind: the request goes to the next at once and the failed one is warned', T, async () => {
  const cases = [
    { kind: 'unreachable', set: (a) => (a.chat = () => ({ network: true })) },
    { kind: 'server', set: (a) => (a.chat = () => ({ status: 503, json: {} })), reason: /answered 503/ },
    { kind: 'server', set: (a) => (a.chat = () => ({ status: 429, json: {} })), reason: /answered 429/ },
    { kind: 'auth', set: (a) => (a.chat = () => ({ status: 401, json: {} })), reason: /refused the API key \(401\)/ },
    { kind: 'http', set: (a) => (a.chat = () => ({ status: 404, json: {} })), reason: /refused the request \(404\)/ },
    { kind: 'timeout', set: (a) => (a.chat = () => ({ hang: true })), timeoutMs: 1000 },
  ]
  for (const c of cases) {
    const { m, net, clock } = list([A, B])
    c.set(net.a)
    const t0 = clock.now()
    const p = m.judge({ ...req, ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) })
    if (c.timeoutMs) {
      await new Promise((r) => setImmediate(r))
      await clock.advance(c.timeoutMs + 10)
    }
    const r = await p
    assert.equal(r.ok, true, c.kind)
    assert.equal(r.server, 'sb', c.kind)
    assert.equal(net.b.chats.length, 1, c.kind)
    const a = byId(m, 'sa')
    assert.equal(a.state, 'failed', c.kind)
    assert.equal(a.failed.kind, c.kind)
    if (c.reason) assert.match(a.failed.reason, c.reason)
    assert.equal(a.failed.since, t0 + (c.timeoutMs || 0), 'since: when it failed')
    assert.equal(byId(m, 'sb').state, 'inUse', c.kind)
  }
})

test('failover on setup failures: a key for another server, no model name, a claude missing flags, Claude reporting an error', T, async () => {
  // A's key was entered for another origin: nothing is sent to A, B answers.
  {
    const secrets = { get: async (k) => ({ apiKey: 'sk-a', apiKeyOrigin: 'https://elsewhere.example' })[k] }
    const { m, net } = list([{ ...A, id: MIGRATED_ID }, B], { secrets })
    assert.equal((await m.judge(req)).server, 'sb')
    assert.equal(net.a.calls.length, 0)
    assert.equal(byId(m, MIGRATED_ID).failed.kind, 'setup')
    assert.match(byId(m, MIGRATED_ID).failed.reason, /entered for another server/)
  }
  {
    const { m } = list([{ ...A, model: '' }, B])
    assert.equal((await m.judge(req)).server, 'sb')
    assert.match(byId(m, 'sa').failed.reason, /no model name/)
  }
  {
    const cl = fakeClaude()
    cl.help = cl.help.replace('--safe-mode', '--other-mode')
    const { m } = list([C, B], { claude: cl })
    assert.equal((await m.judge(req)).server, 'sb')
    assert.equal(cl.runs.length, 0)
    assert.equal(byId(m, 'sc').failed.kind, 'setup')
    assert.match(byId(m, 'sc').failed.reason, /lacks --safe-mode/)
  }
  {
    const cl = fakeClaude()
    cl.run = () => ({ code: 0, stdout: JSON.stringify({ ...cl.fixture, is_error: true, subtype: 'error_during_execution' }) })
    const { m } = list([C, B], { claude: cl })
    assert.equal((await m.judge(req)).server, 'sb')
    assert.equal(byId(m, 'sc').failed.kind, 'unavailable')
  }
})

test('an unusable answer is the item\'s, not the server\'s: no failover, no warning (0.1.2\'s handling)', T, async () => {
  const { m, net } = list([A, B])
  net.a.chat = () => ({ status: 200, json: { choices: [{ finish_reason: 'length', message: { content: '{' } }] } })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind], [false, 'invalid'])
  assert.equal(net.b.calls.length, 0)
  assert.equal(byId(m, 'sa').state, 'inUse')
  // And the 400-to-response_format retry stays inside the server: no failure.
  net.a.chat = (b) => (b.response_format ? { status: 400, json: {} } : chatAnswer(verdict()))
  assert.equal((await m.judge(req)).server, 'sa')
  assert.equal(net.b.calls.length, 0)
})

test('a dead first server costs one failure, not one per item', T, async () => {
  const { m, net } = list([A, B])
  net.a.chat = () => ({ network: true })
  for (let i = 0; i < 5; i++) assert.equal((await m.judge(req)).server, 'sb')
  assert.equal(net.a.calls.length, 1)
  assert.equal(net.b.chats.length, 5)
})

test('background re-check: every 60 s, since kept while it fails, then back to the first and the warning cleared', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  await m.judge(req)
  const since = byId(m, 'sa').failed.since
  // Not before its time.
  await clock.advance(30000)
  await m.recheck()
  assert.equal(net.a.calls.length, 1)
  // Due: checked, still down; since stays the first failure's.
  await clock.advance(RECHECK_MS)
  await m.recheck()
  assert.equal(net.a.calls.filter((c) => c.url.endsWith('/models')).length, 1)
  assert.equal(byId(m, 'sa').failed.since, since)
  assert.equal((await m.judge(req)).server, 'sb')
  // Up again: the next re-check clears it, and the next request goes to the first again.
  net.a.health = () => ({ status: 200, json: { data: [] } })
  net.a.chat = () => chatAnswer(verdict())
  await clock.advance(RECHECK_MS)
  await m.recheck()
  assert.equal(byId(m, 'sa').state, 'inUse')
  assert.equal(byId(m, 'sa').failed, undefined)
  assert.equal(byId(m, 'sb').state, 'standby')
  assert.equal((await m.judge(req)).server, 'sa')
})

test('a server that passes its health check but fails every request is re-checked ever less often; an answer resets it', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ status: 500, json: {} })
  const gaps = []
  await m.judge(req)
  for (let i = 0; i < 6; i++) {
    const f = byId(m, 'sa').failed
    gaps.push(f.checkAt - clock.now())
    await clock.advance(f.checkAt - clock.now())
    await m.recheck()
    assert.equal(byId(m, 'sa').state, 'inUse', 'the health check passed')
    await m.judge(req)
  }
  // 60 s from the failure, then doubling to 10 minutes.
  assert.deepEqual(gaps.map((g) => Math.round(g / 1000)), [60, 120, 240, 480, 600, 600])
  net.a.chat = () => chatAnswer(verdict())
  await clock.advance(byId(m, 'sa').failed.checkAt - clock.now())
  await m.recheck()
  assert.equal((await m.judge(req)).server, 'sa')
  net.a.chat = () => ({ status: 500, json: {} })
  await m.judge(req)
  assert.equal(Math.round((byId(m, 'sa').failed.checkAt - clock.now()) / 1000), 60)
})

test('all down: the outage of 0.1.2 (the last failure in its kinds, each server under its own backoff)', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ status: 503, json: {} })
  net.b.chat = () => ({ network: true })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind], [false, 'down'])
  assert.equal(m.describe().inUse, null)
  assert.deepEqual(m.servers().map((s) => s.state), ['failed', 'failed'])
  // Within both backoffs: nothing is sent, down again (the engine keeps every row pending, eval keeps its result).
  const calls = net.a.calls.length + net.b.calls.length
  assert.equal((await m.judge(req)).kind, 'down')
  assert.equal(net.a.calls.length + net.b.calls.length, calls)
  // The engine's health check names both.
  net.a.health = () => ({ network: true })
  net.b.health = () => ({ network: true })
  await clock.advance(5000)
  const h = await m.health()
  assert.equal(h.state, 'down')
  assert.match(h.reason, /Mac: the server could not be reached; VM: the server could not be reached/)
  // A 5xx from the last one keeps its code (eval counts it as an outage).
  await clock.advance(10 * 60000)
  net.b.chat = () => ({ status: 502, json: {} })
  const r2 = await m.judge(req)
  assert.deepEqual([r2.kind, r2.code], ['down', 502])
  // One comes back: health is ready on it, and requests go there.
  net.b.health = () => ({ status: 200, json: { data: [] } })
  net.b.chat = () => chatAnswer(verdict())
  await clock.advance(10 * 60000)
  assert.equal((await m.health()).state, 'ready')
  assert.equal((await m.judge(req)).server, 'sb')
})

test('a poison item every server refuses (400) ends as that item\'s failure, not a standing outage', T, async () => {
  const { m, net } = list([A, B])
  net.a.chat = () => ({ status: 400, json: {} })
  net.b.chat = () => ({ status: 400, json: {} })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind, r.code], [false, 'http', 400])
  // The next item is still tried: the failed servers are asked again when none is left.
  net.a.chat = () => chatAnswer(verdict())
  assert.equal((await m.judge(req)).server, 'sa')
})

test('a one-server list is 0.1.2\'s single model: kinds and backoff unchanged', T, async () => {
  const { m, net, clock } = list([A])
  net.a.chat = () => ({ status: 503, json: {} })
  const waits = []
  for (let i = 0; i < 3; i++) {
    assert.equal((await m.judge(req)).kind, 'down')
    waits.push(m.state().downUntil - clock.now())
    await clock.advance(waits[i])
  }
  assert.deepEqual(waits, [2000, 4000, 8000])
  net.a.chat = () => ({ network: true })
  await clock.advance(60000)
  const h = await m.health()
  assert.equal(h.state, 'ready')
  assert.equal(h.reason, undefined)
})

test('keys never cross servers: each goes only to its own server and origin, plain http to another machine included', T, async () => {
  const store = { 'serverKey:sa': kv('sk-a', 'http://127.0.0.1:8000'), 'serverKey:sb': kv('sk-b', 'http://192.168.1.10:8000') }
  const secrets = { get: async (k) => store[k] }
  const { m, net } = list([A, B], { secrets })
  net.a.chat = () => ({ network: true })
  assert.equal((await m.judge(req)).server, 'sb')
  const auth = (s) => s.calls.map((c) => c.init.headers && c.init.headers.authorization)
  assert.deepEqual(auth(net.a), ['Bearer sk-a'])
  // B is plain http to another machine: its own key is sent there (the page warns), A's never.
  assert.deepEqual(auth(net.b), ['Bearer sk-b'])
  // B with no key of its own: nothing, never A's.
  delete store['serverKey:sb']
  const two = list([A, B], { secrets })
  two.net.a.chat = () => ({ network: true })
  await two.m.judge(req)
  assert.deepEqual(auth(two.net.b), [undefined])
  // Two servers on one origin: the second never gets the first's key.
  const same = list([A, { ...A, id: 'sd', model: 'other-model' }], { secrets })
  same.net.a.chat = (body) => (body.model === 'qwen' ? { status: 503, json: {} } : chatAnswer(verdict()))
  assert.equal((await same.m.judge(req)).server, 'sd')
  assert.deepEqual(auth(same.net.a), ['Bearer sk-a', undefined])
})

test('another window changed or removed a server: nothing is sent to it, the window refreshes, no warning', T, async () => {
  let stored = storedOf({ connectionId: 'conn-1', servers: [configOf({ servers: [A] }).servers[0], configOf({ servers: [B] }).servers[0]], firstRun: 'new' })
  let changed = 0
  const { m, net } = list([A, B], { fresh: async () => stored, changed: () => changed++ })
  assert.equal((await m.judge(req)).server, 'sa')
  stored = { ...stored, servers: [stored.servers[1]] }
  assert.equal((await m.judge(req)).kind, 'down')
  assert.equal(changed, 1)
  assert.equal(net.a.chats.length, 1)
  assert.equal(byId(m, 'sa').state, 'inUse')
})

test('an edit of a server starts its warning state over; a name change keeps it', T, async () => {
  const cfg = { connectionId: 'conn-1', servers: [{ ...A }, { ...B }], firstRun: 'new' }
  const { m, net } = list(null, { cfg: () => cfg })
  net.a.chat = () => ({ network: true })
  await m.judge(req)
  cfg.servers = [{ ...A, name: 'My Mac' }, { ...B }]
  assert.equal(byId(m, 'sa').state, 'failed')
  assert.equal(byId(m, 'sa').name, 'My Mac')
  cfg.servers = [{ ...A, name: 'My Mac', model: 'qwen-2' }, { ...B }]
  assert.equal(byId(m, 'sa').state, 'inUse')
})

test('migration: a 0.1.2 config is a one-server list whose connectionId is 0.1.2\'s model key, its key under 0.1.2\'s names', T, () => {
  // 0.1.2's modelKey (plugin.js), written out: the basis h(text, modelKey, PROMPT_VERSION) stays byte-identical.
  const old = (c) => (c.provider === 'claude' ? `claude:${c.claudeModel}:${c.claudeEffort}` : `other:${new URL(c.url).origin}:${c.model}`)
  for (const v1 of [
    { provider: 'other', url: 'http://192.168.1.10:8000/v1/', model: 'qwen', claudeModel: 'sonnet', claudeEffort: 'low', firstRun: 'unread3d' },
    { provider: 'claude', url: 'http://127.0.0.1:8000/v1', model: '', claudeModel: 'opus', claudeEffort: 'high', firstRun: 'all' },
  ]) {
    const c = configOf(v1)
    assert.equal(c.connectionId, old(v1))
    assert.equal(c.firstRun, v1.firstRun)
    assert.equal(c.servers.length, 1)
    assert.deepEqual(c.servers[0], { id: MIGRATED_ID, type: v1.provider, name: '', url: v1.url.trim(), model: v1.model, claudeModel: v1.claudeModel, claudeEffort: v1.claudeEffort })
    // Stored: version 2, the list, and the first server mirrored in 0.1.2's fields for a downgrade.
    const s = storedOf(c)
    assert.equal(s.v, 2)
    for (const k of ['provider', 'url', 'model', 'claudeModel', 'claudeEffort', 'firstRun']) assert.equal(s[k], v1[k] === undefined ? c[k] : k === 'url' ? v1.url.trim() : v1[k], k)
    assert.deepEqual(configOf(s), c, 'read back the same')
  }
  // No record at all reads as 0.1.2's defaults did, with 0.1.2's default model key.
  assert.equal(configOf(undefined).connectionId, 'other:http://127.0.0.1:8000:')
  // The migrated server reads 0.1.2's two secrets until a key is set for it: no move, and a downgrade finds it.
  assert.deepEqual(keyNames(MIGRATED_ID), { value: 'serverKey:s0', legacy: { key: 'apiKey', origin: 'apiKeyOrigin' } })
  assert.deepEqual(keyNames('s0a1b2c3d4e'), { value: 'serverKey:s0a1b2c3d4e' })
  assert.equal(legacyKeyOf(configOf({ provider: 'other', url: 'ftp://x', model: 'm' }).servers[0]), 'other:-:m')
})

test('the connectionId is kept through every edit of the list; a Save never takes the page\'s', T, () => {
  const stored = configOf({ v: 2, connectionId: 'conn-xyz', servers: [A, B], firstRun: 'new' })
  assert.equal(stored.connectionId, 'conn-xyz')
  let n = 0
  const r = serversFrom([{ ...B, name: 'B again' }, { type: 'claude', id: 'sa' }, { type: 'other', url: 'http://h.example/v1', id: 'forged' }], stored, () => `snew${++n}`)
  assert.deepEqual(r.servers.map((e) => e.id), ['sb', 'sa', 'snew1'], 'known ids kept, an unknown one replaced')
  // An id used twice: the second is new (it cannot take the first's key).
  assert.deepEqual(serversFrom([A, A], stored, () => `snew${++n}`).servers.map((e) => e.id), ['sa', 'snew2'])
})

test('a Save\'s list is checked: 1 to 5 servers, a name of at most 40, a type, each Other URL', T, () => {
  const stored = configOf(undefined)
  assert.deepEqual(serversFrom([], stored), { error: 'add at least one server' })
  assert.deepEqual(serversFrom(Array(MAX_SERVERS + 1).fill(A), stored), { error: 'at most 5 servers' })
  assert.deepEqual(serversFrom([A, { ...B, type: 'x' }], stored), { error: 'Server 2: pick Claude or Other', index: 1 })
  assert.deepEqual(serversFrom([{ ...A, name: 'x'.repeat(NAME_MAX + 1) }], stored), { error: 'Server 1: the name is longer than 40 characters', index: 0 })
  assert.equal(serversFrom([{ ...A, name: 'x'.repeat(NAME_MAX) }], stored).servers[0].name.length, NAME_MAX)
  assert.deepEqual(serversFrom([A, { ...B, url: 'https://me:pw@h.example/v1' }], stored), { error: 'Server 2: a URL with a user name, password, query or fragment is not saved: put the key in the API key field', index: 1 })
  // A Claude server's URL is not checked (it keeps what was typed for Other).
  assert.equal(serversFrom([{ ...C, url: 'nonsense' }], stored).servers[0].type, 'claude')
})

test('describe and servers: names default to the host or "Claude", sendsTo per server', T, () => {
  const { m } = list([{ ...A, name: '' }, B, C])
  const s = m.servers()
  assert.deepEqual(
    s.map((x) => [x.name, x.label, x.sendsTo, x.state]),
    [
      ['127.0.0.1:8000', 'qwen', null, 'inUse'],
      ['VM', 'qwen', '192.168.1.10:8000', 'standby'],
      ['Claude', 'haiku, low', 'Anthropic', 'standby'],
    ]
  )
  const d = m.describe()
  assert.deepEqual([d.provider, d.label, d.sendsTo, d.inUse], ['other', 'qwen', null, 'sa'])
})

// ---- review fixes (Codex sol/high on v0.1.2..e50a22d) ----

test('0.1.2\'s key pair changing between the reads of the key and its origin is never sent with the new origin', T, async () => {
  // The migrated server, now at B's server, reads 0.1.2's two secrets: the old key, then a new origin.
  const reads = { key: ['sk-old', 'sk-new'], origin: ['http://192.168.1.10:8000'] }
  const secrets = { get: async (k) => (k === 'apiKey' ? reads.key.shift() : k === 'apiKeyOrigin' ? reads.origin.shift() : undefined) }
  const { m, net } = list([{ ...A, id: MIGRATED_ID, url: B.url }], { secrets })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind], [false, 'refused'])
  assert.match(r.reason, /changed while it was read/)
  assert.ok(!net.b.calls.some((c) => c.init.headers && c.init.headers.authorization === 'Bearer sk-old'))
  assert.equal(net.b.calls.length, 0)
})

test('a server removed while a request waits on the one before it is never tried', T, async () => {
  let stored = { v: 2, connectionId: 'conn-1', servers: [A, B], firstRun: 'new' }
  let changed = 0
  const { m, net } = list([A, B], { fresh: async () => stored, changed: () => changed++ })
  let fail
  net.a.chat = () => new Promise((resolve) => (fail = () => resolve({ network: true })))
  const p = m.judge(req)
  await until(() => !!fail, 'A asked')
  stored = { ...stored, servers: [A] }
  fail()
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(net.b.calls.length, 0, 'B is gone: nothing sent there')
  assert.equal(changed, 1)
})

test('an outage on any server tried wins over another server\'s 4xx (a 503 then a 400 is not the item\'s fault)', T, async () => {
  const { m, net } = list([A, B])
  net.a.chat = () => ({ status: 503, json: {} })
  net.b.chat = () => ({ status: 400, json: {} })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind, r.code], [false, 'down', 503])
  // Two 4xx and no outage: the item's.
  const two = list([A, B])
  two.net.a.chat = () => ({ status: 404, json: {} })
  two.net.b.chat = () => ({ status: 400, json: {} })
  const r2 = await two.m.judge(req)
  assert.deepEqual([r2.kind, r2.code], ['http', 400])
})

test('a slow health check failing after the server answered a request does not fail it again', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ network: true })
  net.b.chat = () => ({ network: true })
  await m.judge(req)
  await clock.advance(RECHECK_MS)
  let answer
  net.a.health = () => new Promise((resolve) => (answer = resolve))
  net.b.health = () => ({ network: true })
  const rc = m.recheck()
  await until(() => !!answer, 'A checked')
  net.a.chat = () => chatAnswer(verdict())
  assert.equal((await m.judge(req)).server, 'sa')
  answer({ network: true })
  await rc
  assert.equal(byId(m, 'sa').state, 'inUse')
})

test('the first re-check comes 60 s after the failure, on the clock, not at a later minute tick', T, async () => {
  const net = twoServers()
  const clock = fakeClock()
  const cfg = { connectionId: 'conn-1', servers: [A, B], firstRun: 'new' }
  const m = createModel(() => cfg, { fetch: net.fetch, clock, dataDir: tempDir(), timers: true })
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  await m.judge(req)
  net.a.health = () => ({ status: 200, json: { data: [] } })
  await clock.advance(RECHECK_MS - 1)
  assert.equal(byId(m, 'sa').state, 'failed')
  await clock.advance(1)
  await until(() => byId(m, 'sa').state === 'inUse', 're-checked on its timer')
  m.dispose()
})

test('a server failing now is not tried again in the same request; the next request tries every failed one', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ network: true })
  await m.judge(req)
  const aCalls = net.a.calls.length
  net.b.chat = () => ({ status: 503, json: {} })
  const r = await m.judge(req)
  assert.deepEqual([r.kind, r.code], ['down', 503])
  assert.equal(net.a.calls.length, aCalls, 'A, failed before, not asked in this request')
  await clock.advance(3000) // past A's own 2 s backoff
  await m.judge(req)
  assert.equal(net.a.calls.length, aCalls + 1, 'the next request asks it')
})

test('migration accepts what 0.1.2 accepted: a model name with a newline keeps its connectionId through later edits', T, () => {
  const v1 = { provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'qwen\nx' }
  const c = configOf(v1)
  assert.equal(c.connectionId, 'other:http://127.0.0.1:8000:qwen\nx')
  const s = storedOf(c)
  const edited = { ...s, servers: [{ ...s.servers[0], url: 'http://192.168.1.10:8000/v1' }] }
  assert.equal(configOf(edited).connectionId, c.connectionId)
  // The longest 0.1.2 key reads back too.
  const long = configOf({ provider: 'other', url: `http://h.example/${'p'.repeat(1900)}`, model: 'm'.repeat(200) })
  const longEdited = storedOf(long)
  longEdited.servers[0].model = 'other'
  assert.equal(configOf(longEdited).connectionId, long.connectionId)
})

// ---- review fixes, second pass (Codex sol/high on e50a22d..771146f) ----

test('the schema retry is not sent to a server removed while its first send was out, nor with a key read before', T, async () => {
  let stored = { v: 2, connectionId: 'conn-1', servers: [A, B], firstRun: 'new' }
  const { m, net } = list([A, B], { fresh: async () => stored, changed: () => {} })
  net.a.chat = (b) => {
    if (b.response_format) stored = { ...stored, servers: [B] }
    return b.response_format ? { status: 400, json: {} } : chatAnswer(verdict())
  }
  const r = await m.judge(req)
  assert.equal(net.a.chats.length, 1, 'no retry to the removed server')
  assert.equal(r.server, 'sb')
  // Still listed, but its key replaced (another server's origin) meanwhile: the retry reads it again and sends nothing.
  const store = { 'serverKey:sa': kv('sk-a', 'http://127.0.0.1:8000') }
  const two = list([A, B], { secrets: { get: async (k) => store[k] } })
  two.net.a.chat = (b) => {
    if (b.response_format) store['serverKey:sa'] = kv('sk-a2', 'https://elsewhere.example')
    return b.response_format ? { status: 400, json: {} } : chatAnswer(verdict())
  }
  assert.equal((await two.m.judge(req)).server, 'sb')
  assert.deepEqual(
    two.net.a.calls.map((c) => c.init.headers.authorization),
    ['Bearer sk-a']
  )
})

test('an unusable answer after an outage on an earlier server carries the outage (eval keeps its result)', T, async () => {
  const { m, net } = list([A, B])
  net.a.chat = () => ({ status: 503, json: {} })
  net.b.chat = () => ({ status: 200, json: { choices: [] } })
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind, r.outage], [false, 'invalid', true])
  // With no outage before it, an unusable answer is the item's alone.
  const one = list([A, B])
  one.net.a.chat = () => ({ status: 200, json: { choices: [] } })
  assert.equal((await one.m.judge(req)).outage, undefined)
  // eval reads the mark as an outage.
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'dist', 'lib', 'eval.js'), 'utf8'), /res\.outage === true/)
})

test('a slow health check failing after a usable answer leaves the server out of its own backoff too', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ network: true })
  net.b.chat = () => ({ network: true })
  await m.judge(req)
  await clock.advance(RECHECK_MS)
  let answer
  net.a.health = () => new Promise((resolve) => (answer = resolve))
  net.b.health = () => ({ network: true })
  const rc = m.recheck()
  await until(() => !!answer, 'A checked')
  net.a.chat = () => chatAnswer(verdict())
  assert.equal((await m.judge(req)).server, 'sa')
  answer({ network: true })
  await rc
  assert.equal(m.state().downUntil, 0, 'no backoff from the old check')
  const before = net.a.chats.length
  assert.equal((await m.judge(req)).server, 'sa')
  assert.equal(net.a.chats.length, before + 1)
})

test('a request refused by a failed server\'s own backoff does not move its re-check time', T, async () => {
  const { m, net, clock } = list([A, B])
  net.a.chat = () => ({ network: true })
  net.b.chat = () => ({ network: true })
  const t0 = clock.now()
  await m.judge(req)
  assert.equal(byId(m, 'sa').failed.checkAt, t0 + RECHECK_MS)
  // Within both servers' 2 s backoff: every next request is refused without a send.
  for (let i = 0; i < 3; i++) {
    await clock.advance(500)
    assert.equal((await m.judge(req)).kind, 'down')
  }
  assert.equal(byId(m, 'sa').failed.checkAt, t0 + RECHECK_MS)
  assert.equal(byId(m, 'sb').failed.checkAt, t0 + RECHECK_MS)
  // And the engine's health check inside the backoff neither.
  await m.health()
  assert.equal(byId(m, 'sa').failed.checkAt, t0 + RECHECK_MS)
})

test('a server removed while its key is being read gets no send, the first attempt included', T, async () => {
  // A fails; B's Keychain read is slow, and a Save removes B while it is pending: B must not get the item.
  let stored = { v: 2, connectionId: 'conn-1', servers: [A, B], firstRun: 'new' }
  let release
  const secrets = {
    get: (k) => (k === 'serverKey:sb' ? new Promise((resolve) => (release = () => resolve(kv('sk-b', 'http://192.168.1.10:8000')))) : Promise.resolve(undefined)),
  }
  const { m, net } = list([A, B], { fresh: async () => stored, changed: () => {}, secrets })
  net.a.chat = () => ({ network: true })
  const p = m.judge(req)
  await until(() => !!release, 'B\'s key read')
  stored = { ...stored, servers: [A] }
  release()
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(net.b.calls.length, 0, 'B was removed while its key was read: nothing sent there')
})

test('a key cleared while the send waits on the liveness check is not sent, on the first send and the schema retry', T, async () => {
  const stored = { v: 2, connectionId: 'conn-1', servers: [A], firstRun: 'new' }
  // First send: the Clear finishes during the liveness check of the send (the second read of the stored list).
  let store = { 'serverKey:sa': kv('sk-a', 'http://127.0.0.1:8000') }
  let reads = 0
  const one = list([A], { secrets: { get: async (k) => store[k] }, fresh: async () => (++reads >= 2 && delete store['serverKey:sa'], stored), changed: () => {} })
  assert.equal((await one.m.judge(req)).server, 'sa')
  assert.deepEqual(one.net.a.calls.map((c) => c.init.headers.authorization), [undefined])
  // The schema retry: the Clear finishes during the retry's liveness check, after the first send went out with the key.
  store = { 'serverKey:sa': kv('sk-a', 'http://127.0.0.1:8000') }
  let sent = false
  const two = list([A], { secrets: { get: async (k) => store[k] }, fresh: async () => (sent && delete store['serverKey:sa'], stored), changed: () => {} })
  two.net.a.chat = (b) => {
    sent = true
    return b.response_format ? { status: 400, json: {} } : chatAnswer(verdict())
  }
  assert.equal((await two.m.judge(req)).server, 'sa')
  assert.deepEqual(two.net.a.calls.map((c) => c.init.headers.authorization), ['Bearer sk-a', undefined])
})
