'use strict'
// The storage fakes of the Autopilot ports' tests, copied from Autopilot's test/fakes.js (cc-cockpit-autopilot 0.5.0,
// MIT, same author) so the ported cases run as they did: `fakeStorage` (ctx.storage) and `fakeAppStorage`
// (ctx.appStorage, with `increment` atomic as main's and `calls` counting every call). Plus a call cap: a claim or a
// sweep that loops fails in a moment instead of spinning.

const NOW = Date.parse('2026-11-03T12:42:00Z')
const MIN = 60000
const HOUR = 60 * MIN
const CALL_CAP = 100000

/** The per-project store (ctx.storage). */
function fakeStorage() {
  const store = new Map()
  return {
    map: store,
    async get(k) {
      return store.has(k) ? structuredClone(store.get(k)) : undefined
    },
    async set(k, v) {
      if (typeof k !== 'string' || !k || k.length > 200) throw new Error(`bad storage key ${k}`)
      if (JSON.stringify(v).length > 1024 * 1024) throw new RangeError('value over 1 MiB')
      store.set(k, structuredClone(v))
    },
    async delete(k) {
      store.delete(k)
    },
    async keys() {
      return [...store.keys()]
    },
  }
}

/**
 * The app-wide store (ctx.appStorage): like ctx.storage, plus `increment`, atomic as main's (read and
 * write in one step, no await between), so two hosts sharing one store race the way two windows do.
 * `calls` counts every call (the claims' cost); `failing`: every call rejects (main gone).
 */
function fakeAppStorage() {
  const st = fakeStorage()
  st.calls = 0
  st.failing = false
  const count = () => {
    if (++st.calls > CALL_CAP) throw new Error('fake appStorage: call cap reached (a loop?)')
  }
  for (const name of ['get', 'set', 'delete', 'keys']) {
    const f = st[name].bind(st)
    st[name] = async (...a) => {
      count()
      if (st.failing) throw new Error('appStorage is not answering')
      return f(...a)
    }
  }
  st.increment = async (k, by = 1) => {
    count()
    if (st.failing) throw new Error('appStorage is not answering')
    const cur = st.map.has(k) ? st.map.get(k) : 0
    if (typeof cur !== 'number') throw new TypeError(`${k} is not a number`)
    st.map.set(k, cur + by)
    return cur + by
  }
  return st
}

// ---- the sessions harness: sessions.js over a fake ctx.sessions, one fake feed, a playbooks folder ----
//
// Autopilot's host tests drove createAutopilot with a rules file; the same cases here drive createSessions with what
// the actor hands it: a playbook pick for an item rev that passed gates 1-6 (`push` stands for one verdict per new rev
// picking the playbook, once per (item, rev, playbook) as the ledger's take allows). `ctx.sessions` follows
// Autopilot's fake (cc-cockpit 0.11's SessionInfo: a new tab listed at once, `starting`, `typed: false`; `noTyped` for
// an older app). Every fake that could loop has a call cap; every name here is example data.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SRC = 'bronos.jira'
const PROJECT = '/work/a'
const PLAYBOOK_BODY = '# Check the site\nOpen the status page and report.\n'
const FAKE_CAP = 300

/** A v2 FeedItem (Autopilot's fakes' `item`, with Secretary's fields). */
function feedItem(id, o = {}) {
  return {
    id,
    rev: o.rev || `${id}-r1`,
    title: o.title || `Item ${id}`,
    time: o.time === undefined ? NOW - HOUR : o.time,
    read: o.read === undefined ? false : o.read,
    from: { name: o.from || 'Ann Example' },
    actions: [{ id: 'open', label: 'Open' }],
    ...(o.extra || {}),
  }
}

/** A playbooks folder: `playbooks` maps a name to its file text (front matter and body); `base` is base.md or none. */
function playbooksFolder(playbooks = { down: `---\nperDay: 100\ncooldownMinutes: 0\n---\n${PLAYBOOK_BODY}` }, base = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-pb-'))
  fs.mkdirSync(path.join(dir, 'playbooks'))
  for (const [name, text] of Object.entries(playbooks)) fs.writeFileSync(path.join(dir, 'playbooks', `${name}.md`), text)
  if (base !== null) fs.writeFileSync(path.join(dir, 'base.md'), base)
  return dir
}

/** ctx.sessions as cc-cockpit 0.11 answers it, with the test's levers. */
function fakeSessions(opts = {}) {
  const s = { list: [], opened: [], sent: [], listeners: [], openError: null, sendError: null, openHold: null, calls: 0 }
  const count = () => {
    if (++s.calls > FAKE_CAP) throw new Error('fake sessions: call cap reached (a loop?)')
  }
  s.emit = () => {
    for (const fn of [...s.listeners]) fn(structuredClone(s.list))
  }
  s.api = {
    async open(o) {
      count()
      if (s.openError) throw new Error(s.openError)
      if (s.openHold) {
        const gate = s.openHold
        s.openHold = null
        await gate
      }
      s.opened.push(structuredClone(o))
      const tabId = `tab-${s.opened.length}`
      s.list.push({ tabId, status: 'starting', cwd: o.cwd, ...(opts.noTyped ? {} : { typed: false }) })
      queueMicrotask(() => s.emit())
      return { tabId }
    },
    async send(tabId, text) {
      count()
      const t = s.list.find((x) => x.tabId === tabId)
      if (s.sendError) {
        const m = s.sendError
        s.sendError = null
        throw new Error(m)
      }
      if (!t) throw new Error('unknown tab')
      if (t.typed === true) throw new Error('the person is typing in this tab')
      s.sent.push({ tabId, text, status: t.status })
    },
    list: async () => {
      count()
      return structuredClone(s.list)
    },
    onChange(fn) {
      s.listeners.push(fn)
      return () => s.listeners.splice(s.listeners.indexOf(fn), 1)
    },
  }
  /** Make the next open() wait until the returned `release()`. */
  s.holdOpen = () => {
    let release
    s.openHold = new Promise((r) => (release = r))
    return () => release()
  }
  s.set = (tabId, patch) => {
    const t = s.list.find((x) => x.tabId === tabId)
    if (!t) throw new Error(`no tab ${tabId}`)
    Object.assign(t, patch)
    s.emit()
  }
  s.add = (info) => {
    s.list.push({ status: 'waiting', typed: false, ...info })
    s.emit()
  }
  s.close = (tabId) => {
    s.list = s.list.filter((x) => x.tabId !== tabId)
    s.emit()
  }
  return s
}

/** The live policy the harness starts with: Trial off, the source's sessions on, `down` in investigate mode. */
const livePolicy = (o = {}) => ({ v: 1, trial: false, trialOffAt: 0, sources: { [SRC]: { act: true, sessions: true } }, playbooks: { down: { mode: 'investigate' } }, ...o })

/**
 * One window's sessions part. `o`: `appStorage` (share one for two windows), `storage` (the project's), `project`,
 * `folder` (a playbooks folder), `policy` (stored; `null`: none), `settings` (project fields over `sessionsHere:
 * true`), `items`, `records` (stored runs before start), `sessions` (listed tabs before start), `noTyped`, `clock`.
 */
async function sessionsSetup(o = {}) {
  const { createSessions } = require('../dist/lib/sessions')
  const { readPolicy } = require('../dist/lib/policy')
  const RUNS = require('../dist/lib/autopilot/runs')
  const { fakeClock, settle } = require('./helpers')
  const clock = o.clock || fakeClock(NOW)
  const appStorage = o.appStorage || fakeAppStorage()
  const storage = o.storage || fakeStorage()
  const folder = o.folder || playbooksFolder()
  const ownFolder = !o.folder
  if (o.policy !== null && !appStorage.map.has('policy')) appStorage.map.set('policy', o.policy || livePolicy())
  if (o.records) await storage.set(RUNS.KEY, o.records)
  const settings = { app: { playbooksFolder: folder }, project: { sessionsHere: true, maxRunning: 3, ...(o.settings || {}) } }
  const sess = fakeSessions({ noTyped: o.noTyped })
  for (const x of o.sessions || []) sess.list.push(x)
  const feed = { items: o.items || [], parts: {}, contentError: null }
  const sources = {
    get: (pid) => (pid === SRC ? { pluginId: SRC, features: new Set(feed.noContent ? [] : ['content']), items: feed.items.map((i) => ({ ...i })) } : null),
    handle: (pid) =>
      pid === SRC
        ? {
            content: async (id) => {
              // A test's hook into the read (something landing while it is awaited).
              if (typeof feed.onContent === 'function') await feed.onContent(id)
              if (feed.contentError) throw new Error(feed.contentError)
              const it = feed.items.find((x) => x.id === id)
              return it ? { rev: it.rev, parts: feed.parts[id] || [{ from: 'Ann Example', time: it.time, text: `Full text of ${id}` }] } : null
            },
          }
        : null,
  }
  const entries = []
  const notices = []
  const s = createSessions({
    sessions: sess.api,
    appStorage,
    storage,
    settings: () => settings,
    readPolicy: () => readPolicy(appStorage),
    sources: () => sources,
    appendLog: async (list) => {
      entries.push(...list)
    },
    notify: async (text) => {
      notices.push(text)
    },
    clock,
    projectDir: o.project || PROJECT,
    ...(o.readRule ? { readRule: o.readRule } : {}),
  })
  await s.ready
  const taken = new Set()
  const t = { s, sess, clock, appStorage, storage, feed, settings, folder, notices, entries, answers: [] }
  // Settled when what a test reads stops changing (a start reads real files, so a count of turns is not enough).
  t.idle = () => settle(() => JSON.stringify([sess.opened.length, sess.sent.length, entries.length, notices.length, s.runs.queued().length, s.runs.list().length]), () => s.idle())
  /**
   * New feed items: the feed's change first (updates into open tabs), then one verdict per new rev that picks
   * `pick` (default `down`; `null`: no pick). Each start's answer is kept in `t.answers`.
   */
  t.push = async (items, { pick = 'down' } = {}) => {
    feed.items = items
    s.onFeed(SRC)
    await t.idle()
    for (const it of items) {
      const k = `${it.id}|${it.rev}|${pick}`
      if (!pick || taken.has(k)) continue
      taken.add(k)
      t.answers.push(await s.start({ source: SRC, item: it, name: pick }))
    }
    await t.idle()
  }
  t.set = async (tabId, patch) => {
    sess.set(tabId, patch)
    await t.idle()
  }
  t.close = async (tabId) => {
    sess.close(tabId)
    await t.idle()
  }
  t.tick = async (scheduled = false) => {
    await s.tick(scheduled)
    await t.idle()
  }
  /** The log, newest first (Autopilot's `state.recent()`). */
  t.log = () => [...entries].reverse()
  t.policy = (p) => appStorage.map.set('policy', p)
  t.done = async () => {
    await s.dispose()
    if (ownFolder) fs.rmSync(folder, { recursive: true, force: true })
  }
  return t
}

/** Two windows of two projects over one app store and one playbooks folder. */
async function sessionsWindows(o = {}) {
  const appStorage = fakeAppStorage()
  const folder = o.folder || playbooksFolder()
  const { fakeClock } = require('./helpers')
  const clock = fakeClock(NOW)
  const a = await sessionsSetup({ ...o, appStorage, folder, clock, project: '/work/a' })
  const b = await sessionsSetup({ ...o, appStorage, folder, clock, project: '/work/b' })
  return {
    a,
    b,
    appStorage,
    clock,
    /** The same items reach both windows (a first). */
    both: async (items, opts) => {
      await a.push(items, opts)
      await b.push(items, opts)
    },
    claimKeys: () => [...appStorage.map.keys()].filter((k) => k.startsWith('pc:') || k.startsWith('po:')).sort(),
    done: async () => {
      await a.done()
      await b.done()
      if (!o.folder) fs.rmSync(folder, { recursive: true, force: true })
    },
  }
}

module.exports = { NOW, MIN, HOUR, fakeStorage, fakeAppStorage, SRC, PROJECT, PLAYBOOK_BODY, feedItem, playbooksFolder, fakeSessions, livePolicy, sessionsSetup, sessionsWindows }
