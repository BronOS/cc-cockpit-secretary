'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { makeWindow, turns, until, cleanup, chatAnswer, verdict } = require('./helpers')

afterEach(cleanup)
const T = { timeout: 5000 }

test('the page: state on hello, the key set and cleared but never posted back', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  page.send({ op: 'hello' })
  await until(() => page.posted.length === 1, 'state')
  assert.equal(page.posted[0].state.keySet, false)
  assert.equal(page.posted[0].state.config.provider, 'other')
  page.send({ op: 'setKey', key: 'sk-very-secret', url: page.posted[0].state.config.url })
  await until(() => page.posted.length === 2, 'saved')
  assert.equal(page.posted[1].state.keySet, true)
  assert.equal(JSON.parse(w.ctx.secretsMap.get('serverKey:s0')).key, 'sk-very-secret')
  // Tied to the server saved now (the default local one here); the page is told which, never the key.
  assert.equal(JSON.parse(w.ctx.secretsMap.get('serverKey:s0')).origin, 'http://127.0.0.1:8000')
  assert.equal(page.posted[1].state.keyServer, 'http://127.0.0.1:8000')
  page.send({ op: 'clearKey', url: page.posted[0].state.config.url })
  await until(() => page.posted.length === 3, 'cleared')
  assert.equal(page.posted[2].state.keySet, false)
  assert.equal(w.ctx.secretsMap.has('serverKey:s0'), false)
  assert.ok(!JSON.stringify(page.posted).includes('sk-very-secret'))
})

test('the page: a model save is checked; Test tries the fields as shown without saving them', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  page.send({ op: 'saveModel', config: { provider: 'claude', claudeModel: 'opus', claudeEffort: 'nope', url: 42 } })
  await until(() => page.posted.length === 1, 'saved')
  const c = page.posted[0].state.config
  assert.deepEqual([c.provider, c.claudeModel, c.claudeEffort, c.url], ['claude', 'opus', 'low', 'http://127.0.0.1:8000/v1'])
  page.send({ op: 'test', config: { provider: 'other', model: 'qwen-test' } })
  await until(() => page.posted.length === 2, 'test')
  const t = page.posted[1].test
  assert.equal(t.health.state, 'ready')
  assert.equal(t.judge.ok, true)
  assert.equal(w.appStorage.map.get('model').provider, 'claude', 'nothing saved by Test')
  assert.equal(page.posted[1].state.config.provider, 'claude')
  assert.equal(w.server.chats.length, 1)
  assert.match(w.server.chats[0].messages[1].content, /Lunch on Friday/)
})

test('the page: instructions saved per level, errors returned, nothing saved on an error', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  page.send({ op: 'saveIns', level: 'global', text: '# Groups\n- 9 lives: x' })
  await until(() => page.posted.length === 1, 'refused')
  assert.equal(page.posted[0].result.ok, false)
  assert.ok(!w.appStorage.map.has('ins'))
  page.send({ op: 'saveIns', level: 'project', text: '# Groups\n- mine: x' })
  await until(() => page.posted.length === 2, 'saved')
  assert.equal(page.posted[1].result.ok, true)
  assert.deepEqual(page.posted[1].state.instructions.groups, ['mine'])
  page.send({ op: 'revert', level: 'project', n: 9 })
  await until(() => page.posted.length === 3, 'revert refused')
  assert.equal(page.posted[2].result.ok, false)
  await turns(10)
})

test('the page: the policy is written by the app page only, times stamped here, junk dropped', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const proj = w.ctx.openPage('project')
  proj.send({ op: 'savePolicy', patch: { trial: false } })
  await until(() => proj.posted.length === 1, 'refused')
  assert.equal(proj.posted[0].error, 'refused')
  assert.equal(w.appStorage.map.has('policy'), false)
  const page = w.ctx.openPage('app')
  page.send({ op: 'savePolicy', patch: 'off' })
  await until(() => page.posted.length === 1, 'bad')
  assert.equal(page.posted[0].error, 'bad request')
  page.send({ op: 'savePolicy', patch: { trial: false, trialOffAt: 1, sources: { 'bronos.gmail': { act: false, sessions: true, actAt: 5 } } } })
  await until(() => page.posted.length === 2, 'saved')
  assert.equal(page.posted[1].op, 'savedPolicy')
  const saved = w.appStorage.map.get('policy')
  assert.equal(saved.trial, false)
  assert.equal(saved.trialOffAt, w.clock.now())
  assert.deepEqual(saved.sources['bronos.gmail'], { act: false, sessions: true, actAt: 0, sessionsAt: w.clock.now() })
  assert.equal(page.posted[1].state.policy.trial, false)
  assert.ok(Array.isArray(page.posted[1].state.recent))
})

test('the page: a policy save while the settings are unreadable is refused with a reload hint, nothing written', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  w.appStorage.map.set('policy', 'garbage')
  const page = w.ctx.openPage('app')
  page.send({ op: 'savePolicy', patch: { trial: false } })
  await until(() => page.posted.length === 1, 'answer')
  assert.match(page.posted[0].error, /could not be read, so nothing was saved: reload the page/)
  assert.equal(w.appStorage.map.get('policy'), 'garbage')
})

test('the page: a URL with a user name, password or query is not saved; nothing of it is stored or posted back', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  for (const url of ['https://me:pw@host.example/v1', 'https://host.example/v1?key=sk-1', 'https://host.example/v1#t=1']) {
    const n = page.posted.length
    page.send({ op: 'saveModel', config: { provider: 'other', url } })
    await until(() => page.posted.length === n + 1, 'answer')
    assert.match(page.posted[n].error, /not saved: put the key in the API key field/)
  }
  page.send({ op: 'test', config: { provider: 'other', url: 'https://me:pw@host.example/v1' } })
  await until(() => page.posted.length === 4, 'test answer')
  assert.match(page.posted[3].error, /not saved/)
  assert.ok(!JSON.stringify(w.appStorage.map.get('model') || {}).includes('pw'))
})

test('the page shows the settings as stored now, and a read error gives no defaults and saves nothing', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  // Another window switched to Claude; this window's copy is up to a minute old.
  w.appStorage.map.set('model', { ...w.appStorage.map.get('model'), provider: 'claude' })
  page.send({ op: 'hello' })
  await until(() => page.posted.length === 1, 'state')
  assert.equal(page.posted[0].state.config.provider, 'claude')
  // This window takes Claude at its refresh; then the store cannot be read: it keeps Claude, never the defaults.
  await w.sec.refresh()
  w.appStorage.fail = (op, k) => op === 'get' && k === 'model'
  await w.sec.refresh()
  page.send({ op: 'state' })
  await until(() => page.posted.length === 2, 'state')
  assert.equal(page.posted[1].state.configUnread, true)
  assert.equal(page.posted[1].state.config.provider, 'claude', 'this window\'s last good copy')
  page.send({ op: 'saveModel', config: { firstRun: 'unread' } })
  await until(() => page.posted.length === 3, 'refused')
  assert.match(page.posted[2].error, /storage down/)
  w.appStorage.fail = null
  assert.notEqual(w.appStorage.map.get('model').firstRun, 'unread', 'nothing written')
})

test('an instructions Save carries the version it edited; one made elsewhere since is not overwritten', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  page.send({ op: 'hello' })
  await until(() => page.posted.length === 1, 'state')
  const top = (p) => (p.state.versions.global[0] || { n: 0 }).n
  const b0 = top(page.posted[0])
  const text = page.posted[0].state.instructions.global
  page.send({ op: 'saveIns', level: 'global', base: b0, text: text + '\n# Notes\nfrom the page\n' })
  await until(() => page.posted.length === 2, 'saved')
  assert.equal(page.posted[1].result.ok, true)
  const b1 = top(page.posted[1])
  assert.equal((await w.run(['instructions', 'set', '-'], { stdin: text + '\n# Notes\nfrom ccc\n' })).code, 0)
  page.send({ op: 'saveIns', level: 'global', base: b1, text: text + '\n# Notes\nstale page\n' })
  await until(() => page.posted.length === 3, 'refused')
  assert.equal(page.posted[2].changed, true)
  assert.match(page.posted[2].error, /changed elsewhere/)
  assert.match(page.posted[2].state.instructions.global, /from ccc/, 'the page is given the newer text')
  page.send({ op: 'revert', level: 'global', base: b1, n: b1 })
  await until(() => page.posted.length === 4, 'refused')
  assert.equal(page.posted[3].changed, true)
  page.send({ op: 'saveIns', level: 'global', base: top(page.posted[2]), text: text + '\n# Notes\nnow\n' })
  await until(() => page.posted.length === 5, 'saved')
  assert.equal(page.posted[4].result.ok, true)
})

test('the basis rests on the connectionId: another URL, model, provider, order or server keeps it (0.1.2 changed it)', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const b1 = w.sec.engine.basis()
  const page = w.ctx.openPage('app')
  const save = async (config) => {
    const n = page.posted.length
    page.send({ op: 'saveModel', config })
    await until(() => page.posted.length === n + 1, 'saved')
    assert.equal(page.posted[n].error, undefined)
    return page.posted[n].state
  }
  // 0.1.2's one-model fields (the old page): another server.
  await save({ provider: 'other', url: 'http://127.0.0.2:8000/v1' })
  assert.equal(w.sec.engine.basis(), b1)
  const s = await save({ provider: 'claude', claudeModel: 'opus' })
  assert.equal(w.sec.engine.basis(), b1)
  // A second server, then the two swapped, then the first removed.
  const first = s.config.servers[0]
  const two = await save({ servers: [first, { type: 'other', name: 'VM', url: 'http://192.168.1.10:8000/v1', model: 'qwen' }] })
  assert.equal(w.sec.engine.basis(), b1)
  await save({ servers: [two.config.servers[1], first] })
  assert.equal(w.sec.engine.basis(), b1)
  await save({ servers: [two.config.servers[1]] })
  assert.equal(w.sec.engine.basis(), b1)
  assert.equal(w.appStorage.map.get('model').connectionId, `other:http://127.0.0.1:8000:qwen-test`)
  // The instructions still re-judge.
  page.send({ op: 'saveIns', level: 'global', text: page.posted.at(-1).state.instructions.global + '\n# Notes\nx\n' })
  await until(() => page.posted.at(-1).op === 'savedIns', 'saved')
  assert.notEqual(w.sec.engine.basis(), b1)
})

test('Test right after the server comes up: no backoff carried from the window\'s model', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  w.server.health = () => ({ network: true })
  w.server.chat = () => ({ network: true })
  assert.equal((await w.sec.model.health()).state, 'down')
  w.server.health = () => ({ status: 200, json: { data: [{ id: 'qwen-test', context_length: 262144 }] } })
  w.server.chat = () => chatAnswer(verdict())
  const page = w.ctx.openPage('app')
  page.send({ op: 'test' })
  await until(() => page.posted.length === 1, 'test')
  assert.equal(page.posted[0].test.health.state, 'ready')
})

test('a model save carries the settings it edited; settings changed elsewhere since are not written back', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  page.send({ op: 'hello' })
  await until(() => page.posted.length === 1, 'state')
  const base = page.posted[0].state.configBase
  assert.equal(typeof base, 'string')
  // Another window switches to Claude meanwhile; this page, still showing Other, changes First run.
  w.appStorage.map.set('model', { ...w.appStorage.map.get('model'), provider: 'claude' })
  page.send({ op: 'saveModel', base, config: { ...page.posted[0].state.config, firstRun: 'unread3d' } })
  await until(() => page.posted.length === 2, 'refused')
  assert.equal(page.posted[1].changed, true)
  assert.match(page.posted[1].error, /changed elsewhere/)
  assert.equal(page.posted[1].state.config.provider, 'claude', 'the stored values, to show')
  assert.equal(w.appStorage.map.get('model').provider, 'claude', 'nothing written')
  assert.notEqual(w.appStorage.map.get('model').firstRun, 'unread3d')
  // With the base it was just given, the save goes through.
  page.send({ op: 'saveModel', base: page.posted[1].state.configBase, config: { firstRun: 'unread3d' } })
  await until(() => page.posted.length === 3, 'saved')
  assert.equal(page.posted[2].error, undefined)
  assert.equal(w.appStorage.map.get('model').firstRun, 'unread3d')
  assert.equal(w.appStorage.map.get('model').provider, 'claude')
})

test('a Save landing between the page state\'s reads never lets this page overwrite it', T, async () => {
  const w = makeWindow()
  await w.sec.ready
  const page = w.ctx.openPage('app')
  const { DEFAULT_TEXT } = require('../dist/lib/instructions')
  // While the state reads the global text, another window's Save lands (version, then text, as the store writes).
  const get = w.appStorage.get.bind(w.appStorage)
  let armed = true
  w.appStorage.get = async (k) => {
    const v = await get(k)
    if (armed && k === 'ins') {
      armed = false
      const n = (w.appStorage.map.get('ins:n') || 0) + 1
      const text = DEFAULT_TEXT + '\n# Notes\nfrom elsewhere\n'
      w.appStorage.map.set('ins:n', n)
      w.appStorage.map.set(`ins:v:${n}`, { text, at: 1, by: 'cli' })
      w.appStorage.map.set('ins', { text, at: 1, v: n })
    }
    return v
  }
  page.send({ op: 'state' })
  await until(() => page.posted.length === 1, 'state')
  const s = page.posted[0].state
  const base = (s.versions.global[0] || { n: 0 }).n
  page.send({ op: 'saveIns', level: 'global', base, text: s.instructions.global + '\n# Notes\nmine\n' })
  await until(() => page.posted.length === 2, 'answered')
  assert.match(w.appStorage.map.get('ins').text, /from elsewhere/, 'not overwritten')
})
