'use strict'
// A whole Secretary window with Autopilot sessions on: helpers.js's fake ctx plus `ctx.sessions` (autopilot-fakes.js's
// fake of cc-cockpit 0.11), `ctx.settings` (the playbooks folder, `sessionsHere`, `maxRunning`) and a playbooks folder,
// over the fake model server answering a verdict that picks a playbook. For the cases that go through the gates as
// the plugin wires them: a verdict, the actor, then sessions.js. Every name here is example data.

const fs = require('node:fs')
const path = require('node:path')
const H = require('./helpers')
const { fakeSessions, playbooksFolder } = require('./autopilot-fakes')
const { start } = require('../dist/lib/plugin')
const { DEFAULT_TEXT } = require('../dist/lib/instructions')
const { h } = require('../dist/lib/util')

const MIN = 60000
const PICK = 'autopilot:night-incident'
// The default instructions with one playbook named in "# Autopilot".
const INS = `${DEFAULT_TEXT}- night-incident: a production incident reported outside working hours\n`
const NIGHT = '---\nperDay: 10\ncooldownMinutes: 0\n---\n# Night incident\nRead the chat and the issue it names; report what broke and who is on it.\n'

/** The model's verdict: the item is urgent and the playbook should start. */
const nightVerdict = (o = {}) => H.chatAnswer(H.verdict({ group: 'now', keep: 'now', score: 95, actions: [PICK], ...o }))

/**
 * Live for sessions: Trial off 20 minutes ago, the source's Act and Start Autopilot sessions on since then, the
 * playbook's mode set (`mode: null`: not set), the source first seen 10 minutes ago in each project.
 */
function goLiveSessions(appStorage, clock, o = {}) {
  const at = clock.now() - 20 * MIN
  const source = o.source || 'chat'
  appStorage.map.set('policy', {
    v: 1,
    trial: o.trial === true,
    trialOffAt: at,
    sources: { [source]: { act: true, sessions: o.sessions !== false, actAt: 0, sessionsAt: at } },
    playbooks: o.mode === null ? {} : { 'night-incident': { mode: o.mode || 'investigate' } },
  })
  for (const p of o.projects || ['/projects/demo']) appStorage.map.set(`b:${h(p, source)}`, { at: clock.now() - 10 * MIN })
}

const made = []
const folders = []

/**
 * One window. `o`: `sources`, `appStorage`, `storage`, `clock`, `projectDir`, `folder` (default: a fresh one with
 * night-incident.md), `chat` (the server's answer), `sessions: false` (no ctx.sessions: an older app),
 * `sessionsHere` (default true), `maxRunning`.
 */
function sessionsWindow(o = {}) {
  const clock = o.clock || H.fakeClock()
  const appStorage = o.appStorage || H.fakeAppStorage()
  const storage = o.storage || H.fakeAppStorage()
  const server = H.fakeServer()
  server.chat = o.chat || (() => nightVerdict())
  const claude = H.fakeClaude()
  const set = H.fakeFeedSet(o.sources || [])
  for (const s of o.sources || []) s.onChange = (it) => set.emit(s.pluginId, 'item', it)
  if (!appStorage.map.has('model')) appStorage.map.set('model', { ...H.OTHER })
  if (!appStorage.map.has('ins')) appStorage.map.set('ins', { text: INS, at: 0, v: 1 })
  let folder = o.folder
  if (!folder) {
    folder = playbooksFolder({ 'night-incident': NIGHT })
    folders.push(folder)
  }
  const projectDir = o.projectDir || '/projects/demo'
  const ctx = H.fakeCtx({ appStorage, storage, set, exec: claude.exec, dataDir: H.tempDir(), projectDir })
  const sess = fakeSessions()
  if (o.sessions !== false) ctx.sessions = sess.api
  ctx.settings = { app: { playbooksFolder: folder }, project: { sessionsHere: o.sessionsHere !== false, maxRunning: o.maxRunning || 3 } }
  let n = 0
  const sec = start(ctx, { clock, fetch: server.fetch, rand: () => `${String(++n).padStart(12, '0')}` })
  const w = {
    ctx,
    sess,
    sec,
    clock,
    appStorage,
    storage,
    server,
    folder,
    annotate: ctx.provided['inbox-annotate'],
    run: (argv, call = {}) => ctx.commands.secretary(argv, { stdin: '', cwd: '/', ...call }),
    /** The last placement sent for (source, id). */
    placement(source, id) {
      let p
      for (const e of ctx.placed) {
        if (e.event === 'placement' && e.data.source === source && e.data.id === id) p = e.data
        if (e.event === 'sync') p = e.data.placements.find((x) => x.source === source && x.id === id) || p
      }
      return p
    },
    /** Inbox asks for the annotations, then the judging, acting and sessions' work runs. */
    async collect() {
      await sec.ready
      await w.annotate.snapshot()
      await w.idle()
      await clock.advance(3000)
      await w.idle()
    },
    /** Settled when what a test reads stops changing; bounded by real time (a start reads real files). */
    idle: () =>
      H.settle(
        () => JSON.stringify([sess.opened.length, sess.sent.length, ctx.placed.length, ctx.emitted.length, ctx.notices.length, ctx.started.length, ((storage.map && storage.map.get('log')) || []).length]),
        () => sec.sessions.idle()
      ),
    sessionLog: async () => (await storage.get('log') || []).filter((e) => e.kind === 'session'),
  }
  made.push(w)
  return w
}

/** afterEach: dispose every window (its claims released), then the helpers' cleanup and the folders. */
async function cleanupSessions() {
  for (const w of made.splice(0)) {
    try {
      await w.sec.dispose()
    } catch {}
  }
  H.cleanup()
  for (const f of folders.splice(0)) fs.rmSync(f, { recursive: true, force: true })
}

module.exports = { PICK, INS, NIGHT, MIN, nightVerdict, goLiveSessions, sessionsWindow, cleanupSessions, path }
