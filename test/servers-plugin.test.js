'use strict'
// The list of model servers in a window: the page's messages, keys per server, the migration of a 0.1.2 config, the
// engine on a failover, the minute's re-check and `ccc secretary status`.
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { makeWindow, fakeServer, fakeSource, fakeAppStorage, item, chatAnswer, verdict, until, turns, cleanup } = require('./helpers')
const { h } = require('../dist/lib/util')
const { PROMPT_VERSION } = require('../dist/lib/prompt')

afterEach(cleanup)
const kv = (key, origin) => JSON.stringify({ key, origin })
const keyOf = (w, id) => (w.ctx.secretsMap.has(`serverKey:${id}`) ? JSON.parse(w.ctx.secretsMap.get(`serverKey:${id}`)) : undefined)

const A = { id: 'sa', type: 'other', name: 'Mac', url: 'http://127.0.0.1:8000/v1', model: 'qwen-test' }
const B = { id: 'sb', type: 'other', name: 'omarchy VM', url: 'http://192.168.1.10:8000/v1', model: 'qwen-test' }
const LIST = { v: 2, connectionId: 'conn-1', servers: [A, B], firstRun: 'all' }

/** Two fake servers behind one fetch, by host; `net.server` stands in for makeWindow's one. */
function twoServers() {
  const a = fakeServer()
  const b = fakeServer()
  const byHost = { '127.0.0.1:8000': a, '192.168.1.10:8000': b }
  return { a, b, fetch: (url, init) => byHost[new URL(url).host].fetch(url, init) }
}

async function ask(page, m) {
  const n = page.posted.length
  page.send(m)
  await until(() => page.posted.length === n + 1, m.op)
  return page.posted[n]
}

test('the page: every server\'s state and key flag; a Save adds, reorders and removes, ids kept or minted', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  w.ctx.secretsMap.set('serverKey:sb', kv('sk-b', 'http://192.168.1.10:8000'))
  const page = w.ctx.openPage('app')
  const s0 = (await ask(page, { op: 'hello' })).state
  assert.deepEqual(s0.limits, { maxServers: 5, nameMax: 40 })
  assert.deepEqual(
    s0.servers.map((x) => [x.id, x.name, x.state, x.keySet, x.keyServer, x.sendsTo]),
    [
      ['sa', 'Mac', 'inUse', false, null, null],
      ['sb', 'omarchy VM', 'standby', true, 'http://192.168.1.10:8000', '192.168.1.10:8000'],
    ]
  )
  assert.deepEqual(s0.config.servers.map((e) => e.id), ['sa', 'sb'])
  assert.equal(s0.config.connectionId, undefined, 'never the page\'s to send back')
  // The old page's fields: the first server's.
  assert.deepEqual([s0.config.provider, s0.config.url, s0.keySet], ['other', A.url, false])
  // Swap, add a Claude server, with the page's own (unknown) id for the new one.
  const r = await ask(page, { op: 'saveModel', base: s0.configBase, config: { servers: [s0.config.servers[1], s0.config.servers[0], { id: 'mine', type: 'claude', name: '', claudeModel: 'sonnet', claudeEffort: 'low' }] } })
  assert.equal(r.error, undefined)
  const ids = r.state.config.servers.map((e) => e.id)
  assert.deepEqual(ids.slice(0, 2), ['sb', 'sa'])
  assert.match(ids[2], /^s[0-9a-f]{10}$/)
  assert.equal(r.state.servers[2].name, 'Claude')
  const stored = w.appStorage.map.get('model')
  assert.equal(stored.v, 2)
  assert.equal(stored.connectionId, 'conn-1')
  assert.deepEqual([stored.provider, stored.url], ['other', B.url], 'the downgrade mirror is the new first server')
  // Remove B: its key goes with it, A's stays.
  w.ctx.secretsMap.set('serverKey:sa', kv('sk-a', 'http://127.0.0.1:8000'))
  const r2 = await ask(page, { op: 'saveModel', base: r.state.configBase, config: { servers: r.state.config.servers.slice(1) } })
  assert.deepEqual(r2.state.config.servers.map((e) => e.id), ids.slice(1))
  assert.equal(w.ctx.secretsMap.has('serverKey:sb'), false)
  assert.equal(keyOf(w, 'sa').key, 'sk-a')
  // A bad server names its row; nothing is written.
  const bad = await ask(page, { op: 'saveModel', base: r2.state.configBase, config: { servers: [A, { type: 'other', url: 'ftp://x' }] } })
  assert.deepEqual([bad.error, bad.index], ['Server 2: the URL is not an http(s) address', 1])
  assert.equal(w.appStorage.map.get('model').servers.length, 2)
  // A firstRun-only save keeps the list.
  const fr = await ask(page, { op: 'saveModel', base: r2.state.configBase, config: { firstRun: 'new' } })
  assert.deepEqual(fr.state.config.servers.map((e) => e.id), ids.slice(1))
  assert.equal(fr.state.config.firstRun, 'new')
})

test('the page: a key per server, tied to that server\'s saved origin; id-less is the first; never posted back', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  const page = w.ctx.openPage('app')
  let r = await ask(page, { op: 'setKey', id: 'sb', key: 'sk-vm', url: B.url })
  assert.deepEqual(keyOf(w, 'sb'), { key: 'sk-vm', origin: 'http://192.168.1.10:8000' })
  assert.deepEqual(r.state.servers.map((x) => x.keySet), [false, true])
  r = await ask(page, { op: 'setKey', key: 'sk-first', url: A.url })
  assert.deepEqual(keyOf(w, 'sa'), { key: 'sk-first', origin: 'http://127.0.0.1:8000' })
  assert.equal((await ask(page, { op: 'setKey', id: 'nope', key: 'k', url: A.url })).error, 'no such server: save it first')
  r = await ask(page, { op: 'clearKey', id: 'sb', url: B.url })
  assert.equal(w.ctx.secretsMap.has('serverKey:sb'), false)
  assert.deepEqual(r.state.servers.map((x) => x.keySet), [true, false])
  assert.ok(!JSON.stringify(page.posted).includes('sk-'))
})

test('the page: Test tries one server\'s fields alone, unsaved, and leaves the live warning state as it was', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  assert.equal((await w.sec.model.judge({ system: 's', user: 'u', schema: {} })).server, 'sb')
  const page = w.ctx.openPage('app')
  // Test the dead first server: down, and nothing failed over to B.
  const chatsB = net.b.chats.length
  const t1 = await ask(page, { op: 'test', index: 0, entry: { ...A } })
  assert.deepEqual([t1.id, t1.index, t1.test.health.state], ['sa', 0, 'down'])
  assert.equal(net.b.chats.length, chatsB)
  // A new row, typed for B's server: tried, not saved, and the window's A stays failed.
  const t2 = await ask(page, { op: 'test', index: 2, entry: { type: 'other', url: B.url, model: 'qwen-test' } })
  assert.deepEqual([t2.id, t2.index, t2.test.judge.ok], [null, 2, true])
  assert.equal(w.appStorage.map.get('model').servers.length, 2)
  assert.equal(t2.state.servers[0].state, 'failed')
  assert.equal((await ask(page, { op: 'test', index: 1, entry: { type: 'other', url: 'https://me:pw@h.example/v1' } })).error, 'a URL with a user name, password, query or fragment is not saved: put the key in the API key field')
})

test('a 0.1.2 config and key: read as one server with nothing written; verdicts keep their basis; the first Save keeps it', T, async () => {
  const appStorage = fakeAppStorage()
  const v1 = { provider: 'other', url: 'http://192.168.1.10:8000/v1', model: 'qwen-test', claudeModel: 'haiku', claudeEffort: 'low', firstRun: 'all' }
  appStorage.map.set('model', { ...v1 })
  const net = twoServers()
  const w = makeWindow({ server: net, appStorage })
  // The key as 0.1.2 stored it.
  w.ctx.secretsMap.set('apiKey', 'sk-old')
  w.ctx.secretsMap.set('apiKeyOrigin', 'http://192.168.1.10:8000')
  await w.sec.ready
  assert.deepEqual(appStorage.map.get('model'), v1, 'nothing written on load')
  // 0.1.2's basis, by its own formula.
  const eff = w.sec.engine.effective()
  assert.equal(w.sec.engine.basis(), h(eff.text, 'other:http://192.168.1.10:8000:qwen-test', PROMPT_VERSION))
  // The key is sent to its server as before.
  assert.equal((await w.sec.model.judge({ system: 's', user: 'u', schema: {} })).ok, true)
  assert.equal(net.b.calls.at(-1).init.headers.authorization, 'Bearer sk-old')
  const page = w.ctx.openPage('app')
  const s = (await ask(page, { op: 'hello' })).state
  assert.deepEqual(s.servers.map((x) => [x.id, x.keySet, x.keyServer]), [['s0', true, 'http://192.168.1.10:8000']])
  const basis = w.sec.engine.basis()
  await ask(page, { op: 'saveModel', base: s.configBase, config: { servers: [{ ...s.config.servers[0], name: 'VM' }, { type: 'claude' }] } })
  const stored = appStorage.map.get('model')
  assert.equal(stored.connectionId, 'other:http://192.168.1.10:8000:qwen-test')
  assert.deepEqual(stored.servers.map((e) => e.id).slice(0, 1), ['s0'])
  assert.equal(w.sec.engine.basis(), basis)
  assert.equal(w.ctx.secretsMap.get('apiKey'), 'sk-old', 'the key stays where a downgrade finds it')
  // Set for it now: one value of its own, and 0.1.2's pair gone.
  await ask(page, { op: 'setKey', id: 's0', key: 'sk-new', url: s.config.servers[0].url })
  assert.deepEqual(keyOf(w, 's0'), { key: 'sk-new', origin: 'http://192.168.1.10:8000' })
  assert.equal(w.ctx.secretsMap.has('apiKey'), false)
  assert.equal(w.ctx.secretsMap.has('apiKeyOrigin'), false)
})

test('the window: a dead first server costs one check; items are judged by the second; the minute goes back to the first', T, async () => {
  const net = twoServers()
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  const src = fakeSource('mail', [])
  const w = makeWindow({ server: net, model: LIST, sources: [src] })
  const t = w.clock.now()
  src.items.push(item('a', 'r1', t - 1000), item('b', 'r1', t - 2000), item('c', 'r1', t - 3000))
  await w.collect()
  for (let i = 0; i < 4; i++) await w.clock.advance(2000)
  await until(() => ['a', 'b', 'c'].every((id) => w.labels('mail', id)[0] === 'sec:today'), 'judged')
  // The engine's first health check found it down: one request in all, none with an item.
  assert.equal(net.a.calls.length, 1)
  assert.equal(net.a.chats.length, 0)
  assert.equal(net.b.chats.length, 3)
  assert.equal(w.sec.engine.status().model.state, 'ready')
  const st = await w.sec.status()
  assert.deepEqual(st.servers.map((x) => x.state), ['failed', 'inUse'])
  assert.equal(st.servers[0].failed.kind, 'unreachable')
  assert.equal(st.provider.name, 'omarchy VM')
  // Up again: the minute's tick re-checks it, and the next item goes to the first.
  net.a.chat = () => chatAnswer(verdict())
  net.a.health = () => ({ status: 200, json: { data: [] } })
  await w.clock.advance(60000)
  await until(async () => (await w.sec.status()).servers[0].state === 'inUse', 're-checked')
  src.items.push(item('d', 'r1', t))
  src.onChange(src.items.at(-1))
  await until(() => w.labels('mail', 'd')[0] === 'sec:today', 'judged d')
  assert.equal(net.a.chats.length, 1)
  assert.equal(net.b.chats.length, 3)
})

test('the window: every server down is the outage it was (the model down, items pending)', T, async () => {
  const net = twoServers()
  net.a.chat = () => ({ status: 503, json: {} })
  net.b.chat = () => ({ network: true })
  const src = fakeSource('mail', [])
  const w = makeWindow({ server: net, model: LIST, sources: [src] })
  src.items.push(item('a', 'r1', w.clock.now() - 1000))
  await w.collect()
  await until(() => w.sec.engine.status().model.state === 'down', 'down')
  await turns(20)
  assert.equal(w.sec.engine.status().failed, 0, 'not marked failed: the setup is at fault, not the item')
  assert.match((await w.run(['status'])).stdout, /^Model: none working \(down/m)
})

test('status: the Model line names the server in use and each failed one with its time; --json per server', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  const failedAt = w.clock.now()
  await w.sec.model.judge({ system: 's', user: 'u', schema: {} })
  const hm = (ms) => {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const text = (await w.run(['status'])).stdout
  assert.match(text, new RegExp(`^Model: using omarchy VM \\(qwen-test\\), not checked yet; Mac not reachable since ${hm(failedAt)}$`, 'm'))
  assert.match(text, /^Your items are sent to 192\.168\.1\.10:8000\.$/m)
  const j = JSON.parse((await w.run(['status', '--json'])).stdout)
  assert.deepEqual(
    j.servers.map((x) => [x.id, x.name, x.state, x.failed && x.failed.kind]),
    [
      ['sa', 'Mac', 'failed', 'unreachable'],
      ['sb', 'omarchy VM', 'inUse', undefined],
    ]
  )
  assert.equal(j.servers[0].failed.since, failedAt)
  assert.ok(!('keySet' in j.servers[0]), 'no key flag in ccc')
  // A failure on another day carries its date.
  await w.clock.advance(86400000)
  assert.match((await w.run(['status'])).stdout, /Mac not reachable since \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
})

test('status: one server after a timeout is not "none working": the engine is ready and it is tried again', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: { v: 2, connectionId: 'conn-1', servers: [A], firstRun: 'all' } })
  await w.sec.ready
  net.a.chat = () => ({ hang: true })
  const p = w.sec.model.judge({ system: 's', user: 'u', schema: {}, timeoutMs: 1000 })
  await turns(5)
  await w.clock.advance(1000)
  assert.equal((await p).kind, 'timeout')
  const line = (await w.run(['status'])).stdout.split('\n')[0]
  assert.match(line, /^Model: trying Mac \(qwen-test\) again, not checked yet; Mac timed out since \d\d:\d\d$/)
  // The engine's down is what says none works (covered by the outage test above).
})

test('the page: a server another window edited shows its stored words, and no warning of the old fields', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  net.a.chat = () => ({ network: true })
  await w.sec.model.judge({ system: 's', user: 'u', schema: {} })
  w.appStorage.map.set('model', { ...LIST, servers: [{ ...A, name: 'Mac 2', url: 'http://127.0.0.1:9000/v1' }, B] })
  const page = w.ctx.openPage('app')
  const s = (await ask(page, { op: 'hello' })).state
  assert.deepEqual([s.servers[0].name, s.servers[0].state, s.servers[0].failed], ['Mac 2', 'standby', undefined])
  // The same fields with only a new name: the warning stays.
  w.appStorage.map.set('model', { ...LIST, servers: [{ ...A, name: 'Mac 3' }, B] })
  const s2 = (await ask(page, { op: 'state' })).state
  assert.deepEqual([s2.servers[0].name, s2.servers[0].state, s2.servers[0].failed.kind], ['Mac 3', 'failed', 'unreachable'])
})

// ---- review fixes (Codex sol/high on v0.1.2..e50a22d) ----

test('Set key from a page showing a server another window has since changed is refused; nothing stored', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  const page = w.ctx.openPage('app')
  const shown = (await ask(page, { op: 'hello' })).state
  // Another window points row sa at the VM.
  w.appStorage.map.set('model', { ...LIST, servers: [{ ...A, url: B.url }, B] })
  const r = await ask(page, { op: 'setKey', id: 'sa', key: 'sk-for-the-mac', url: shown.config.servers[0].url })
  assert.equal(r.changed, true)
  assert.match(r.error, /changed in another window since the page showed it/)
  assert.equal(r.state.config.servers[0].url, B.url, 'the page is given the server as it is now')
  assert.equal(w.ctx.secretsMap.has('serverKey:sa'), false)
  // No URL at all: refused too.
  assert.match((await ask(page, { op: 'setKey', id: 'sa', key: 'k' })).error, /did not say which server/)
  assert.equal(w.ctx.secretsMap.has('serverKey:sa'), false)
  // The URL it shows now: saved, tied to it.
  await ask(page, { op: 'setKey', id: 'sa', key: 'sk-vm', url: B.url })
  assert.equal(keyOf(w, 'sa').origin, 'http://192.168.1.10:8000')
})

test('the saved corrections\' tag: one server keeps 0.1.2\'s; two on one origin swapped is another', T, async () => {
  const P1 = { id: 'sp', type: 'other', name: '', url: 'http://127.0.0.1:8000/v1', model: 'qwen-test' }
  const P2 = { id: 'sq', type: 'other', name: '', url: 'http://127.0.0.1:8000/v2', model: 'qwen-test' }
  const w = makeWindow({ model: { v: 2, connectionId: 'conn-1', servers: [P1, P2], firstRun: 'all' } })
  await w.sec.ready
  const t1 = w.sec.evalTag()
  const page = w.ctx.openPage('app')
  const s = (await ask(page, { op: 'hello' })).state
  await ask(page, { op: 'saveModel', base: s.configBase, config: { servers: [s.config.servers[1], s.config.servers[0]] } })
  assert.notEqual(w.sec.evalTag(), t1)
  // One server: 0.1.2's formula, so a migrated list's last result is not stale.
  const one = makeWindow()
  await one.sec.ready
  const eff = one.sec.engine.effective()
  assert.equal(one.sec.evalTag(), h(`other:http://127.0.0.1:8000:qwen-test\u0000${eff.text}\u0000${eff.ok}`).slice(0, 16))
})

// ---- review fixes, second pass (Codex sol/high on e50a22d..771146f) ----

test('a key and its origin are one secret written in one call; Set keys for one server run one at a time', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  const page = w.ctx.openPage('app')
  const ops = []
  const set = w.ctx.secrets.set
  w.ctx.secrets.set = async (k, v) => {
    ops.push(`set ${k}`)
    await turns(5)
    return set(k, v)
  }
  const get = w.appStorage.get.bind(w.appStorage)
  w.appStorage.get = async (k) => {
    if (k === 'model') ops.push('read')
    return get(k)
  }
  const n = page.posted.length
  page.send({ op: 'setKey', id: 'sa', key: 'sk-1', url: A.url })
  page.send({ op: 'setKey', id: 'sa', key: 'sk-2', url: A.url })
  await until(() => page.posted.length === n + 2, 'both answered')
  const mine = ops.filter((o) => o === 'read' || o.startsWith('set '))
  // Each Set key: the stored server read, then one write; the second starts after the first wrote.
  const first = mine.indexOf('set serverKey:sa')
  assert.ok(first > 0)
  assert.equal(mine.filter((o) => o.startsWith('set ')).every((o) => o === 'set serverKey:sa'), true, 'one value, no separate origin')
  assert.equal(mine.slice(0, first).filter((o) => o === 'read').length, 1, 'the second reads the server only after the first wrote')
  assert.deepEqual(keyOf(w, 'sa'), { key: 'sk-2', origin: 'http://127.0.0.1:8000' })
})

test('a Save of the list while the fallback is judging does not strand the queued items', T, async () => {
  // The first server down, the second judging an item: the Save resets the model state while the worker is busy, and
  // the wake-up it sends must still reach the worker once that item is done.
  const net = twoServers()
  net.a.chat = () => ({ network: true })
  net.a.health = () => ({ network: true })
  let release = null
  net.b.chat = () => (release ? chatAnswer(verdict()) : new Promise((resolve) => (release = () => resolve(chatAnswer(verdict())))))
  // No content (judged on the preview): no content pacing, whose timer would wake the worker anyway.
  const src = fakeSource('mail', [], { features: [] })
  const w = makeWindow({ server: net, model: LIST, sources: [src] })
  const t = w.clock.now()
  src.items.push(item('a', 'r1', t - 1000), item('b', 'r1', t - 2000))
  await w.collect()
  await until(() => !!release, 'the second server judging')
  const page = w.ctx.openPage('app')
  const shown = (await ask(page, { op: 'hello' })).state
  const r = await ask(page, { op: 'saveModel', base: shown.configBase, config: { servers: [shown.config.servers[0], { ...shown.config.servers[1], model: 'qwen-2' }] } })
  assert.equal(r.error, undefined)
  release()
  await until(() => ['a', 'b'].every((id) => w.labels('mail', id)[0] === 'sec:today'), 'both judged')
})

test('Clear key from a page showing a server another window has since changed is refused; that window\'s key stays', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  const page = w.ctx.openPage('app')
  const shown = (await ask(page, { op: 'hello' })).state
  // Another window points row sa at the VM and sets the VM's key there.
  w.appStorage.map.set('model', { ...LIST, servers: [{ ...A, url: B.url }, B] })
  w.ctx.secretsMap.set('serverKey:sa', kv('sk-vm', 'http://192.168.1.10:8000'))
  const r = await ask(page, { op: 'clearKey', id: 'sa', url: shown.config.servers[0].url })
  assert.equal(r.changed, true)
  assert.match(r.error, /changed in another window since the page showed it, so its key was not cleared/)
  assert.equal(r.state.config.servers[0].url, B.url, 'the page is given the server as it is now')
  assert.equal(keyOf(w, 'sa').key, 'sk-vm')
  // No URL at all: refused too.
  assert.match((await ask(page, { op: 'clearKey', id: 'sa' })).error, /did not say which server/)
  assert.equal(keyOf(w, 'sa').key, 'sk-vm')
  // The URL it shows now: cleared.
  assert.equal((await ask(page, { op: 'clearKey', id: 'sa', url: B.url })).error, undefined)
  assert.equal(w.ctx.secretsMap.has('serverKey:sa'), false)
})

test('every answer names what it answers: the op asked and the server, a thrown Test error included', T, async () => {
  const net = twoServers()
  const w = makeWindow({ server: net, model: LIST })
  await w.sec.ready
  const page = w.ctx.openPage('app')
  const shown = (await ask(page, { op: 'hello' })).state
  // Set key and Save model in flight together: whatever order they finish in, each answer says which it is.
  const n = page.posted.length
  page.send({ op: 'setKey', id: 'sb', key: 'sk-vm', url: B.url })
  page.send({ op: 'saveModel', base: shown.configBase, config: { servers: shown.config.servers } })
  page.send({ op: 'clearKey', id: 'sa', url: A.url })
  await until(() => page.posted.length === n + 3, 'three answers')
  const got = page.posted.slice(n).map((x) => [x.op, x.req, x.id])
  assert.deepEqual(
    got.sort((x, y) => String(x[1]).localeCompare(String(y[1]))),
    [['saved', 'clearKey', 'sa'], ['saved', 'saveModel', undefined], ['saved', 'setKey', 'sb']]
  )
  // A Test that throws (the stored settings unreadable) still names its server and row.
  w.appStorage.fail = (op, k) => op === 'get' && k === 'model'
  const t = await ask(page, { op: 'test', entry: shown.config.servers[1], index: 1 })
  assert.deepEqual([t.op, t.req, t.id, t.index], ['test', 'test', 'sb', 1])
  assert.match(t.error, /storage down/)
})
