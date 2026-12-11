'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { createModel, baseUrl, isLoopback, configOf, samplingOf, CLAUDE_FIXED } = require('../dist/lib/model')
const { fakeClaude, fakeServer, fakeClock, chatAnswer, verdict, tempDir, cleanup } = require('./helpers')
const { afterEach } = require('node:test')

afterEach(cleanup)
const req = { system: 'SYS', user: 'USER TEXT', schema: { type: 'object' } }

function claudeModel(cl, extra = {}) {
  const clock = fakeClock()
  return { clock, m: createModel({ provider: 'claude', claudeModel: 'sonnet', claudeEffort: 'medium', ...extra }, { exec: cl.exec, clock, dataDir: tempDir() }) }
}

test('Claude: the locked-down argv, the item on stdin only, an empty cwd, the recorded answer parsed', T, async () => {
  const cl = fakeClaude()
  const { m } = claudeModel(cl)
  const r = await m.judge(req)
  assert.equal(r.ok, true)
  assert.equal(r.json.group, 'filed')
  const run = cl.runs[0]
  assert.deepEqual(run.argv.slice(0, 1 + CLAUDE_FIXED.length), ['claude', ...CLAUDE_FIXED])
  assert.deepEqual(run.argv.slice(-4), ['--model', 'sonnet', '--effort', 'medium'])
  assert.ok(run.argv.includes('--safe-mode') && run.argv.includes('--no-session-persistence'))
  assert.ok(!run.argv.some((a) => a.includes('USER TEXT')), 'the item never goes in argv')
  assert.equal(run.opts.stdin, 'USER TEXT')
  assert.match(run.opts.cwd, /claude-cwd$/)
})

test('Claude: a help text missing any flag refuses without spawning a judge run', T, async () => {
  const cl = fakeClaude()
  cl.help = cl.help.replace('--safe-mode', '--other-mode')
  const { m } = claudeModel(cl)
  const r = await m.judge(req)
  assert.deepEqual([r.ok, r.kind], [false, 'refused'])
  assert.match(r.reason, /--safe-mode/)
  assert.equal(cl.runs.length, 0)
  const h = await m.health()
  assert.equal(h.state, 'misconfigured')
  assert.match(h.reason, /--safe-mode/)
})

test('Claude: help is cached for 10 minutes and read again after a non-zero exit', T, async () => {
  const cl = fakeClaude()
  const { m, clock } = claudeModel(cl)
  await m.judge(req)
  await m.judge(req)
  assert.equal(cl.calls.filter((c) => c.argv[1] === '--help').length, 1)
  cl.run = () => ({ code: 1, stdout: '', stderr: 'x' })
  await m.judge(req)
  cl.run = () => ({ code: 0, stdout: JSON.stringify(cl.fixture), stderr: '' })
  await m.judge(req)
  assert.equal(cl.calls.filter((c) => c.argv[1] === '--help').length, 2)
  await clock.advance(11 * 60000)
  await m.judge(req)
  assert.equal(cl.calls.filter((c) => c.argv[1] === '--help').length, 3)
})

test('Claude: is_error is invalid; twice in a row is down with backoff', T, async () => {
  const cl = fakeClaude()
  cl.run = () => ({ code: 0, stdout: JSON.stringify({ ...cl.fixture, is_error: true, subtype: 'error_during_execution' }) })
  const { m } = claudeModel(cl)
  assert.equal((await m.judge(req)).kind, 'invalid')
  assert.equal((await m.judge(req)).kind, 'down')
  const runs = cl.runs.length
  assert.equal((await m.judge(req)).kind, 'down', 'backing off: no spawn')
  assert.equal(cl.runs.length, runs)
  assert.equal((await m.health()).state, 'down')
})

test('Claude: model and effort only from the closed lists', T, () => {
  const c = configOf({ provider: 'claude', claudeModel: 'opus; rm -rf', claudeEffort: 'max' }).servers[0]
  assert.equal(c.claudeModel, 'haiku')
  assert.equal(c.claudeEffort, 'low')
})

test('Other: URLs, loopback and sendsTo', T, () => {
  assert.equal(baseUrl('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1')
  assert.equal(baseUrl('https://h.example/api/v1/chat/completions'), 'https://h.example/api/v1')
  assert.equal(baseUrl('file:///etc/passwd'), null)
  assert.equal(baseUrl('http://user:pw@h/v1'), null)
  assert.ok(isLoopback('localhost') && isLoopback('127.0.0.5') && isLoopback('[::1]'))
  assert.ok(!isLoopback('10.0.0.1') && !isLoopback('127.0.0.256'))
  const d = (url) => createModel({ provider: 'other', url, model: 'm' }, { fetch() {} }).describe().sendsTo
  assert.equal(d('http://127.0.0.1:8000/v1'), null)
  assert.equal(d('https://openrouter.example/api/v1'), 'openrouter.example')
})

test('Other: the request shape, the qwen sampling, the key, redirect refused', T, async () => {
  const srv = fakeServer()
  srv.chat = () => chatAnswer(verdict())
  const m = createModel({ provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'Qwen4-test' }, { fetch: srv.fetch, secrets: { get: async (k) => ({ apiKey: 'sk-test', apiKeyOrigin: 'http://127.0.0.1:8000' })[k] }, clock: fakeClock() })
  const r = await m.judge(req)
  assert.equal(r.ok, true)
  const call = srv.calls[0]
  assert.equal(call.url, 'http://127.0.0.1:8000/v1/chat/completions')
  assert.equal(call.init.redirect, 'error')
  assert.equal(call.init.headers.authorization, 'Bearer sk-test')
  const body = srv.chats[0]
  assert.equal(body.top_k, 20)
  assert.equal(body.reasoning_effort, 'none')
  assert.equal(body.response_format.type, 'json_schema')
  assert.deepEqual(samplingOf('gpt-x'), { temperature: 0.2 })
})

test('Other: a 400 to response_format is sent again without it once, and remembered for the window', T, async () => {
  const srv = fakeServer()
  srv.chat = (b) => (b.response_format ? { status: 400, json: { error: 'no' } } : chatAnswer(verdict()))
  const m = createModel({ provider: 'other', url: 'http://h.example/v1', model: 'm' }, { fetch: srv.fetch, clock: fakeClock() })
  assert.equal((await m.judge(req)).ok, true)
  assert.equal((await m.judge(req)).ok, true)
  assert.equal(srv.chats.length, 3)
  assert.ok(!srv.chats[2].response_format)
  // Another model on the same server is asked with the schema again.
  const m2 = createModel({ provider: 'other', url: 'http://h.example/v1', model: 'other-model' }, { fetch: srv.fetch, clock: fakeClock() })
  await m2.judge(req)
  assert.ok(srv.chats[3].response_format)
})

test('Claude: a run past its timeout (ctx.exec resolves code null) is a timeout', T, async () => {
  const cl = fakeClaude()
  cl.run = () => ({ code: null, stdout: '', stderr: '' })
  const { m } = claudeModel(cl)
  assert.equal((await m.judge(req)).kind, 'timeout')
})

test('a passing health check does not end the backoff doubling; an answer does', T, async () => {
  const srv = fakeServer()
  const clock = fakeClock()
  srv.chat = () => ({ status: 503, json: {} })
  const m = createModel({ provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'm' }, { fetch: srv.fetch, clock })
  const waits = []
  for (let i = 0; i < 5; i++) {
    await m.judge(req)
    waits.push(m.state().downUntil - clock.now())
    await clock.advance(waits[i])
    assert.equal((await m.health()).state, 'ready')
  }
  assert.deepEqual(waits, [2000, 4000, 8000, 16000, 32000])
  srv.chat = () => chatAnswer(verdict())
  assert.equal((await m.judge(req)).ok, true)
  srv.chat = () => ({ status: 503, json: {} })
  await m.judge(req)
  assert.equal(m.state().downUntil - clock.now(), 2000)
})

test('Other: a cut answer is invalid; 5xx and network errors are down; a hang times out', T, async () => {
  const srv = fakeServer()
  const clock = fakeClock()
  const m = createModel({ provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'm' }, { fetch: srv.fetch, clock })
  srv.chat = () => ({ status: 200, json: { choices: [{ finish_reason: 'length', message: { content: '{' } }] } })
  assert.equal((await m.judge(req)).kind, 'invalid')
  srv.chat = () => ({ status: 200, raw: 'x'.repeat(1024 * 1024 + 10) })
  assert.equal((await m.judge(req)).kind, 'invalid', 'over 1 MiB')
  srv.chat = () => ({ status: 503, json: {} })
  assert.equal((await m.judge(req)).kind, 'down')
  await clock.advance(10000)
  srv.chat = () => ({ hang: true })
  const p = m.judge({ ...req, timeoutMs: 1000 })
  await clock.advance(1500)
  assert.equal((await p).kind, 'timeout')
})

test('Other: health reads /models, the context it reports, and names a bad key', T, async () => {
  const srv = fakeServer()
  srv.health = () => ({ status: 200, json: { data: [{ id: 'm', context_length: 8000 }] } })
  const m = createModel({ provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'm' }, { fetch: srv.fetch, clock: fakeClock() })
  assert.equal((await m.health()).state, 'ready')
  assert.equal(m.budgetTokens(), 6000)
  srv.health = () => ({ status: 401, json: {} })
  assert.equal((await m.health()).state, 'misconfigured')
  assert.equal((await createModel({ provider: 'other', url: 'ftp://x', model: 'm' }, { fetch: srv.fetch }).health()).state, 'misconfigured')
  assert.equal((await createModel({ provider: 'other', url: 'http://127.0.0.1:8000/v1', model: '' }, { fetch: srv.fetch }).health()).state, 'misconfigured')
})

test('the key goes only to the origin it was entered for, plain http to another machine included', T, async () => {
  const secretsFor = (origin) => ({ get: async (k) => ({ apiKey: 'sk-test', apiKeyOrigin: origin })[k] })
  const run = async (url, origin) => {
    const srv = fakeServer()
    srv.chat = () => chatAnswer(verdict())
    const m = createModel({ provider: 'other', url, model: 'm' }, { fetch: srv.fetch, secrets: secretsFor(origin), clock: fakeClock() })
    const r = await m.judge(req)
    const h = await m.health()
    return { r, h, sent: srv.calls.filter((c) => c.init.headers && c.init.headers.authorization).length, calls: srv.calls.length }
  }
  // The URL changed to another server: nothing is sent there, the key least of all, and the status says why.
  const moved = await run('https://evil.example/v1', 'https://openrouter.example')
  assert.deepEqual([moved.r.ok, moved.r.kind, moved.calls], [false, 'refused', 0])
  assert.equal(moved.h.state, 'misconfigured')
  assert.match(moved.h.reason, /entered for another server/)
  // A key stored before keys were tied to a server (no origin) is not sent either.
  assert.equal((await run('https://openrouter.example/api/v1', undefined)).calls, 0)
  // Plain http to another machine, at the key's own origin: sent (the page warns; the person decides).
  const lan = await run('http://192.168.1.10:8000/v1', 'http://192.168.1.10:8000')
  assert.equal(lan.r.ok, true)
  assert.ok(lan.sent >= 1)
  // ...but still never to another origin over it.
  assert.equal((await run('http://192.168.1.10:8000/v1', 'http://192.168.1.11:8000')).calls, 0)
  // Its own https origin: sent.
  const ok = await run('https://openrouter.example/api/v1', 'https://openrouter.example')
  assert.equal(ok.r.ok, true)
  assert.ok(ok.sent >= 1)
})

test('another window saved another server: this window sends nothing to the old one and refreshes', T, async () => {
  const srv = fakeServer()
  srv.chat = () => chatAnswer(verdict())
  let stored = { provider: 'other', url: 'https://y.example/v1', model: 'm' }
  let changed = 0
  const m = createModel({ provider: 'other', url: 'https://x.example/v1', model: 'm' }, { fetch: srv.fetch, clock: fakeClock(), fresh: async () => stored, changed: () => changed++ })
  const r = await m.judge(req)
  assert.equal(r.ok, false)
  assert.equal(srv.calls.length, 0)
  assert.equal(changed, 1)
  stored = { provider: 'other', url: 'https://x.example/v1', model: 'm' }
  assert.equal((await m.judge(req)).ok, true)
})
