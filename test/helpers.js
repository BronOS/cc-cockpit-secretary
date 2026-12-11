'use strict'
// Fakes for the tests: a clock, a shared appStorage, a scripted OpenAI-compatible server (a fake `fetch`), a fake
// `claude` (a fake `ctx.exec`), feed providers and a ctx. No network, no real model, no sleeping: every timer runs
// on the fake clock. Each fake that could loop has a call cap, so a broken engine fails fast instead of spinning.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { start } = require('../dist/lib/plugin')

const turn = () => new Promise((r) => setImmediate(r))

/**
 * Spin the event loop until `pred()` holds, at most `limit` real ms (no timers of the plugin's). Bounded by time, not
 * by a count of turns: a session start reads real files, which under CPU load outlast any fixed count.
 */
async function until(pred, what = 'condition', limit = 5000) {
  const end = Date.now() + limit
  for (;;) {
    if (await pred()) return
    if (Date.now() >= end) break
    await turn()
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** Real milliseconds: the plugin's own clocks are fakes, this waits for real I/O to land. */
const realMs = (n) => new Promise((r) => setTimeout(r, n))

/**
 * Wait until `stamp()` reads the same in two rounds in a row (each: a few turns, `step()`, 2 real ms), at most
 * `limit` real ms. For an idle() whose work can wait on real files: a fixed count of turns returned early under load.
 */
async function settle(stamp, step = async () => {}, limit = 5000) {
  const end = Date.now() + limit
  let last = null
  let same = 0
  while (Date.now() < end) {
    await turns(10)
    await step()
    await realMs(2)
    const now = await stamp()
    same = now === last ? same + 1 : 0
    last = now
    if (same >= 2) return
  }
}

async function turns(n = 50) {
  for (let i = 0; i < n; i++) await turn()
}

/** A clock whose timers fire only on `advance`. */
function fakeClock(startAt = Date.UTC(2026, 11, 10, 12, 0, 0)) {
  let now = startAt
  let seq = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    pending: () => timers.size,
    /** Move time forward by `ms`, firing due timers in order, letting promises settle between them. */
    async advance(ms) {
      const end = now + ms
      for (let guard = 0; guard < 10000; guard++) {
        await turns(20)
        let next = null
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at || (t.at === next[1].at && id < next[0]))) next = [id, t]
        if (!next) break
        timers.delete(next[0])
        now = Math.max(now, next[1].at)
        next[1].fn()
      }
      now = end
      await turns(20)
    },
  }
}

/** An in-memory ctx.appStorage / ctx.storage; one shared by two windows stands for main's store. */
function fakeAppStorage() {
  const m = new Map()
  const s = {
    map: m,
    fail: null, // a function (op, key) -> true makes that call reject
    async get(k) {
      if (s.fail && s.fail('get', k)) throw new Error('storage down')
      return m.has(k) ? structuredClone(m.get(k)) : undefined
    },
    async set(k, v) {
      if (s.fail && s.fail('set', k)) throw new Error('storage down')
      if (typeof k !== 'string' || k.length < 1 || k.length > 200) throw new RangeError('bad key')
      m.set(k, structuredClone(v))
    },
    async delete(k) {
      m.delete(k)
    },
    async keys() {
      return [...m.keys()]
    },
    async increment(k, by = 1) {
      if (s.fail && s.fail('increment', k)) throw new Error('storage down')
      const cur = m.has(k) ? m.get(k) : 0
      if (typeof cur !== 'number') throw new Error(`${k} is not a number`)
      m.set(k, cur + by)
      return cur + by
    },
  }
  return s
}

/** The OpenAI-style answer body for a verdict object. */
const chatAnswer = (v, extra = {}) => ({
  status: 200,
  json: { object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: typeof v === 'string' ? v : JSON.stringify(v) } }], ...extra },
})
const verdict = (o = {}) => ({ group: 'today', keep: 'today', score: 50, actions: [], summary: 'Dana asks you to confirm the deploy.', reason: 'asks you something', due_text: '', ...o })

/**
 * A scripted OpenAI-compatible server behind a fake fetch. `srv.chat(body, n)` answers `{ status, json }`,
 * `{ hang: true }` (waits for the abort), `{ network: true }`, or a promise of one; `srv.health()` likewise.
 * `srv.chats` records every chat body, `srv.inflight` / `srv.maxInflight` count concurrent chats.
 */
function fakeServer(opts = {}) {
  const srv = {
    cap: opts.cap || 200,
    calls: [],
    chats: [],
    inflight: 0,
    maxInflight: 0,
    health: () => ({ status: 200, json: { data: [{ id: 'qwen-test', context_length: 262144 }] } }),
    chat: () => chatAnswer(verdict()),
  }
  srv.fetch = async (url, init = {}) => {
    if (srv.calls.length >= srv.cap) throw new Error('fake server: call cap reached (a loop?)')
    srv.calls.push({ url, init })
    const u = new URL(url)
    let a
    let chat = false
    if ((init.method || 'GET') === 'GET' && u.pathname.endsWith('/models')) a = await srv.health()
    else if (init.method === 'POST' && u.pathname.endsWith('/chat/completions')) {
      chat = true
      const body = JSON.parse(init.body)
      srv.chats.push(body)
      srv.inflight++
      srv.maxInflight = Math.max(srv.maxInflight, srv.inflight)
      try {
        a = await srv.chat(body, srv.chats.length - 1)
      } finally {
        srv.inflight--
      }
    } else a = { status: 404, json: {} }
    if (a && a.hang) {
      if (chat) srv.inflight++
      return new Promise((_, reject) => {
        const done = () => {
          if (chat) srv.inflight--
          reject(new Error('aborted'))
        }
        if (init.signal && init.signal.aborted) return done()
        if (init.signal) init.signal.addEventListener('abort', done)
      })
    }
    if (!a || a.network) throw new TypeError('fetch failed')
    const text = typeof a.raw === 'string' ? a.raw : JSON.stringify(a.json)
    return { status: a.status, text: async () => text }
  }
  return srv
}

/**
 * A fake `ctx.exec` standing for the claude CLI: `--help` answers `cl.help`, a judge run answers `cl.run(argv, opts, n)`
 * (default: the recorded answer from the real CLI). Records every call; capped.
 */
function fakeClaude(opts = {}) {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-answer.json'), 'utf8'))
  const cl = {
    cap: opts.cap || 100,
    calls: [],
    runs: [],
    help: `Usage: claude [options]
  -p, --print                         Print response and exit
  --restricted                        Restricted mode
  --safe-mode                         No plugins, hooks or CLAUDE.md
  --strict-mcp-config                 Only MCP servers from --mcp-config
  --tools <tools...>                  Built-in tools
  --permission-prompts <mode>         Prompt mode
  --no-session-persistence            Do not save the session
  --output-format <format>            text, json, stream-json
  --json-schema <schema>              Structured output
  --system-prompt <prompt>            System prompt
  --model <model>                     Model
  --effort <level>                    Effort
`,
    fixture,
    run: () => ({ code: 0, stdout: JSON.stringify(fixture), stderr: '' }),
  }
  cl.exec = async (argv, o = {}) => {
    if (cl.calls.length >= cl.cap) throw new Error('fake claude: call cap reached (a loop?)')
    cl.calls.push({ argv: [...argv], opts: o })
    if (argv[1] === '--help') return typeof cl.help === 'string' ? { code: 0, stdout: cl.help, stderr: '' } : cl.help
    cl.runs.push({ argv: [...argv], opts: o })
    const r = await cl.run(argv, o, cl.runs.length - 1)
    if (r && r.throw) throw r.throw
    return r
  }
  return cl
}

/** One feed provider: `items`, `features`, `content(id)` (default: one part, rev from the item). */
function fakeSource(pluginId, items = [], opts = {}) {
  const src = {
    pluginId,
    items: items.map((i) => ({ ...i })),
    features: opts.features || ['content'],
    state: 'ok',
    contentCalls: [],
    acts: [],
    actResult: null, // a function (id, action) -> answer, to script refusals
    onChange: null, // set by makeWindow: emits the source's `item` event
    content:
      opts.content ||
      ((id) => {
        const it = src.items.find((x) => x.id === id)
        return it ? { rev: it.rev, parts: [{ from: 'Dana', time: it.time, text: `Full text of ${id}` }] } : null
      }),
  }
  src.handle = {
    // The source's act: markRead / markUnread flip `read` and the offered action (as Gmail, Chat and Jira do,
    // with the rev unchanged), then the source tells its change as an `item` event.
    act: async (id, action) => {
      src.acts.push({ id, action })
      if (src.acts.length > 200) throw new Error('fake source: act call cap reached (a loop?)')
      if (src.actResult) return src.actResult(id, action)
      const it = src.items.find((x) => x.id === id)
      if (!it || !(it.actions || []).some((a) => a.id === action)) return { ok: false, message: 'not offered' }
      if (action === 'markRead' || action === 'markUnread') {
        it.read = action === 'markRead'
        it.actions = (it.actions || []).map((a) => (a.id === action ? (action === 'markRead' ? { id: 'markUnread', label: 'Mark unread' } : { id: 'markRead', label: 'Mark read' }) : a))
      }
      if (src.onChange) src.onChange({ ...it })
      return { ok: true }
    },
    describe: async () => ({ label: pluginId, kind: 'mail' }),
    features: async () => [...src.features],
    snapshot: async () => ({ items: src.items.map((i) => ({ ...i })), state: src.state }),
    content: async (id) => {
      src.contentCalls.push(id)
      if (src.contentCalls.length > 500) throw new Error('fake source: content call cap reached (a loop?)')
      return src.content(id)
    },
  }
  return src
}

/** `useAll('inbox-feed')` over fake sources: `add`, `remove`, `emit(pluginId, event, data)`. */
function fakeFeedSet(sources = []) {
  const list = [...sources]
  const listeners = new Map()
  const changes = new Set()
  return {
    providers: () => list.map((s) => ({ pluginId: s.pluginId, handle: s.handle })),
    on(event, l) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(l)
      return () => listeners.get(event).delete(l)
    },
    onChange(l) {
      changes.add(l)
      return () => changes.delete(l)
    },
    add(s) {
      list.push(s)
      for (const l of changes) l()
    },
    remove(id) {
      const i = list.findIndex((s) => s.pluginId === id)
      if (i >= 0) list.splice(i, 1)
      for (const l of changes) l()
    },
    emit(pluginId, event, data) {
      for (const l of listeners.get(event) || []) l(structuredClone(data), pluginId)
    },
  }
}

const roots = []
const windows = []
function tempDir() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'))
  roots.push(r)
  return r
}

function fakeCtx({ appStorage, storage, set, exec, secrets, dataDir, projectDir, used }) {
  const ctx = {
    api: 1,
    pluginId: 'bronos.secretary',
    projectDir,
    dataDir,
    appStorage,
    storage,
    exec,
    lines: [],
    emitted: [],
    placed: [],
    started: [],
    notices: [],
    provided: {},
    commands: {},
    pages: [],
  }
  ctx.log = { info: (...a) => ctx.lines.push(a.join(' ')), warn: (...a) => ctx.lines.push(a.join(' ')), error: (...a) => ctx.lines.push(a.join(' ')) }
  const sec = secrets || new Map()
  ctx.secretsMap = sec
  ctx.secrets = {
    get: async (k) => sec.get(k),
    set: async (k, v) => void sec.set(k, v),
    delete: async (k) => void sec.delete(k),
    keys: async () => [...sec.keys()],
  }
  ctx.services = {
    useAll(name) {
      if (name !== 'inbox-feed') throw new Error(`useAll(${name})`)
      return set
    },
    provide(name, impl) {
      ctx.provided[name] = impl
    },
    // As the app's registry: `provider` names the plugin a call would reach (null: none), `use` throws for a name
    // not in uses, and a call with no provider rejects. `used`: { jira: fakeJira(), ... }, read on every call.
    provider(name) {
      if (name !== 'jira' && name !== 'calendar') throw new Error(`services.provider: "${name}" is not in services.uses`)
      const u = used && used[name]
      return u ? u.pluginId : null
    },
    use(name) {
      if (name !== 'jira' && name !== 'calendar') throw new Error(`plugin bronos.secretary does not declare service "${name}" in services.uses`)
      return new Proxy(Object.create(null), {
        get: (_t, prop) => {
          if (typeof prop === 'symbol' || prop === 'then') return undefined
          return async (...args) => {
            const u = used && used[name]
            if (!u) throw new Error(`no provider for "${name}"`)
            return u.handle[prop](...args)
          }
        },
      })
    },
    emit(name, event, data) {
      if (name === 'inbox-placement') return void ctx.placed.push({ event, data: structuredClone(data) })
      if (name === 'autopilot') return void ctx.started.push({ event, data: structuredClone(data) })
      if (name !== 'inbox-annotate') throw new Error(`emit on ${name}`)
      ctx.emitted.push({ event, data: structuredClone(data) })
    },
  }
  ctx.notify = async (text) => {
    ctx.notices.push(text)
    return { clicked: false }
  }
  ctx.cli = {
    register(name, h) {
      ctx.commands[name] = h
      return () => {}
    },
  }
  ctx.settingsPage = {
    onOpen(fn) {
      ctx.openPage = (scope = 'app') => {
        const page = { scope, posted: [], listeners: [], closers: [] }
        page.post = (m) => page.posted.push(structuredClone(m))
        page.onMessage = (l) => page.listeners.push(l)
        page.onClose = (l) => page.closers.push(l)
        page.send = (m) => page.listeners.forEach((l) => l(structuredClone(m)))
        page.close = () => page.closers.forEach((l) => l())
        fn(page)
        ctx.pages.push(page)
        return page
      }
      return () => {}
    },
  }
  return ctx
}

const OTHER = { provider: 'other', url: 'http://127.0.0.1:8000/v1', model: 'qwen-test', firstRun: 'all' }

/**
 * One simulated window: its ctx, fakes and `start`'s instance. Options: `sources`, `appStorage` (share one for two
 * windows), `storage` (the project's), `server`, `claude`, `clock`, `model` (the stored settings; default: Other,
 * first run reads everything), `instructions` (global text to store first).
 */
function makeWindow(opts = {}) {
  const clock = opts.clock || fakeClock()
  const server = opts.server || fakeServer()
  const claude = opts.claude || fakeClaude()
  const set = fakeFeedSet(opts.sources || [])
  for (const s of opts.sources || []) s.onChange = (it) => set.emit(s.pluginId, 'item', it)
  const appStorage = opts.appStorage || fakeAppStorage()
  if (!appStorage.map.has('model') || opts.model) appStorage.map.set('model', { ...OTHER, ...(opts.model || {}) })
  if (opts.instructions) appStorage.map.set('ins', { text: opts.instructions, at: 0, v: 1 })
  const ctx = fakeCtx({ appStorage, storage: opts.storage || fakeAppStorage(), set, exec: claude.exec, dataDir: tempDir(), projectDir: opts.projectDir || '/projects/demo', used: opts.used })
  if (opts.sessions) ctx.sessions = opts.sessions
  // The schema settings as core gives them: a frozen snapshot replaced on a save, and the listeners told after it.
  const settingsListeners = []
  ctx.settings = Object.freeze({ app: Object.freeze({ ...(opts.settings || {}) }), project: Object.freeze({}) })
  ctx.onSettingsChange = (fn) => {
    settingsListeners.push(fn)
    return () => settingsListeners.splice(settingsListeners.indexOf(fn), 1)
  }
  let n = 0
  const sec = start(ctx, { clock, fetch: server.fetch, rand: () => `${String(++n).padStart(12, '0')}` })
  const w = {
    ctx,
    server,
    claude,
    set,
    clock,
    sec,
    appStorage,
    annotate: ctx.provided['inbox-annotate'],
    annotations: () => ctx.emitted.filter((e) => e.event === 'annotation').map((e) => e.data),
    events: (name) => ctx.emitted.filter((e) => e.event === name).map((e) => e.data),
    /** The last annotation emitted for (source, id). */
    last(source, id) {
      const list = w.annotations().filter((a) => a.source === source && a.id === id)
      return list[list.length - 1]
    },
    labels: (source, id) => (w.last(source, id) || { labels: [] }).labels,
    /** The last placement sent for (source, id), from a `placement` event or a `sync`. */
    placement(source, id) {
      let p
      for (const e of ctx.placed) {
        if (e.event === 'placement' && e.data.source === source && e.data.id === id) p = e.data
        if (e.event === 'sync') p = e.data.placements.find((x) => x.source === source && x.id === id) || p
      }
      return p
    },
    lastSync: () => [...ctx.placed].reverse().find((e) => e.event === 'sync'),
    placement$: (name) => ctx.placed.filter((e) => e.event === name).map((e) => e.data),
    run: (argv, call = {}) => ctx.commands.secretary(argv, { stdin: '', cwd: '/', ...call }),
    /** Call snapshot() (as Inbox does) and let the work run. */
    async collect() {
      await sec.ready
      const snap = await w.annotate.snapshot()
      await turns(100)
      return snap
    },
    dispose: () => sec.dispose(),
    /** A save of the app's schema settings (Settings › Plugins or `ccc plugin config`). */
    setSettings(app) {
      ctx.settings = Object.freeze({ app: Object.freeze({ ...app }), project: Object.freeze({}) })
      for (const fn of [...settingsListeners]) fn(ctx.settings)
    },
  }
  windows.push(w)
  return w
}

function cleanup() {
  for (const w of windows.splice(0)) {
    try {
      w.sec.dispose()
    } catch {}
  }
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true })
}

const item = (id, rev, time, extra = {}) => ({ id, rev, time, title: `Title ${id}`, preview: `Preview of ${id}`, read: false, actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }], ...extra })

/** Act live: Trial off, every source on (the stored policy), and the source first seen 10 minutes ago. */
function goLive(appStorage, clock, sources = ['mail'], projectDir = '/projects/demo') {
  const { h } = require('../dist/lib/util')
  appStorage.map.set('policy', { v: 1, trial: false, trialOffAt: clock.now() - 20 * 60000, sources: {} })
  for (const s of sources) appStorage.map.set(`b:${h(projectDir, s)}`, { at: clock.now() - 10 * 60000 })
}

module.exports = { goLive, until, turns, settle, fakeClock, fakeAppStorage, fakeServer, fakeClaude, fakeSource, fakeFeedSet, fakeCtx, makeWindow, cleanup, item, chatAnswer, verdict, tempDir, OTHER }
