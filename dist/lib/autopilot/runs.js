'use strict'
// Ported from Autopilot (cc-cockpit-autopilot 0.5.0, dist/lib/runs.js, MIT, same author). Changed: `../util`, the
// stop command's name, the comments' plan references, and the own-reply check (`myNames`, `isOwn`) left out:
// Secretary keeps no setting naming the person, so a session's deliveries are not filtered by sender here. The
// record shape is Autopilot's; its `rule` is the name of the playbook the session runs. The records are also what
// runtab.js reads (`isRunTab`: a run tab may not rewrite the instructions), under the same key.
//
// Runs: which Autopilot tab works on which item, how many slots
// are taken, and the queue of items that fired at the cap.
//
// - **Records** `key → { source, itemId, tabId, sessionId, rule, rev, openedAt, deliveries, stopped,
//   runId, takenOver }` live in ctx.storage (`runs`), so a restart still knows which tab is whose. A
//   record is trusted only while ctx.sessions.list() shows its tab: `reconcile(list)` runs on every
//   sessions onChange and before the host decides, and drops a record whose tab is gone (the person
//   closed it: the item is free again). "In flight" is never a stored status.
// - **Opening** entries (memory only) cover the time from a fire to `open()` resolving: the item has
//   a run already (a second rev or a dequeue opens nothing), and the entry holds a slot.
// - **A restart** restores tabs under new tab ids (core mints one) but keeps their Claude `sessionId`
//   (restore resumes it). A stored record whose tab id is unknown is re-adopted by `sessionId`, marked
//   taken over: nothing is delivered into a resumed session the person has not looked at yet.
// - **Slots** (`maxRunning`): opening entries and tabs `starting` or `working`. A finished tab
//   (`waiting`, Claude done at its prompt), one waiting for a permission answer and an ended one hold
//   none (the user, 2026-11-05: otherwise three night runs block every later item until the person
//   closes a tab). `idle` holds none either: it is not working. Counting `starting` matters: a burst
//   of news would otherwise open past the cap before the first tabs report `working`.
// - **The queue** (memory only, like v1's nothing-queued-across-restarts): one entry per item key, its
//   place kept when a newer rev comes (the host re-reads the latest copy when it dequeues anyway), at
//   most 50, the oldest out first. An entry holds the item's app-wide claim (claims.js) under the
//   run id it will open with.
// - **Pending updates** (memory only; a restart drops them, restored
//   tabs are taken over anyway): at most one per item, the newest rev replacing an older one, so five
//   Chat messages during one run arrive as one delivery of the item's latest state. The host delivers
//   one when the tab waits for input and the person has not typed in it.
// - **Taken over**: the first list that shows `typed: true` on a record's tab
//   marks the record (stored), and its pending update goes. Main refuses and drops plugin texts into
//   a typed tab itself; this is what keeps Autopilot from trying, and what the log shows.
//
// Grace periods, since the list is a moment late on both ends: a tab just opened may not be in the
// next list yet (FRESH_MS), and restored tabs may come after the host started (RESTORE_GRACE_MS). A
// record whose tab was seen once and then vanished is dropped at once.

const { isObj } = require('../util')

const KEY = 'runs'
// Opening marks: `[{ runId, at }]`, stored before a tab's open() is asked and dropped once a saved record carries the
// run id. One left at a start means a tab may be open whose record never reached storage.
const OPENING_KEY = 'runs-opening'
const MARKS_MAX = 50
// Tabs a restart could not rule out as run tabs, kept at most (a window has far fewer tabs).
const SUSPECTS_MAX = 500
const RUNS_MAX = 200
const QUEUE_MAX = 50
const FRESH_MS = 30000
const RESTORE_GRACE_MS = 60000
// A tab that ends within this long after opening most likely never ran: Claude Code refused the
// model or effort (or the argv); logged with its playbook so a bad setting shows.
const EARLY_END_MS = 60000
const HOLDS_SLOT = Object.freeze(['starting', 'working'])
const MAX_RUNNING = Object.freeze({ min: 1, max: 10, default: 3 })
// Updates delivered into one tab at most: a source outsiders can write to must
// not be able to keep a session busy, nor wake a finished one forever.
const DELIVERY_MAX = 5
// The record's rule is the playbook's name (at most 64 characters); the cap is Autopilot's.
const RULE_REF_MAX = 80

const keyOf = (source, itemId) => `${source}\u0000${itemId}`
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
const time = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The project setting `maxRunning` as a whole number 1..10 (default 3): the app checks the schema, this is the belt. */
function maxRunningOf(settings) {
  const v = settings && settings.project && settings.project.maxRunning
  if (!Number.isInteger(v)) return MAX_RUNNING.default
  return Math.min(MAX_RUNNING.max, Math.max(MAX_RUNNING.min, v))
}

/** A stored record checked like any input; null when it cannot be used. */
function recordOf(raw) {
  if (!isObj(raw) || typeof raw.source !== 'string' || typeof raw.itemId !== 'string' || typeof raw.tabId !== 'string' || typeof raw.rule !== 'string' || time(raw.openedAt) === null) return null
  return {
    source: str(raw.source, 128),
    itemId: str(raw.itemId, 300),
    tabId: str(raw.tabId, 200),
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? str(raw.sessionId, 200) : null,
    rule: str(raw.rule, RULE_REF_MAX),
    rev: str(raw.rev, 300),
    openedAt: raw.openedAt,
    deliveries: Number.isInteger(raw.deliveries) && raw.deliveries >= 0 ? raw.deliveries : 0,
    stopped: raw.stopped === true,
    runId: str(raw.runId, 64),
    takenOver: raw.takenOver === true,
    // The mode the tab was opened with (0.3.0), for the wording of its deliveries; a record from before
    // has none and is read as investigate (deliveries then say "still read-only", the cautious side).
    mode: raw.mode === 'act' ? 'act' : 'investigate',
  }
}

/**
 * `storage` is ctx.storage; `now` the clock. Every write is awaited by the caller; a failed one leaves
 * memory right for this run (the host logs it).
 */
function createRuns({ storage, now = Date.now }) {
  const records = new Map()
  const opening = new Map()
  const queue = new Map()
  const pending = new Map()
  // In memory: records whose tab a list showed in this host run (a vanished one is closed, not late),
  // the records loaded at start (restore grace, no slot until seen), the early-end lines already logged.
  const seen = new Set()
  const loaded = new Set()
  const endLogged = new Set()
  let sessions = []
  const startedAt = now()
  // Stored opening marks (OPENING_KEY); `orphan` on one an earlier host run left with no saved record.
  let marks = []
  // Tabs seen while restoring that no record claimed: any may be a run tab that could not be matched. Cleared when
  // every restored run was matched; kept (each until its tab closes) when the grace ended with one unmatched
  // (`unresolved`), fail closed.
  const suspects = new Set()
  let unresolved = false
  // An open() that resolved with no tab id (an app that does not give one): that tab cannot be told from the
  // person's, so every Claude tab is treated as a run tab until the host restarts (runTabOf).
  let blind = false

  const saveMarks = () => storage.set(OPENING_KEY, marks.map(({ runId, at }) => ({ runId, at })))
  /** The records, then the opening marks their run ids settle (a mark outlives a failed save until a later one). */
  const save = async () => {
    await storage.set(KEY, [...records.values()])
    const recorded = new Set([...records.values()].map((r) => r.runId).filter(Boolean))
    const left = marks.filter((m) => !recorded.has(m.runId))
    if (left.length === marks.length) return
    marks = left
    // The records are saved: a mark that fails to go is only a leftover, which the next load drops (its record carries
    // the run id). Never a failed save for the caller.
    await saveMarks().catch(() => {})
  }
  /**
   * Restored runs not matched to a tab yet (a restart gives tabs new ids; reconcile adopts them by sessionId), or a
   * mark an earlier run left with no record: until then any Claude tab may be one. Within the restore grace, and in
   * any case until the first sessions list (`listSeen`): on a slow start that list can come after the grace, and its
   * tabs are the ones to rule out, so a timer alone would let them go (fail closed).
   */
  let listSeen = false
  const restoring = () => (now() - startedAt < RESTORE_GRACE_MS || !listSeen) && (marks.some((m) => m.orphan) || [...loaded].some((k) => records.has(k) && !seen.has(k)))
  const tabOf = (rec) => sessions.find((s) => s && s.tabId === rec.tabId) || null

  return {
    async load() {
      const raw = await storage.get(KEY)
      records.clear()
      for (const r of Array.isArray(raw) ? raw : []) {
        const rec = recordOf(r)
        if (!rec) continue
        const k = keyOf(rec.source, rec.itemId)
        records.set(k, rec)
        loaded.add(k)
      }
      while (records.size > RUNS_MAX) records.delete(records.keys().next().value)
      // Marks: those a loaded record carries are done; the rest are orphans (a tab may be open that nothing names). An
      // unreadable list is one orphan (fail closed for the grace).
      let rawMarks
      try {
        rawMarks = await storage.get(OPENING_KEY)
      } catch {
        rawMarks = [{ runId: '?', at: now() }]
      }
      const recorded = new Set([...records.values()].map((r) => r.runId).filter(Boolean))
      marks = (Array.isArray(rawMarks) ? rawMarks : [])
        .filter((m) => isObj(m) && typeof m.runId === 'string' && m.runId && !recorded.has(m.runId))
        .slice(-MARKS_MAX)
        .map((m) => ({ runId: str(m.runId, 64), at: time(m.at) ?? 0, orphan: true }))
    },

    /**
     * Check every record against the window's Claude tabs (ctx.sessions.list / onChange). Returns what
     * changed for the log: `dropped` (the tab is gone: the item is free), `adopted` (a restored tab
     * found by its sessionId, taken over), `endedEarly` (ended within a minute of opening).
     */
    async reconcile(list) {
      // Read before this list matches or drops anything: a first list that comes after the grace still collects.
      const collecting = restoring()
      sessions = Array.isArray(list) ? list.filter(isObj) : []
      const out = { dropped: [], adopted: [], endedEarly: [], takenOver: [] }
      let dirty = false
      const t = now()
      const bound = new Set([...records.values()].map((r) => r.tabId))
      for (const [k, rec] of records) {
        let tab = tabOf(rec)
        if (!tab && rec.sessionId) {
          // A restored tab: same Claude session, new tab id. Never one another record holds.
          tab = sessions.find((s) => s.sessionId === rec.sessionId && !bound.has(s.tabId)) || null
          if (tab) {
            bound.add(tab.tabId)
            rec.tabId = tab.tabId
            rec.takenOver = true
            pending.delete(k)
            out.adopted.push({ key: k, ...rec })
            dirty = true
          }
        }
        if (!tab) {
          const grace = loaded.has(k) ? t - startedAt < RESTORE_GRACE_MS : t - rec.openedAt < FRESH_MS
          if (seen.has(k) || !grace) {
            // A restored run never matched to a tab: its tab, if open, is one of the suspects.
            if (loaded.has(k) && !seen.has(k)) unresolved = true
            records.delete(k)
            pending.delete(k)
            seen.delete(k)
            loaded.delete(k)
            endLogged.delete(k)
            out.dropped.push({ key: k, ...rec })
            dirty = true
          }
          continue
        }
        seen.add(k)
        // The person typed or pasted into the tab (app 0.11): taken over for good, while the tab exists.
        // `=== true` only: an older app has no `typed`, which is "no deliveries at all" (support()).
        if (tab.typed === true && !rec.takenOver) {
          rec.takenOver = true
          const p = pending.get(k)
          pending.delete(k)
          out.takenOver.push({ key: k, ...rec, droppedRev: p ? p.item.rev : null })
          dirty = true
        }
        // A new tab gets its sessionId with Claude's SessionStart hook, a moment after it opened.
        if (!rec.sessionId && typeof tab.sessionId === 'string' && tab.sessionId) {
          rec.sessionId = tab.sessionId.slice(0, 200)
          dirty = true
        }
        if (tab.status === 'ended' && !rec.takenOver && t - rec.openedAt < EARLY_END_MS && !endLogged.has(k)) {
          endLogged.add(k)
          out.endedEarly.push({ key: k, ...rec })
        }
      }
      // Suspects: while restoring, every tab no record holds; then only the open ones, and none once all was matched.
      const held = new Set([...records.values()].map((r) => r.tabId))
      const open = new Set(sessions.map((s) => s.tabId))
      if (Array.isArray(list)) listSeen = true
      if (collecting || restoring()) {
        for (const s of sessions) if (typeof s.tabId === 'string' && s.tabId && !held.has(s.tabId) && suspects.size < SUSPECTS_MAX) suspects.add(s.tabId)
      }
      for (const id of [...suspects]) if (!open.has(id) || held.has(id)) suspects.delete(id)
      if (!restoring() && !unresolved && !marks.some((m) => m.orphan)) suspects.clear()
      // The grace is over: an orphan mark's tab, if any, cannot be named any more; dropped (logged by the caller).
      if (t - startedAt >= RESTORE_GRACE_MS && marks.some((m) => m.orphan)) {
        unresolved = true
        out.orphans = marks.filter((m) => m.orphan).length
        marks = marks.filter((m) => !m.orphan)
        // A failed write only leaves them for the next load (orphans again for its grace); never lose `out`.
        await saveMarks().catch(() => {})
      }
      if (dirty) await save()
      return out
    },

    /**
     * Does this app report `typed` (takeover detection, app 0.11)? 'yes' / 'no' from any Claude tab of
     * the window, 'unknown' while there is none. Plugins see no app version; this is the one signal,
     * and it also says whether `model`/`effort` reached the app (an older one drops them silently).
     */
    support() {
      if (!sessions.length) return 'unknown'
      return sessions.some((s) => typeof s.typed === 'boolean') ? 'yes' : 'no'
    },

    /** Whether any item of the source has a run (opening or a record): a feed event of a source with none is skipped. */
    hasRunOf(source) {
      const p = keyOf(source, '')
      for (const k of opening.keys()) if (k.startsWith(p)) return true
      for (const k of records.keys()) if (k.startsWith(p)) return true
      return false
    },

    /** The item's run: its record (`kind: 'tab'`, with the tab's current SessionInfo) or opening entry, or null. */
    runOf(source, itemId) {
      const k = keyOf(source, itemId)
      if (opening.has(k)) return { kind: 'opening', key: k, ...opening.get(k) }
      const rec = records.get(k)
      return rec ? { kind: 'tab', key: k, record: rec, tab: tabOf(rec) } : null
    },

    /** Slots in use: opening entries, tabs starting or working, and a just-opened tab the list has not shown yet. */
    running() {
      let n = opening.size
      for (const [k, rec] of records) {
        const tab = tabOf(rec)
        if (tab ? HOLDS_SLOT.includes(tab.status) : !loaded.has(k) && !seen.has(k)) n++
      }
      return n
    },

    beginOpening(source, itemId, info) {
      opening.set(keyOf(source, itemId), { ...info, at: now() })
    },
    endOpening(source, itemId) {
      opening.delete(keyOf(source, itemId))
    },
    /**
     * Whether `tabId` is one of this host's run tabs, from memory, so it holds from before open() until the host
     * stops, even when the record's save failed: 'run' for a recorded tab; 'opening' while any open() is in flight
     * (its tab id is not known yet, and its prompt may run before open() resolves), for every tab; 'unknown' after an
     * open that gave no tab id, for every tab; 'restoring' while restored runs are not matched to their tabs yet (see
     * `restoring`), for every tab; 'suspect' for a tab seen then that no record claimed, when the grace ended with a
     * restored run unmatched (until that tab closes); false otherwise. A project's tabs all live in its one window, so this
     * host opened every run tab a `ccc` call here can come from.
     */
    runTabOf(tabId) {
      if (blind) return 'unknown'
      if (opening.size) return 'opening'
      if (restoring()) return 'restoring'
      if (suspects.has(tabId) && (unresolved || restoring())) return 'suspect'
      for (const rec of records.values()) if (rec.tabId === tabId) return 'run'
      return false
    },
    /**
     * Store the run's opening mark before its open() is asked (its prompt may run before open() resolves, and a restart
     * in between must know). Throws when the write fails: the caller does not open.
     */
    async markOpening(runId) {
      marks = [...marks.filter((m) => m.runId !== runId), { runId, at: now() }].slice(-MARKS_MAX)
      try {
        await saveMarks()
      } catch (e) {
        marks = marks.filter((m) => m.runId !== runId)
        throw e
      }
    },
    /** The open was refused (no tab): its mark goes. */
    async unmarkOpening(runId) {
      if (!marks.some((m) => m.runId === runId)) return
      marks = marks.filter((m) => m.runId !== runId)
      await saveMarks()
    },
    /** An open() resolved with no tab id: see `blind`. */
    markBlind() {
      blind = true
    },
    isBlind: () => blind,
    /** The opened tab's record (after `open()` resolved with its tab id). */
    async record(rec) {
      const k = keyOf(rec.source, rec.itemId)
      records.delete(k)
      records.set(k, { sessionId: null, deliveries: 0, stopped: false, takenOver: false, ...rec })
      while (records.size > RUNS_MAX) records.delete(records.keys().next().value)
      await save()
    },

    /**
     * Why nothing may be delivered into the record's tab any more (a reason for the log), or null.
     * Taken over first: it is what the person did, and it outlasts the other two.
     */
    blocked(rec) {
      if (rec.takenOver) return 'taken over: you typed in the tab'
      if (rec.stopped) return 'stopped: the session ran ccc secretary stop'
      if (rec.deliveries >= DELIVERY_MAX) return `delivery cap: ${DELIVERY_MAX} updates were delivered into this tab`
      return null
    },

    /** Make `item` the key's pending update; returns the rev it replaced (null: none was pending). */
    setPending(source, itemId, item) {
      const k = keyOf(source, itemId)
      const old = pending.get(k)
      pending.set(k, { source, itemId, item, at: now() })
      return old ? old.item.rev : null
    },
    pendingOf: (source, itemId) => pending.get(keyOf(source, itemId)) || null,
    dropPending: (source, itemId) => pending.delete(keyOf(source, itemId)),
    /** Every pending update, oldest first. */
    pendings: () => [...pending.values()],
    clearPending: () => pending.clear(),

    /** An update reached the send gate: one delivery more, and the tab now knows `rev`. */
    async delivered(source, itemId, rev) {
      const rec = records.get(keyOf(source, itemId))
      if (!rec) return
      rec.deliveries++
      rec.rev = str(rev, 300)
      await save()
    },

    /** The record whose run id this is (the stop command names it), or null. */
    byRunId(runId) {
      for (const [k, rec] of records) if (rec.runId && rec.runId === runId) return { key: k, record: rec }
      return null
    },
    /** The session said stop: nothing more is delivered into its tab (stored, so a restart keeps it). */
    async stop(source, itemId) {
      const k = keyOf(source, itemId)
      const rec = records.get(k)
      if (!rec) return
      pending.delete(k)
      if (rec.stopped) return
      rec.stopped = true
      await save()
    },

    /**
     * Queue the item at the cap. One entry per key (its place kept); a new key at 50 pushes the oldest
     * out, which is returned so the host logs it and releases its claim. `runId`: the run the item's
     * app-wide claim was taken for (claims.js); the open uses it, so the claim stays the same.
     */
    enqueue(source, itemId, runId = null) {
      const k = keyOf(source, itemId)
      if (queue.has(k)) return null
      let out = null
      if (queue.size >= QUEUE_MAX) {
        const [oldest, ref] = queue.entries().next().value
        queue.delete(oldest)
        out = ref
      }
      queue.set(k, { source, itemId, at: now(), runId })
      return out
    },
    /** The item's queue entry (`{ source, itemId, at, runId }`), or null. */
    queuedOf: (source, itemId) => queue.get(keyOf(source, itemId)) || null,
    unqueue(source, itemId) {
      return queue.delete(keyOf(source, itemId))
    },
    isQueued: (source, itemId) => queue.has(keyOf(source, itemId)),
    /** The queue, oldest first. */
    queued: () => [...queue.values()],
    clearQueue: () => queue.clear(),

    /** Every record with its tab's status (null: not in the list) and its pending rev (null: none), for the panel and the status. */
    list() {
      return [...records].map(([k, r]) => {
        const tab = tabOf(r)
        const p = pending.get(k)
        return { ...r, status: tab ? tab.status : null, pending: p ? p.item.rev : null }
      })
    },
  }
}

module.exports = { KEY, OPENING_KEY, RUNS_MAX, DELIVERY_MAX, QUEUE_MAX, FRESH_MS, RESTORE_GRACE_MS, EARLY_END_MS, HOLDS_SLOT, MAX_RUNNING, keyOf, maxRunningOf, recordOf, createRuns }
