'use strict'
// Autopilot sessions inside Secretary: a Claude tab per item when a verdict picks a playbook and every gate lets it
// through. Ported from Autopilot's host (cc-cockpit-autopilot 0.5.0, dist/host.js, MIT, same author): the session
// branch of tryRule, onRunUpdate, deliver, syncRuns, drain, onSessions, settleClaims, adoptClaims, claimsPass and
// stopRun, over the ported claims, runs, frame, limits and playbooks (./autopilot/). What changed, and why:
//
// - No rules file. The verdict decides: an `autopilot:<name>` pick that passed the actor's gates 1-6 (in the offer,
//   Trial off, the source's Start Autopilot sessions switch, news only, the same rev still in the feed, this window's
//   ledger take for (item, rev, pick)) comes here through `start()`. A rule's ref becomes the playbook's name.
// - The gates of this part, in order, each logged when it refuses: the policy read again (Trial, the source's
//   switch: a queued item meets them again when its slot frees), `sessionsHere` in this project, the playbook loaded
//   (base.md and the playbook read with Autopilot's size and link checks; its mode from Secretary's page, Investigate
//   when none was chosen: the source's switch, off by default, is what keeps a session from starting unasked),
//   today's app-wide 20 sessions (`d:<day>:sess`), the playbook's perDay and cooldown and the 10-an-hour flood stop,
//   the person not the last to answer (the newest part of `content(id)` marked `self`), the app-wide claim, then
//   `maxRunning` (a queue of 50). Every refusal fails closed: no tab.
// - "Your reply" was a list of names in Autopilot; here it is the source's own `self` mark on the newest part, read
//   with `content(id)` just before an open or a delivery. An answer that cannot be read is no session and no delivery.
// - The 20 a day is counted at the open (an increment right before `sessions.open`), never at queue time; an open main
//   refuses still counts (the cautious side: a refusal loop cannot get past 20).
//   The 20th start tells the person, once across windows.
// - Updates come from the feed (the source's change), not from a verdict: another window may judge the new rev,
//   and the tab in this window must hear of it all the same.
// - Every step runs in one queue (Autopilot's judging queue): the cap check and the opening entry have no other
//   job between them, and two calls never send the same update.
// - Log lines go to Secretary's decision log as `{ kind: 'session', … }` entries (`ccc secretary log` prints them);
//   ctx.log gets fixed words only.
// - Inert without `ctx.sessions` (an older app, a test ctx): every pick stays "would start".

const fsp = require('node:fs/promises')
const os = require('node:os')
const crypto = require('node:crypto')
const { createClaims, hashOf } = require('./autopilot/claims')
const RUNS = require('./autopilot/runs')
const { createLimits } = require('./autopilot/limits')
const { buildPrompt, deliveryText, newMarker, newRunId } = require('./autopilot/frame')
const { folderOf, loadForSession } = require('./autopilot/playbooks')
const { sourceRule } = require('./policy')
const { contentOf } = require('./content')
const { readHeld } = require('./gates')
const { AUTOPILOT } = require('./offer')
const { dayOf, keyOf, oneLine, own, realClock, why, withTimeout } = require('./util')

const DAILY_SESSIONS = 20
/** `ps:<hash>` → { rev, at }: an item's last session start, app-wide (one session per rev, whichever window). */
const STARTED = 'ps:'
/** A start mark older than this is dropped: a cached verdict starts only within CACHED_FRESH_MS of its rev's first verdict. */
const STARTED_KEEP_MS = 24 * 3600000
/** A verdict from the shared cache starts a session only this soon after its rev was first judged (see actor.js). */
const CACHED_FRESH_MS = 30 * 60000
const CALL_MS = 10000
const CONTENT_MS = 20000
const LIMIT_TEXT = 'Secretary started its 20th Autopilot session today, the daily limit: no more start until tomorrow. Sorting and the other actions go on.'

const utc = (t) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const revText = (rev) => oneLine(rev, 60)

/**
 * `deps`: `sessions` (ctx.sessions), `appStorage`, `storage` (the project's), `settings()` (ctx.settings now),
 * `readPolicy()` (never throws: unreadable is locked), `sources()` (the feed store: `get(pluginId)` → its view,
 * `handle(pluginId)`), `appendLog(entries)`, `notify(text)`, `clock`, `log`, `projectDir`, `readRule()` (the read
 * rule's Rest group, or null while it is off); tests: `fs`, `home`, `randomBytes`, `callMs`.
 */
function createSessions(deps) {
  const clock = deps.clock || realClock
  const now = () => clock.now()
  const log = deps.log || { info() {}, warn() {} }
  const fs = deps.fs || fsp
  const home = deps.home || os.homedir()
  const randomBytes = deps.randomBytes || crypto.randomBytes
  const callMs = deps.callMs || CALL_MS
  const api = deps.sessions
  const available = !!(api && typeof api.open === 'function' && typeof api.list === 'function' && typeof api.send === 'function' && deps.storage && deps.appStorage)
  const warn = (what) => (e) => log.warn(`sessions: ${what}: ${why(e)}`)
  const disposers = []
  let disposed = false
  let queue = Promise.resolve()

  if (!available) {
    const off = async () => ({ ok: false, note: null })
    return { available: false, ready: Promise.resolve(), start: off, onFeed() {}, onSessions() {}, tick: async () => {}, stop: async () => ({ stderr: 'Autopilot sessions need a newer cc-cockpit (ctx.sessions).\n', code: 1 }), status: () => null, idle: () => Promise.resolve(), noteOf: () => null, noteRow() {}, runTabOf: () => false, CACHED_FRESH_MS, dispose: () => Promise.resolve() }
  }

  // Each claim call has the call limit, so a main that stops answering fails the claim (closed: no tab) and never
  // holds the queue.
  const call = (p, what) => withTimeout(p, callMs, what, clock)
  const app = deps.appStorage
  const claimStore = {
    get: (k) => call(app.get(k), 'appStorage'),
    set: (k, v) => call(app.set(k, v), 'appStorage'),
    delete: (k) => call(app.delete(k), 'appStorage'),
    keys: () => call(app.keys(), 'appStorage'),
    increment: (k, by) => call(app.increment(k, by), 'appStorage'),
  }
  const claims = createClaims({ store: claimStore, project: deps.projectDir, now })
  const runs = RUNS.createRuns({ storage: deps.storage, now })
  const limits = createLimits(deps.storage)
  /**
   * key → { name, rev } for a queued item: which playbook it waits for and the rev its verdict picked it at. A read
   * meanwhile does not unqueue it: Secretary's own markRead in the same verdict reads it (and Chat reads a whole space
   * at once); whether the person is on it is the own-reply check at the open.
   */
  const waiting = new Map()
  /** key → the rev an update was last decided for (one log line per new rev, not one per feed change). */
  const decided = new Map()
  /**
   * key → { rev, note, at }: the note of a start tried from a cached verdict (the actor's preview), which no decision
   * record of this window carries ("running in another window", "sessions off in this project"…).
   */
  const rowNotes = new Map()
  let prunedAt = 0

  const settings = () => deps.settings() || {}
  const project = () => settings().project || {}
  const maxRunning = () => RUNS.maxRunningOf(settings())
  const folder = () => folderOf((settings().app || {}).playbooksFolder, home)

  /** Run `fn` after every earlier job: one step at a time. */
  function enqueue(fn) {
    const job = queue.then(fn)
    queue = job.catch(() => {})
    return job
  }

  async function writeLog(entry) {
    try {
      await deps.appendLog([{ kind: 'session', ...entry }])
    } catch (e) {
      warn('log')(e)
    }
  }
  /** Draw the item's row again (its notes changed here, outside a verdict). */
  const row = (source, itemId) => {
    try {
      if (typeof deps.onRow === 'function') deps.onRow(keyOf(source, itemId))
    } catch (e) {
      warn('row')(e)
    }
  }

  const entryOf = (source, itemId, name, title = '') => ({ at: now(), source, id: itemId, playbook: name, title: oneLine(title, 200) })

  /**
   * Why the policy or this project stops sessions of `source`, or null. `locked` tells an unreadable policy apart:
   * the claims' belt keeps a claim then (the cautious side); every other check refuses.
   */
  function offReason(p, source) {
    if (!p || !p.ok) return { why: 'the settings of what Secretary may do cannot be read', note: 'not run', locked: true }
    if (p.trial) return { why: 'Trial mode is on', note: null, trial: true }
    if (!sourceRule(p, source).sessions) return { why: 'Start Autopilot sessions is off for this source', note: 'sessions off for this source' }
    if (project().sessionsHere !== true) return { why: 'Autopilot sessions are off in this project (sessionsHere)', note: 'sessions off in this project' }
    return null
  }

  // ---- the app-wide claims (autopilot/claims.js) ----

  async function releaseClaim(source, itemId) {
    try {
      return await claims.release(source, itemId)
    } catch (e) {
      warn('claim release')(e)
      return false
    }
  }

  /**
   * The read rule ("Already read items always go to Rest", gates.js readHeld): whether the item, as its feed has it
   * now, is read while the rule is on. Asked at the open itself: a pick that passed the actor's gate, or an item queued
   * for a slot, may be read by the time the tab would open.
   */
  function heldByRead(source, itemId) {
    if (!deps.readRule || !deps.readRule()) return false
    const s = deps.sources()
    const view = s ? s.get(source) : null
    const now = view ? view.items.find((x) => x.id === itemId) : null
    return readHeld(true, `${AUTOPILOT}x`, now)
  }

  /** Take an item out of the queue for any reason but opening it: its claim goes with it. */
  async function dequeue(source, itemId) {
    waiting.delete(keyOf(source, itemId))
    if (runs.unqueue(source, itemId) && !runs.runOf(source, itemId)) await releaseClaim(source, itemId)
  }

  /**
   * The belt to every release point: a claim this window holds must be backed by a run (opening, or a tab that has
   * not ended) or a queue entry. A live tab keeps its claim whatever the switches say (Autopilot released it when its
   * rule was switched off; here `sessionsHere` is per project, so another project could then open a second tab for
   * the same item while this one still works on it). Sessions turned off (Trial on, the source's switch,
   * `sessionsHere`) take a queued item out with its claim; a policy that cannot be read releases nothing.
   */
  async function settleClaims() {
    const p = await deps.readPolicy()
    for (const c of claims.owned()) {
      const run = runs.runOf(c.source, c.itemId)
      const ended = run && run.kind === 'tab' && run.tab && run.tab.status === 'ended'
      const off = offReason(p, c.source)
      const isOff = !!off && !off.locked
      if (run && !ended) continue
      if (runs.isQueued(c.source, c.itemId)) {
        if (!isOff) continue
        runs.unqueue(c.source, c.itemId)
        waiting.delete(keyOf(c.source, c.itemId))
      }
      await releaseClaim(c.source, c.itemId)
    }
  }

  /**
   * At start, after the run records loaded: each record's item is claimed again under the record's own run id. The
   * claim a quit left is this window's (same project and run id) and is kept; another window's live claim (it opened
   * the item meanwhile) is logged, and nothing is delivered into this tab.
   */
  async function adoptClaims() {
    for (const r of runs.list()) {
      const entry = (note) => writeLog({ ...entryOf(r.source, r.itemId, r.rule), step: 'claim', note })
      if (!r.runId) {
        await entry(`tab ${r.tabId}: the record has no run id, so its claim cannot be kept; nothing is delivered into it`)
        continue
      }
      try {
        const c = await claims.claim({ source: r.source, itemId: r.itemId, runId: r.runId, rule: r.rule }, { adopt: true })
        if (!c.ok) await entry(`tab ${r.tabId}: the item is claimed by another window${c.owner ? ` (${oneLine(c.owner.project, 200)})` : ''}; nothing is delivered into this tab`)
      } catch (e) {
        await entry(`tab ${r.tabId}: the claim could not be read (${why(e)}); nothing is delivered into it until a later pass`)
      }
    }
  }

  /** The claims' 60 s pass (claims.js tick): refresh, the sweep, and the log of what changed. */
  /**
   * The `autopilot` service's `started` event, the shape Autopilot sends (Speak says it aloud): once a tab opened,
   * never for a refusal, a queued item before it opens or an update. `rule` is the playbook's name. Never throws.
   */
  function announce(source, item, name, mode, tabId, runId, t) {
    if (typeof deps.started !== 'function') return
    let label = null
    try {
      const v = deps.sources() && deps.sources().get(source)
      label = v && v.desc && typeof v.desc.label === 'string' ? oneLine(v.desc.label, 80) || null : null
    } catch {}
    try {
      deps.started({ key: runId, rule: name, title: oneLine(item.title, 200) || '', source, sourceLabel: label, tabId, mode: mode === 'act' ? 'act' : 'investigate', time: t })
    } catch (e) {
      warn('started')(e)
    }
  }

  /** Hourly: start marks past STARTED_KEEP_MS (app-wide, any window may), and this window's old row notes. */
  async function pruneStarted() {
    for (const [k, e] of rowNotes) if (now() - e.at >= STARTED_KEEP_MS) rowNotes.delete(k)
    let keys
    try {
      keys = await claimStore.keys()
    } catch (e) {
      return warn('started')(e)
    }
    for (const k of keys) {
      if (!k.startsWith(STARTED)) continue
      const m = await claimStore.get(k).catch(() => undefined)
      if (m === undefined) continue
      if (!m || typeof m.at !== 'number' || now() - m.at >= STARTED_KEEP_MS) await claimStore.delete(k).catch(warn('started'))
    }
  }

  async function claimsPass() {
    const out = await claims.tick()
    for (const l of out.lost) await writeLog({ ...entryOf(l.source, l.itemId, l.rule), step: 'claim', note: `the item's claim went to another window${l.owner ? ` (${oneLine(l.owner.project, 200)})` : ''}: nothing more is delivered from here` })
    for (const f of out.freed) await writeLog({ ...entryOf(f.source, f.itemId, f.rule), step: 'claim', note: `freed a stale claim of ${oneLine(f.project, 200)} (not refreshed since ${utc(f.seen)})` })
    for (const e of out.errors) warn('claims')(e)
  }

  // ---- the own-reply check ----

  /**
   * Whether the person answered last: the newest part of the item's full text (a forwarded part belongs to the
   * message before it) is marked `self` by its source. 'unshared' for a source with no full text and null when the
   * full text cannot be read (an error, a timeout, another rev): the caller refuses either way (only false starts or
   * delivers).
   */
  async function answeredLast(source, item) {
    const s = deps.sources()
    const view = s ? s.get(source) : null
    const handle = s ? s.handle(source) : null
    // No full text to read (the source does not share it, or has no content call): who answered last cannot be seen,
    // so the caller refuses as for an unreadable text (fail closed); 'unshared' only words the log line.
    if (!view || !view.features.has('content') || !handle || typeof handle.content !== 'function') return 'unshared'
    let raw
    try {
      raw = await withTimeout(handle.content(item.id), CONTENT_MS, `${source} content`, clock)
    } catch {
      return null
    }
    const c = contentOf(raw, item.rev)
    if (!c.ok) return null
    const parts = c.parts.filter((p) => !p.forwarded)
    return parts.length > 0 && parts[parts.length - 1].self === true
  }

  /** Why the own-reply check could not answer, for the log: 'unshared' (no full text from the source) or null. */
  function unreadText(last) {
    if (last === 'unshared') return "the source does not share its items' full text, so who answered last cannot be seen"
    return "the item's full text could not be read to see who answered last"
  }

  // ---- a session's start ----

  /**
   * Open the playbook's session for the item, queue it, or say why not: `{ ok, note }` (`note`: the row's few
   * words, or null). Runs inside the queue. `item`: the feed item (a checked FeedItem); `name`: the playbook.
   */
  /**
   * A start from a verdict this window got from the shared cache (the actor tried it once per rev): another window
   * judged the rev first, so one session for the rev may already have run. `ps:` says so app-wide: a held claim is
   * the session still running elsewhere (logged once, the row's note), an ended one is not started again.
   */
  async function startedElsewhere(source, item, refuse) {
    let mark
    try {
      mark = await claimStore.get(STARTED + hashOf(source, item.id))
    } catch (e) {
      return refuse('claim', `the item's start mark could not be read (${why(e)}): not opened`, 'not run')
    }
    if (!mark || mark.rev !== item.rev) return null
    const o = await claims.holder(source, item.id).catch(() => null)
    if (!o) return { ok: false, note: null }
    return refuse('claim', `running in another window (${oneLine(o.project, 200)}, ${oneLine(o.rule, 80) || 'a playbook'}, since ${utc(o.at)}): not opened here, not queued`, 'running in another window')
  }

  async function attempt(source, item, name, { cached = false } = {}) {
    if (disposed) return { ok: false, note: 'not run' }
    const t = now()
    const base = entryOf(source, item.id, name, item.title)
    const refuse = async (step, skip, note, { release = false } = {}) => {
      if (release) await releaseClaim(source, item.id)
      await writeLog({ ...base, step, skip })
      return { ok: false, note }
    }
    // One tab per item: its run gets the item's updates (onFeed), never a second tab.
    if (runs.runOf(source, item.id)) return { ok: false, note: null }
    // A tab opened earlier with no id cannot be told from the person's: no more tabs until the window reloads.
    if (runs.isBlind()) return refuse('open', 'an earlier session tab was opened without a tab id from the app: no more sessions until the window reloads', 'not run')
    if (cached) {
      const done = await startedElsewhere(source, item, refuse)
      if (done) return done
    }
    const p = await deps.readPolicy()
    const off = offReason(p, source)
    if (off) {
      await dequeue(source, item.id)
      if (off.trial) return { ok: false, note: `would start ${name}` }
      return refuse('gate', `${off.why}: not opened`, off.note)
    }
    // own(): a name such as "constructor" passes the name check and must not read Object.prototype.
    const pick = own(p.playbooks, name)
    const mode = pick ? pick.mode : 'investigate'
    const loaded = await loadForSession(fs, folder().folder, name, mode).catch((e) => ({ ok: false, problem: `reading the playbook failed: ${why(e)}` }))
    if (!loaded.ok) {
      await dequeue(source, item.id)
      return refuse('open', `playbook ${name} not loaded: ${folder().problem || loaded.problem}`, 'playbook cannot be used')
    }
    const pb = loaded.playbook
    let today
    try {
      today = await claimStore.get(`d:${dayOf(t)}:sess`)
    } catch (e) {
      await dequeue(source, item.id)
      return refuse('limit', `today's session count could not be read (${why(e)}): not opened`, 'not run')
    }
    if (typeof today === 'number' && today >= DAILY_SESSIONS) {
      await dequeue(source, item.id)
      return refuse('limit', `the daily limit of ${DAILY_SESSIONS} Autopilot sessions is reached`, 'session limit reached')
    }
    const limit = limits.limitReason({ name, limits: pb.limits }, t)
    if (limit) {
      await dequeue(source, item.id)
      return refuse('limit', limit, 'playbook limit reached')
    }
    const last = await answeredLast(source, item)
    if (last !== false) {
      await dequeue(source, item.id)
      return last === true ? refuse('reply', 'you answered last: no session', 'you answered last') : refuse('reply', `${unreadText(last)}: not opened`, 'not run')
    }
    // The app-wide claim before the cap: a window that loses neither opens nor queues the item, so two windows never
    // both hold it, and a queued item already owns it when its slot frees (it opens under the run id it was queued
    // with).
    const queued = runs.queuedOf(source, item.id)
    const runId = (queued && queued.runId) || newRunId(randomBytes)
    let won
    try {
      won = await claims.claim({ source, itemId: item.id, runId, rule: name })
    } catch (e) {
      await dequeue(source, item.id)
      return refuse('claim', `the app-wide claim failed: ${why(e)}; not opened`, 'not run')
    }
    if (!won.ok) {
      runs.unqueue(source, item.id)
      waiting.delete(keyOf(source, item.id))
      const o = won.owner
      const who = o ? ` (${oneLine(o.project, 200)}, ${oneLine(o.rule, 80) || 'a playbook'}, since ${utc(o.at)})` : ''
      return refuse('claim', `running in another window${who}: not opened here, not queued`, 'running in another window')
    }
    if (won.took) await writeLog({ ...base, step: 'claim', note: `took over a stale claim of ${oneLine(won.took.project, 200)} (not refreshed since ${utc(won.took.seen)})` })
    // The cap after the limits (a start a limit refuses is logged and never queued). A queued item keeps its place.
    const max = maxRunning()
    const busy = runs.running()
    if (busy >= max) {
      const isNew = !queued
      const out = runs.enqueue(source, item.id, runId)
      waiting.set(keyOf(source, item.id), { name, rev: item.rev })
      if (out) {
        waiting.delete(keyOf(out.source, out.itemId))
        await releaseClaim(out.source, out.itemId)
        await writeLog({ ...entryOf(out.source, out.itemId, ''), step: 'cap', skip: `dropped from the queue: it is full (${RUNS.QUEUE_MAX} items), this was the oldest` })
      }
      if (isNew) await writeLog({ ...base, step: 'cap', skip: `queued: ${busy} Autopilot sessions running (maxRunning ${max}); opens when one finishes` })
      return { ok: false, note: `queued: ${busy} running` }
    }
    runs.unqueue(source, item.id)
    waiting.delete(keyOf(source, item.id))
    // Read now under the read rule: not opened, not counted, its claim released and no start mark (another pick of the
    // rev may still try once it is unread or the switch is off).
    const readRefusal = () => refuse('gate', 'the item is read and your setting puts read items in Rest: not opened', null, { release: true })
    if (heldByRead(source, item.id)) return readRefusal()
    // Counted at the open only, app-wide. The window whose increment answers 20 opens the day's last session and tells
    // the person, once across windows; one that answers more lost a race past the check above and opens nothing.
    let n
    try {
      n = await claimStore.increment(`d:${dayOf(t)}:sess`)
    } catch (e) {
      return refuse('limit', `today's session count could not be written (${why(e)}): not opened`, 'not run', { release: true })
    }
    if (n > DAILY_SESSIONS) {
      return refuse('limit', `the daily limit of ${DAILY_SESSIONS} Autopilot sessions is reached`, 'session limit reached', { release: true })
    }
    let prompt
    try {
      prompt = buildPrompt({ name, mode, pluginId: source, item, playbook: pb.body, base: loaded.base, marker: newMarker(randomBytes), runId })
    } catch (e) {
      return refuse('open', why(e), 'not run', { release: true })
    }
    let tabId
    // The run's mark is stored before the prompt can run, so a restart before its record is saved still knows a tab
    // may be open (every tab is refused the instruction writes until the restored ones are matched). Not stored: not
    // opened (a tab nothing records would be free to rewrite the instructions).
    try {
      await runs.markOpening(runId)
    } catch (e) {
      return refuse('open', `the run could not be recorded before opening (${why(e)}): not opened`, 'not run', { release: true })
    }
    // Again after the last await before the open (the day's count and the run's mark were written meanwhile).
    if (heldByRead(source, item.id)) {
      await runs.unmarkOpening(runId).catch(warn('runs'))
      return readRefusal()
    }
    // The opening entry: until open() resolves the item has a run (nothing opens it twice) and holds a slot.
    runs.beginOpening(source, item.id, { rule: name, rev: item.rev, runId })
    try {
      // model and effort only when the playbook names them (absent: the person's default).
      const r = await api.open({ cwd: deps.projectDir, prompt, ...(pb.model ? { model: pb.model } : {}), ...(pb.effort ? { effort: pb.effort } : {}) })
      tabId = r && typeof r.tabId === 'string' && r.tabId ? r.tabId : null
      // No tab id: the tab is open and nothing can tell it from the person's own, so every Claude tab is refused the
      // instruction writes (runs.runTabOf) and no more sessions open here. The claim stays: nothing opens the item again.
      if (tabId === null) {
        runs.markBlind()
        runs.endOpening(source, item.id)
        return refuse('open', 'opened, but the app gave no tab id: the tab is not tracked, no Claude tab may change the instructions and no more sessions open until the window reloads', 'not run')
      }
      // Memory is right even when the save fails (runTabOf reads it); the save is for a restart.
      await runs.record({ source, itemId: item.id, tabId, rule: name, rev: item.rev, openedAt: t, runId, mode }).catch(warn('runs'))
    } catch (e) {
      // The app's own limit (5 a minute), a window closing, a refused prompt, a model the app refused. No tab: the
      // claim goes too, so another window (or this one, on the next rev) may open it.
      runs.endOpening(source, item.id)
      await runs.unmarkOpening(runId).catch(warn('runs'))
      return refuse('open', `open refused: ${why(e)}`, 'not run', { release: true })
    }
    runs.endOpening(source, item.id)
    await limits.recordOpen(name, t).catch(warn('limits'))
    // The rev's start, app-wide: a window that gets this verdict from the cache later does not start it again.
    await claimStore.set(STARTED + hashOf(source, item.id), { rev: item.rev, at: t }).catch(warn('started'))
    await writeLog({ ...base, step: 'start', note: `started in tab ${tabId} (run ${runId}, ${mode})`, runId, tabId })
    // Every start is told (no working-hours notice: this one is enough). Not awaited: notify resolves when shown.
    if (n === DAILY_SESSIONS) Promise.resolve(deps.notify(LIMIT_TEXT)).catch(warn('notify'))
    announce(source, item, name, mode, tabId, runId, t)
    Promise.resolve(deps.notify(`Secretary started ${name} for ${oneLine(item.title, 200) || 'an item'}`)).catch(warn('notify'))
    return { ok: true, note: null }
  }

  // ---- updates into an open tab ----

  /**
   * A new rev of an item whose tab exists or is opening (Autopilot's "While the item's tab exists"): logged and made
   * the pending update, or logged and dropped (sessions off, not this window's claim, taken over, stopped, 5
   * delivered, an app that cannot tell typing, the person's own reply).
   */
  async function onRunUpdate(run, source, item) {
    const rec = run.kind === 'tab' ? run.record : null
    const rev = rec ? rec.rev : run.rev
    const k = keyOf(source, item.id)
    if (rev === item.rev || decided.get(k) === item.rev) return
    decided.set(k, item.rev)
    const name = rec ? rec.rule : run.rule
    const pend = runs.pendingOf(source, item.id)
    if (pend && pend.item.rev === item.rev) return
    const where = rec ? `tab ${rec.tabId} open` : 'its tab is opening'
    const base = entryOf(source, item.id, name, item.title)
    const skip = (text) => writeLog({ ...base, step: 'update', skip: `updated (rev ${revText(item.rev)}), ${text}` })
    const off = offReason(await deps.readPolicy(), source)
    if (off) return skip(`${where}: nothing sent (${off.why})`)
    // Updates go only from the window that holds the item's claim.
    if (!claims.owns(source, item.id)) return skip(`${where}: nothing sent (this window does not hold the item's claim)`)
    const blocked = rec && runs.blocked(rec)
    if (blocked) return skip(`${blocked}; nothing sent`)
    if (runs.support() === 'no') return skip(`${where}: nothing sent (this app does not report typing in a tab)`)
    const last = await answeredLast(source, item)
    if (last !== false) {
      // An older update still pending is staler than this one: the person answered after it (or that cannot be read),
      // so it goes too, never pasted later as "the item changed".
      const had = runs.pendingOf(source, item.id)
      if (had) runs.dropPending(source, item.id)
      const also = had ? `; the pending update (rev ${revText(had.item.rev)}) dropped too` : ''
      if (last === true) return skip(`your reply: not delivered${also}`)
      return skip(`${where}: nothing sent (${unreadText(last)})${also}`)
    }
    const replaced = runs.setPending(source, item.id, item)
    await writeLog({ ...base, step: 'update', note: `updated (rev ${revText(item.rev)}): pending for ${rec ? `tab ${rec.tabId}` : 'its tab (opening)'}, sent when Claude waits for input${replaced !== null ? `; replaces rev ${revText(replaced)}` : ''}` })
  }

  /** The source's items changed: each item with a run in this window and a new rev. */
  async function updatesOf(pluginId) {
    // Every feed event lands here; with no run of this source there is nothing to update (`get` copies and sorts the
    // whole feed). A run's end clears its `decided` entry, so nothing is left to clean.
    if (!runs.hasRunOf(pluginId)) return
    const s = deps.sources()
    const view = s ? s.get(pluginId) : null
    if (!view) return
    for (const item of view.items) {
      const run = runs.runOf(pluginId, item.id)
      if (run) {
        await onRunUpdate(run, pluginId, item)
        continue
      }
      decided.delete(keyOf(pluginId, item.id))
    }
  }

  /**
   * Deliver the pending updates whose tab waits for input now. Sent only when the tab is seen `waiting` with `typed
   * === false`; main still refuses a typed tab (the guard, since this view of the tab can be a moment old). One
   * bracketed paste plus Enter (the send gate); a refused one is logged and the update dropped, never retried.
   */
  async function deliver() {
    let p = null
    for (const pd of runs.pendings()) {
      if (disposed) return
      const run = runs.runOf(pd.source, pd.itemId)
      // Still opening: delivered once the tab is recorded and waits. No run at all: its tab closed.
      if (run && run.kind === 'opening') continue
      const it = pd.item
      if (!run) {
        runs.dropPending(pd.source, pd.itemId)
        continue
      }
      const rec = run.record
      const base = entryOf(pd.source, pd.itemId, rec.rule, it.title)
      // Only this entry: after an await a newer rev may be the pending one (never dropped here), and then this one
      // was replaced already, so there is nothing to drop or say.
      const current = () => runs.pendingOf(pd.source, pd.itemId) === pd
      const drop = (text) => {
        if (!current()) return undefined
        runs.dropPending(pd.source, pd.itemId)
        return writeLog({ ...base, step: 'update', skip: text })
      }
      if (p === null) p = await deps.readPolicy()
      const off = offReason(p, pd.source)
      if (off) {
        await drop(`update rev ${revText(it.rev)} dropped: ${off.why}`)
        continue
      }
      const blocked = runs.blocked(rec)
      if (blocked) {
        await drop(`update rev ${revText(it.rev)} dropped: ${blocked}`)
        continue
      }
      if (!claims.owns(pd.source, pd.itemId)) {
        await drop(`update rev ${revText(it.rev)} dropped: this window no longer holds the item's claim`)
        continue
      }
      const support = runs.support()
      if (support === 'no') {
        await drop(`update rev ${revText(it.rev)} dropped: this app does not report typing in a tab`)
        continue
      }
      const tab = run.tab
      // Unknown support, the tab not listed yet, busy, or waiting for a permission answer (a keystroke could answer
      // it): kept for a later change. `typed` strictly false: true is the takeover, anything else cannot tell.
      if (support !== 'yes' || !tab || tab.typed !== false || tab.status !== 'waiting') continue
      // The own-reply check again, at the paste: the person may have answered since the update was made pending (their
      // reply can show in the content before the feed's next rev), and a rev the source moved past reads as null.
      const last = await answeredLast(pd.source, it)
      if (last !== false) {
        await drop(`update rev ${revText(it.rev)} dropped: ${last === true ? 'you answered after it' : unreadText(last)}`)
        continue
      }
      // The read took time: the entry may have been replaced by a newer rev (that one goes on its own turn), and the
      // tab may have changed (typed in, busy, closed). Paste only what was checked, into a tab still waiting.
      if (!current() || disposed) continue
      const now2 = runs.runOf(pd.source, pd.itemId)
      const tab2 = now2 && now2.kind !== 'opening' ? now2.tab : null
      if (!now2 || now2.record !== rec || !tab2 || tab2.typed !== false || tab2.status !== 'waiting') continue
      let body
      try {
        body = deliveryText(it, it.rev, rec.runId, { randomBytes, pluginId: pd.source, mode: rec.mode })
      } catch (e) {
        await drop(`update rev ${revText(it.rev)} dropped: ${why(e)}`)
        continue
      }
      // Out of the pending set before the await: a new rev meanwhile is a new pending update.
      runs.dropPending(pd.source, pd.itemId)
      try {
        await api.send(rec.tabId, body)
      } catch (e) {
        await writeLog({ ...base, step: 'update', skip: `update rev ${revText(it.rev)} for tab ${rec.tabId}: send refused: ${why(e)}; dropped` })
        continue
      }
      await runs.delivered(pd.source, pd.itemId, it.rev).catch(warn('runs'))
      await writeLog({ ...base, step: 'update', note: `update rev ${revText(it.rev)} delivered into tab ${rec.tabId} (${rec.deliveries} of ${RUNS.DELIVERY_MAX})` })
    }
  }

  // ---- runs (autopilot/runs.js) ----

  /**
   * Check the runs against the window's Claude tabs (`list`, or a fresh sessions.list()) and log what changed: a
   * closed tab frees its item, a restored tab is re-adopted as taken over, a tab that ended right after opening says
   * so.
   */
  async function syncRuns(list) {
    if (list === undefined) {
      try {
        list = await call(api.list(), 'sessions.list')
      } catch (e) {
        warn('sessions.list')(e)
        return
      }
    }
    const ch = await runs.reconcile(list).catch((e) => {
      warn('runs')(e)
      return { dropped: [], adopted: [], endedEarly: [], takenOver: [] }
    })
    const entry = (r, note) => ({ ...entryOf(r.source, r.itemId, r.rule), step: 'run', note })
    for (const r of ch.dropped) {
      if (!runs.runOf(r.source, r.itemId) && !runs.isQueued(r.source, r.itemId)) await releaseClaim(r.source, r.itemId)
      decided.delete(keyOf(r.source, r.itemId))
      await writeLog(entry(r, `tab ${r.tabId} closed: the item is free`))
    }
    for (const r of ch.adopted) await writeLog(entry(r, `restored tab ${r.tabId} re-adopted (same Claude session); taken over: nothing is delivered into it`))
    for (const r of ch.endedEarly) await writeLog(entry(r, `tab ${r.tabId} ended within a minute of opening: check the playbook's model and effort`))
    for (const r of ch.takenOver) await writeLog(entry(r, `taken over: you typed in tab ${r.tabId}; nothing more is delivered into it${r.droppedRev !== null ? ` (pending update rev ${revText(r.droppedRev)} dropped)` : ''}`))
    // A tab opened before a restart whose record never reached storage: after the grace nothing names it any more.
    if (ch.orphans) log.warn(`sessions: ${ch.orphans} Autopilot tab open(s) from before the restart had no saved record; such a tab is no longer refused the instruction writes`)
  }

  /**
   * Free slots and a queue: the queued items again, oldest first, each with its latest copy from the feed. One that
   * left its feed or changed meanwhile is not opened (a changed one gets a new verdict, which decides again). Stops
   * at the cap; an item at the cap again keeps its place.
   */
  async function drain() {
    for (const q of runs.queued()) {
      if (disposed) return
      if (runs.running() >= maxRunning()) return
      const k = keyOf(q.source, q.itemId)
      const w = waiting.get(k)
      const s = deps.sources()
      const view = s ? s.get(q.source) : null
      const item = view ? view.items.find((x) => x.id === q.itemId) : null
      if (!item || !w) {
        await dequeue(q.source, q.itemId)
        await writeLog({ ...entryOf(q.source, q.itemId, w ? w.name : ''), step: 'cap', skip: 'left its feed while queued: not opened' })
        continue
      }
      if (item.rev !== w.rev) {
        await dequeue(q.source, q.itemId)
        await writeLog({ ...entryOf(q.source, q.itemId, w.name, item.title), step: 'cap', skip: `changed while queued (rev ${revText(item.rev)}): not opened; its new version is judged again` })
        continue
      }
      await attempt(q.source, item, w.name)
    }
  }

  const ready = (async () => {
    await Promise.all([runs.load().catch(warn('runs')), limits.load().catch(warn('limits'))])
    await enqueue(async () => {
      await adoptClaims()
      await syncRuns()
    }).catch(warn('start'))
  })()

  /** The sessions changed (ctx.sessions.onChange): check the runs, open what the freed slots allow, deliver. */
  function onSessions(list) {
    if (disposed) return
    void ready
      .then(() =>
        enqueue(async () => {
          if (disposed) return
          await syncRuns(list)
          if (runs.queued().length && runs.running() < maxRunning()) await drain()
          // A tab that turned waiting (Claude done with its turn) takes its pending update now.
          await deliver()
          await settleClaims()
        })
      )
      .catch(warn('sessions'))
  }
  if (typeof api.onChange === 'function') disposers.push(api.onChange((list) => onSessions(list)))

  return {
    available: true,
    ready,
    runs,
    claims,
    limits,
    /** Whether a `ccc` call's tab is a run tab, from this host's memory (runs.runTabOf). */
    runTabOf: (tabId) => runs.runTabOf(tabId),
    /** A playbook pick past the actor's gates 1-6: `{ ok, note }`. */
    async start({ source, item, name, cached = false }) {
      await ready
      const r = await enqueue(() => attempt(source, item, name, { cached })).catch((e) => {
        warn('start')(e)
        return { ok: false, note: 'not run' }
      })
      // A cached verdict's row has no decision record here: its note lives in rowNotes. Drawn again either way (its
      // notes were made before this try, from a policy copy that may be old).
      if (cached && !disposed) {
        if (r.note) rowNotes.set(keyOf(source, item.id), { rev: item.rev, note: r.note, at: now() })
        row(source, item.id)
      }
      return r
    },
    /** A feed's items changed: updates into open tabs, then the deliveries. */
    onFeed(pluginId) {
      if (disposed) return
      void ready
        .then(() =>
          enqueue(async () => {
            if (disposed) return
            await updatesOf(pluginId)
            await deliver()
          })
        )
        .catch(warn('feed'))
    },
    onSessions,
    /** A cached verdict's try that stopped at the actor's own gates (Trial, the switch): its note on the row. */
    noteRow(source, itemId, rev, note) {
      if (disposed) return
      rowNotes.set(keyOf(source, itemId), { rev, note, at: now() })
      row(source, itemId)
    },
    /** The row's note of a start tried from a cached verdict at this rev, or null. */
    noteOf(source, itemId, rev) {
      const e = rowNotes.get(keyOf(source, itemId))
      return e && e.rev === rev ? e.note : null
    },
    CACHED_FRESH_MS,
    /** The minute pass: the runs (a tab that never showed), the queue, deliveries, the claims' belt and refresh. */
    async tick(scheduled = false) {
      await ready
      return enqueue(async () => {
        if (disposed) return
        await syncRuns()
        await drain()
        await deliver()
        if (disposed) return
        await settleClaims()
        if (scheduled) await claimsPass()
        await limits.prune(now()).catch(warn('limits'))
        if (scheduled && now() - prunedAt >= 3600000) {
          prunedAt = now()
          await pruneStarted()
        }
      }).catch(warn('tick'))
    },
    /**
     * `ccc secretary stop <run>`, accepted only from that run's own Claude tab. An unknown run and another tab's run
     * get the same answer, so a tab learns nothing about other runs.
     */
    async stop(runId, tabId) {
      await ready
      if (typeof tabId !== 'string' || !tabId) return { stderr: "stop is accepted only from the run's own Claude tab (this call comes from no Claude tab)\n", code: 1 }
      const found = typeof runId === 'string' ? runs.byRunId(runId) : null
      if (!found || found.record.tabId !== tabId) {
        await writeLog({ ...entryOf(found ? found.record.source : '', found ? found.record.itemId : '', found ? found.record.rule : ''), step: 'run', note: `stop ${oneLine(runId, 64)} refused: tab ${oneLine(tabId, 60)} is not that run's tab` })
        return { stderr: `No Autopilot run ${oneLine(runId, 64)} in this tab.\n`, code: 1 }
      }
      const rec = found.record
      const was = rec.stopped
      await runs.stop(rec.source, rec.itemId)
      if (!was) await writeLog({ ...entryOf(rec.source, rec.itemId, rec.rule), step: 'run', note: `stopped by its session (run ${rec.runId}): nothing more is delivered into tab ${rec.tabId}` })
      return { stdout: `Autopilot run ${rec.runId} stopped: nothing more is sent to this tab.\n`, code: 0 }
    },
    /** Counts for the status (no item text). */
    status: () => ({ running: runs.running(), queued: runs.queued().length, tabs: runs.list().length, maxRunning: maxRunning(), sessionsHere: project().sessionsHere === true }),
    /** Resolves when every queued step is done (tests). */
    idle: () => queue,
    /**
     * Stop, and release every claim this window holds (resolves when done: deactivate returns it, and main gives a
     * deactivate 5 s). On an app quit main does not wait, so the claims usually survive; the same project re-adopts
     * them through its run records after the restart (adoptClaims).
     */
    dispose() {
      disposed = true
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      return claims.releaseAll().then(() => {}, warn('claims'))
    },
  }
}

module.exports = { createSessions, DAILY_SESSIONS, LIMIT_TEXT, CONTENT_MS, CACHED_FRESH_MS, STARTED }
