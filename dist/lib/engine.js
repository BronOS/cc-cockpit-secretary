'use strict'
// The work of one window: which feed items Secretary judges, one model request at a time, and the annotations.
//
// Items come from the feed store (sources.js, Inbox's own checks, over `useAll('inbox-feed')`). After any change of
// a source, `reconcile(pluginId)` compares its items with what this window holds.
//
// - Armed: nothing is read through `content` and nothing is asked of the model until a collector has called the
//   annotate `snapshot()` (or an earlier life of this plugin in this project saw one: plugin.js). No Inbox, no work.
// - First run reads (a page setting): per project and source, `b:` is when the source's first snapshot reached this
//   project's Secretary. `new` (the default) judges only items whose time is after it, or whose rev changes while
//   this window watches; `unread3d` also unread items no older than 3 days before it; `all` everything. An item not
//   judged gets no annotation: Inbox places it by its own rules.
// - Basis: what a verdict was made from, `h(instructions in force, the model list's connectionId, PROMPT_VERSION)`
//   plus `:content` or `:preview`. An item needs work when no verdict exists for its rev and basis. A change of the
//   instructions re-judges every item, the rows keeping their old verdict meanwhile (only re-placed); a change of the
//   model servers keeps the connectionId, so it does not (nor does a failed mark go: 0.1.2's model change cleared it).
// - The queue is worked unread first, then newest; an item whose rev moved while it was being judged goes to the
//   front. One entry at a time: (1) the app-wide cache (another window, an earlier run); (2) with the model ready,
//   the claim, the cache once more, the full item (`content`, paced to one call per source every 2 s: a source
//   answers at most 30 a minute), one request; (3) the answer checked.
// - An answer that is not usable (not JSON, an unknown group, a score that is no integer, Claude's error) is retried
//   at 1, 5 and 30 minutes, then marked failed for that rev and basis in app storage: other windows skip it, and the
//   row says "not judged yet" until a new rev or basis. A model that is down or misconfigured leaves every item
//   pending and is asked again on its backoff; a request that times out holds this window's requests 1, 2, then 5
//   minutes (a busy local server queues one generation at a time).
// - A new rev while an older verdict is shown: the old verdict stands in (`sec:stale`, never the special group) at
//   most 60 s while the model is healthy, then the row is pending. An answer for a rev that moved on is neither
//   cached nor emitted.
// - An item read after a verdict made while it was unread is judged again once (`judgeReadAgain`): reading keeps the
//   rev, and the instructions decide where a read item goes. The new verdict only places.
// - "Already read items always go to Rest" (an app setting, off by default): while it is on and the instructions have a
//   group named Rest (id `rest`, never the special group), an eligible read item is placed there by the rule, with no
//   model request and no action (`by: 'rule'`). The rule is applied at the cache look, after the person's verdict (which
//   always wins) and before any model verdict or failed mark, so it needs no model and survives a restart. It is not in
//   the basis (that would re-ask the model for every unread item at each flip): `fits` asks it instead, so a flip
//   re-places every item at once (`rebasis`), on to Rest and off back to the cached model verdicts. Never stored or
//   logged; its rev gets a sight, so a model verdict made later for the same rev (the switch off, or unread again at the
//   same rev) only places. The one exception: a model verdict of the rev in the special group (filed) keeps its group,
//   so a filing still runs where allowed, but is shown in Rest until filed (its `keep` on screen; `display`). A new
//   rev that is unread is judged by the model.
// - Trial mode is always on in this slice: nothing is acted on; the picks show as would-do labels and in the log.
// Logs carry counts and fixed words only, never item text, a title or an answer.

const { annotationOf } = require('./annotate')
const { schemaOf, checkAnswer } = require('./answer')
const { contentOf } = require('./content')
const { offerOf, OFFERED, isPlaybookAction } = require('./offer')
const mayOffer = (id) => OFFERED.has(id) || isPlaybookAction(id)
const { PROMPT_VERSION, CHARS_PER_TOKEN, systemOf, userOf, freshTags, zone } = require('./prompt')
const { dayOf, h, keyOf, realClock, why, withTimeout } = require('./util')
const { restGroupOf } = require('./instructions')

const RETRY_MS = Object.freeze([60000, 5 * 60000, 30 * 60000])
/** A failed read of a source's first-sight time is tried again after this. */
const BASELINE_RETRY_MS = 30000
/** After a pass of the queue ended with a throw. */
const PUMP_RETRY_MS = 5000
const CONTENT_MS = 25000
const CONTENT_GAP_MS = 2000
const SOURCE_NULLS = 3
const SOURCE_BACKOFF_MS = 5 * 60000
const HOLD_MS = Object.freeze([60000, 2 * 60000, 5 * 60000])
const LOSER_WAIT_MS = 15000
const STALE_MS = 60000
const MISCONFIGURED_RECHECK_MS = 60000
const UNREAD_WINDOW_MS = 3 * 86400000
const CLEARED_MAX = 500
const MAX_ANNOTATIONS = 5000
const LOG_FLUSH_MS = 2000
const MS_KEEP = 50
// HTTP answers to a chat that say the setup is wrong (key, payment, path, the model name), not the item.
const SETUP_CODES = new Set([401, 402, 403, 404])
/** A rule verdict's basis and why: fixed words, never the model's. */
const RULE_BASIS = 'rule'
const RULE_WHY = 'Already read: placed in Rest by your setting.'

/**
 * `deps`: `sources` (getter: the feed store), `store`, `model` (model.js), `emit(event, data)` (inbox-annotate),
 * `instructions()` → the merged instructions (`merge()`'s result), `modelKey()` → the model list's connectionId
 * (plugin.js), `firstRun()` → 'new' | 'unread3d' | 'all', `readRest()` → the "Already read items always go to Rest"
 * switch, `projectDir`, `clock`, `log`, `rand` (tag hex, tests).
 */
function createEngine(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const sources = () => (typeof deps.sources === 'function' ? deps.sources() : deps.sources)
  /** key -> { source, id, rev, time, read, item, hasContent, kind, label, eligible } */
  const items = new Map()
  /** key -> verdict this window holds for the item's current rev (cache or model) */
  const results = new Map()
  /** key -> { rev, state: 'pending' | 'judged' | 'stale' | 'failed', verdict?, until? } what was emitted last */
  const shown = new Map()
  /** key -> { rev, basis } given up on */
  const failed = new Map()
  /** key -> what the last judge of this window had: `{ rev, now, tz, history, lookups }` (for a saved correction). */
  const inputs = new Map()
  /** This project, for the news gate's "first verdict of the rev" (each project acts by its own instructions). */
  const projectTag = h(deps.projectDir || '').slice(0, 8)
  /**
   * key -> a re-judge asked for by the watch (a Jira issue the item names became done or changed assignee): `{ rev,
   * newerThan, tag }`. Only a verdict newer than the one shown answers it; the claim carries the change's tag, so one
   * window judges it, and every window takes that verdict from the cache.
   */
  const rejudges = new Map()
  /** key -> the rev judged again because the person read it (once per rev: read, unread, read again does not loop). */
  const readRejudged = new Map()
  /** key -> queue entry */
  const queue = new Map()
  /** source -> { nulls, notBefore, nextContentAt } */
  const sourceState = new Map()
  /** source -> b: time (loaded once per source) */
  const baselines = new Map()
  /** Items this project judged or took a verdict for (this window, or found in the store at first sight). */
  const judgedHere = new Set()
  const baselineRetry = new Set()
  /** key -> the rev this window took from the cache: never news in this window (its re-judge only re-places). */
  const unsighted = new Map()
  /** pluginId -> the newest reconcile pass's promise (passes of one source run one after another). */
  const reconcileChains = new Map()
  /** key -> the first rev this window saw for the item (a later rev is a change: judged whatever its time) */
  const firstSeen = new Map()
  const counters = { requests: 0, cacheHits: 0, verdicts: 0, invalid: 0, failed: 0, timeouts: 0, contentNulls: 0, claimsLost: 0, dropped: 0 }
  const msList = []
  let today = { day: dayOf(clock.now()), placed: 0, would: 0, did: 0 }
  let lastError = null
  let modelState = { state: 'unknown', reason: '', checkedAt: 0, nextAt: 0 }
  let holdUntil = 0
  let holdStreak = 0
  let collected = false
  let busy = false
  let wakeAgain = false
  let immediate = false
  let wakeTimer = null
  let disposed = false
  let eff = null // the merged instructions in force
  let basisCore = null
  /** The read rule: the switch as last read, and the Rest group's id while it is on and one exists (else null). */
  let ruleOn = false
  let rest = null
  const logged = new Set()
  let pendingLog = []
  let logTimer = null
  const staleTimers = new Map()

  const noteError = (category, code) => {
    lastError = { category, code: code ?? null, at: clock.now() }
  }

  let emitFailed = false
  function emit(event, data) {
    try {
      deps.emit(event, data)
    } catch {
      if (!emitFailed) log.warn(`emit ${event}: failed (later failures are not logged)`)
      emitFailed = true
    }
  }

  // ---- what to judge ----

  /** The instructions in force and the basis they give; recomputed on `rebasis()`. */
  async function refreshBasis() {
    eff = await deps.instructions()
    basisCore = eff && eff.ok ? h(eff.text, deps.modelKey(), PROMPT_VERSION) : null
    ruleOn = !!deps.readRest && deps.readRest() === true
    rest = ruleOn && basisCore ? restGroupOf(eff) : null
  }
  const basisOf = (kind) => (basisCore ? `${basisCore}:${kind}` : null)

  /** The read rule places this item: the switch is on, a Rest group exists, and the item is judged here and read. */
  const ruled = (it) => rest !== null && !!it && it.eligible === true && it.read === true
  /**
   * The one model verdict the rule leaves alone: the rev's in the special group (filed, or would-file in Trial mode).
   * The owner's word is "always" (2026-12-11): a Mark read, Secretary's own or a would-do, keeps no read item out of
   * Rest. Filed stays filed: moving the row to Rest would also leave its filing's Undo on a row not in Filed. Told by
   * the verdict, not by the ledger, so every window places it alike (another window's ledger copy is up to a minute old).
   */
  const exempt = (v, it) => !!v && v.by === 'model' && v.rev === it.rev && !!eff && !!eff.special && v.group === eff.special

  /** Whether `v` is a verdict this window may show for item `it` now. The person's (Wrong?) holds for its rev. */
  /** A person's verdict counts in this project only when its group is one of this project's (another may differ). */
  const personFits = (v) => !!eff && eff.ok && eff.groups.some((g) => g.id === v.group)

  function fits(v, it) {
    if (!v || v.rev !== it.rev) return false
    if (v.by === 'person') return personFits(v)
    // The rule's verdict holds only while the rule places the item (off, unread again, Rest renamed: it does not).
    if (v.by === 'rule') return ruled(it) && v.group === rest
    // While the rule places the item, a model verdict holds only in the special group (filed).
    if (ruled(it) && !exempt(v, it)) return false
    if (v.basis === basisOf('content')) return it.hasContent
    if (v.basis === basisOf('preview')) return !it.hasContent || v.fallback === true
    return false
  }

  function eligibleOf(it, b) {
    const mode = deps.firstRun()
    if (mode === 'all') return true
    // Judged in this project before (this window, or a verdict or a cache take stored for it): it stays judged after a
    // restart, when its change since the first sight is no longer in memory, or after an unread item was read.
    if (judgedHere.has(keyOf(it.source, it.id))) return true
    if (b === null || b === undefined) return false
    if (it.time > b) return true
    const first = firstSeen.get(keyOf(it.source, it.id))
    if (first !== undefined && first !== it.rev) return true
    if (mode === 'unread3d') return it.read === false && it.time >= b - UNREAD_WINDOW_MS
    return false
  }

  // ---- emitting ----

  /**
   * The verdict as shown: a filing verdict of a read item under the read rule waits in Rest, not in the model's keep
   * group (Trial mode never files, so its would-file rows sat in Now). Only the shown copy: the held verdict, the cache
   * and the actor keep the model's. Told by the read state and the switch, so every window shows it alike.
   */
  const display = (it, v) => (v && ruled(it) && exempt(v, it) && v.keep !== rest ? { ...v, keep: rest } : v)

  /** Show the held filing verdict again when the read rule's say on its keep group may have changed (read, a flip). */
  function reshow(key) {
    const it = items.get(key)
    const r = results.get(key)
    const s = shown.get(key)
    if (it && r && s && s.state === 'judged' && r.rev === it.rev && s.rev === it.rev && r.by === 'model' && eff && eff.special && r.group === eff.special) show(key, 'judged', r)
  }

  function show(key, state, v) {
    const it = items.get(key)
    if (!it) return
    v = display(it, v)
    const prev = shown.get(key)
    shown.set(key, { rev: it.rev, state, verdict: v || null })
    if (state !== 'stale') clearStale(key)
    // The placement decides for itself whether anything changed (notes, the filed record, `today` move it too).
    if (deps.onShow) {
      try {
        deps.onShow(key)
      } catch (e) {
        log.warn(`placement: ${why(e)}`)
      }
    }
    const a = annotationOf(it.source, it.id, it.rev, v, state, eff ? eff.special : null)
    if (prev && prev.rev === it.rev && prev.state === state && JSON.stringify(prev.verdict) === JSON.stringify(v || null)) return
    emit('annotation', a)
  }

  function clear(keys) {
    const list = []
    for (const key of keys) {
      if (!shown.has(key)) continue
      shown.delete(key)
      clearStale(key)
      const [source, id] = key.split('\u0000')
      list.push({ source, id })
    }
    for (let i = 0; i < list.length; i += CLEARED_MAX) emit('cleared', { keys: list.slice(i, i + CLEARED_MAX) })
    if (deps.onClear && list.length) {
      try {
        deps.onClear(list)
      } catch (e) {
        log.warn(`placement: ${why(e)}`)
      }
    }
  }

  function clearStale(key) {
    const t = staleTimers.get(key)
    if (t !== undefined) {
      clock.clearTimeout(t)
      staleTimers.delete(key)
    }
  }

  /** The annotations this window shows now: a snapshot answer. */
  function current() {
    const out = []
    for (const [key, s] of shown) {
      if (out.length >= MAX_ANNOTATIONS) break
      const it = items.get(key)
      if (it && it.rev === s.rev) out.push(annotationOf(it.source, it.id, it.rev, s.verdict, s.state, eff ? eff.special : null))
    }
    return out
  }

  // ---- reconcile ----

  function enqueue(it, front = false) {
    const key = keyOf(it.source, it.id)
    const q = queue.get(key)
    if (q && q.rev === it.rev) {
      q.time = it.time
      q.read = it.read
      if (front) q.front = true
      // The rule's work is a cache look (no model): an entry parked for the model is looked at again now.
      if (ruled(it)) q.looked = false
      return
    }
    queue.set(key, { source: it.source, id: it.id, rev: it.rev, time: it.time, read: it.read, attempts: 0, timeouts: 0, notBefore: 0, looked: false, front, fallback: false })
  }

  function needsWork(key, it) {
    if (!it.eligible || !basisCore) return false
    const rj = rejudges.get(key)
    const r = results.get(key)
    // The person's verdict for the rev ends any re-judge (a Wrong? whose save failed is held only here: a re-judge's
    // answers would all be dropped behind it and asked again, for good).
    if (rj && rj.rev === it.rev && !(r && r.by === 'person' && r.rev === it.rev)) return true
    if (fits(r, it)) return false
    // Before the failed mark: a read item the model gave up on goes to Rest too.
    if (ruled(it)) return true
    const f = failed.get(key)
    // A rule verdict that no longer holds is looked at again (the cache look finds the failed mark and shows it).
    if (f && f.rev === it.rev && (f.basis === basisOf('content') || f.basis === basisOf('preview')) && !(r && r.by === 'rule' && r.rev === it.rev)) return false
    return true
  }

  /**
   * Bring this window in line with one source's items now (any change of the source), one pass at a time per source: a pass awaits (the first-sight time,
   * first-sight lookups) holding the snapshot it read, and a later pass that finished first was overwritten by it
   * (older revs back, items it added deleted as gone). A pass queued behind another reads the view afresh.
   */
  function reconcile(pluginId) {
    const prev = reconcileChains.get(pluginId) || Promise.resolve()
    const p = prev.catch(() => {}).then(() => reconcileNow(pluginId))
    reconcileChains.set(pluginId, p)
    p.catch(() => {}).finally(() => {
      if (reconcileChains.get(pluginId) === p) reconcileChains.delete(pluginId)
    })
    return p
  }

  async function reconcileNow(pluginId) {
    if (disposed) return
    const view = sources() ? sources().get(pluginId) : null
    if (view && view.loaded && !baselines.has(pluginId)) {
      const b = await deps.store.baseline(deps.projectDir, pluginId)
      if (disposed) return
      if (typeof b === 'number') baselines.set(pluginId, b)
      else if (!baselineRetry.has(pluginId)) {
        // A failed read is not this source's answer for the window's life (nothing older would ever be judged): tried
        // again shortly, and meanwhile only items judged here before are.
        baselineRetry.add(pluginId)
        clock.setTimeout(() => {
          baselineRetry.delete(pluginId)
          if (!disposed) reconcile(pluginId).catch(() => {})
        }, BASELINE_RETRY_MS)
      }
    }
    const fresh = new Map()
    const firstSight = []
    if (view) {
      const hasContent = view.features.has('content')
      for (const it of view.items) {
        const key = keyOf(pluginId, it.id)
        if (!firstSeen.has(key)) {
          firstSeen.set(key, it.rev)
          firstSight.push(key)
        }
        fresh.set(key, { source: pluginId, id: it.id, rev: it.rev, time: it.time, read: it.read, item: it, hasContent, kind: view.desc.kind, label: view.desc.label })
      }
    }
    // Items first seen by this window that its first-run rule would leave out: judged in this project before?
    // One look per item per window life (the stored record's verdict for this project, or a sight of this rev).
    if (firstSight.length && deps.firstRun() !== 'all') {
      const b0 = baselines.has(pluginId) ? baselines.get(pluginId) : null
      const look = firstSight.filter((k) => !eligibleOf(fresh.get(k), b0))
      for (let i = 0; i < look.length; i += 20) {
        await Promise.all(
          look.slice(i, i + 20).map(async (k) => {
            const it = fresh.get(k)
            try {
              if (deps.store.judgedIn && (await deps.store.judgedIn(it.source, it.id, it.rev, projectTag))) judgedHere.add(k)
            } catch {}
          })
        )
        if (disposed) return
      }
    }
    const gone = []
    for (const [key, it] of items) {
      if (it.source !== pluginId || fresh.has(key)) continue
      // Gone, missing from an ok sync, or the source left: no longer this window's business.
      items.delete(key)
      queue.delete(key)
      results.delete(key)
      failed.delete(key)
      firstSeen.delete(key)
      judgedHere.delete(key)
      unsighted.delete(key)
      inputs.delete(key)
      rejudges.delete(key)
      readRejudged.delete(key)
      gone.push(key)
    }
    clear(gone)
    const b = baselines.has(pluginId) ? baselines.get(pluginId) : null
    for (const [key, it] of fresh) {
      const before = items.get(key)
      it.eligible = eligibleOf(it, b) || (before ? before.eligible && before.rev === it.rev : false)
      items.set(key, it)
      // A flip to read at the same rev (the person's "handled", or Secretary's own mark read): kept for the history.
      if (before && before.rev === it.rev && before.read === false && it.read === true && deps.onReadFlip) {
        Promise.resolve()
          .then(() => deps.onReadFlip(it))
          .catch(() => {})
      }
      if (!it.eligible) {
        queue.delete(key)
        if (shown.has(key)) clear([key])
        continue
      }
      const r = results.get(key)
      if (r && r.rev !== it.rev) results.delete(key)
      const s = shown.get(key)
      if (s && s.rev !== it.rev) {
        // A new rev while an older verdict shows: it stands in at most 60 s while the model is healthy.
        if (s.verdict && (s.state === 'judged' || s.state === 'stale') && modelState.state === 'ready') startStale(key, s.verdict)
        else show(key, 'pending', null)
      } else if (!s) show(key, 'pending', null)
      if (needsWork(key, it)) enqueue(it, !!before && before.rev !== it.rev && wasWorking(key))
      else queue.delete(key)
      judgeReadAgain(key, !!before && before.rev === it.rev && before.read === false && it.read === true)
      reshow(key)
    }
    wake()
  }

  /**
   * The item is read now and the verdict it shows was made while it was unread: judged again (tag `read`, one request),
   * so the instructions decide where a read item goes ("Rest: things I have already read"). Reading does not change
   * the rev, so without this a DM placed in Now stays there after the person read it. Checked at a flip this window
   * sees and whenever a verdict is applied (a restart's cache take, an item read while cockpit was closed or in
   * another window, a flip that landed while the first judge was on its way). Not when the read is the verdict's own
   * doing: its Mark read (done, or would-do in Trial mode) or its filing (the model would call a filed item "already
   * read" and move it out of Filed). Never for the person's verdict; once per rev in this window (set only when the
   * re-judge was taken: one refused because the item is queued is checked again when that verdict lands). Like every
   * re-judge it only places: the rev's first verdict exists, so the news gate refuses any action.
   * `flipped`: this window saw the flip, which tells for a verdict that does not record its read state.
   */
  function judgeReadAgain(key, flipped) {
    const it = items.get(key)
    const v = results.get(key)
    // Under the read rule a read item is placed by the rule, never asked of the model again.
    if (!it || it.read !== true || !v || v.rev !== it.rev || v.by === 'person' || v.by === 'rule' || ruled(it)) return
    if (!(v.read === false || (v.read === undefined && flipped))) return
    if (readRejudged.get(key) === it.rev) return
    if ((Array.isArray(v.actions) && v.actions.includes('markRead')) || (eff && eff.special && v.group === eff.special)) return
    // Not at the front: a read item waits behind unread ones (a start after the person read many items elsewhere).
    if (rejudge(it.source, it.id, 'read', false)) readRejudged.set(key, it.rev)
  }

  /**
   * Judge the item's current rev again (the watch: a Jira issue it names changed; the person read it). Never for a rev
   * the person corrected, nor while the item is queued anyway; at most once per change `tag`. The new verdict only
   * places: the rev's first verdict exists, so the news gate refuses any action (and decide is told it is not first,
   * should that verdict's write have failed). `front`: ahead of the queue (the watch's change).
   */
  function rejudge(source, id, tag, front = true) {
    const key = keyOf(source, id)
    const it = items.get(key)
    // Under the read rule a read item is never asked of the model (the Jira watch included): the rule places it.
    if (!it || !it.eligible || !basisCore || ruled(it)) return false
    const cur = results.get(key)
    if (!cur || cur.rev !== it.rev || cur.by === 'person') return false
    const was = rejudges.get(key)
    if ((was && was.tag === tag) || queue.has(key)) return false
    rejudges.set(key, { rev: it.rev, newerThan: cur.at, tag: String(tag).slice(0, 32) })
    enqueue(it, front)
    wake()
    return true
  }

  const working = new Set()
  const wasWorking = (key) => working.has(key)

  // The 60 s run from when the row first went stale: a thread whose rev keeps moving must not hold an old verdict
  // for good, so a later rev keeps the deadline it found.
  function startStale(key, v) {
    const running = staleTimers.has(key)
    show(key, 'stale', v)
    if (running) return
    staleTimers.set(
      key,
      clock.setTimeout(() => {
        staleTimers.delete(key)
        const s = shown.get(key)
        if (s && s.state === 'stale') show(key, 'pending', null)
      }, STALE_MS)
    )
  }

  /** The model left `ready`: rows standing in with an old verdict go pending now. */
  function staleToPending() {
    for (const [key, s] of shown) if (s.state === 'stale') show(key, 'pending', null)
  }

  // ---- the worker ----

  function wake() {
    if (disposed || immediate) return
    immediate = true
    setImmediate(() => {
      immediate = false
      void pump()
    })
  }

  function wakeAt(at) {
    if (wakeTimer !== null) clock.clearTimeout(wakeTimer)
    wakeTimer = clock.setTimeout(() => {
      wakeTimer = null
      wake()
    }, Math.max(0, at - clock.now()))
  }

  const better = (a, b) => {
    // Front first, then unread before read, then newest.
    if (!!a.front !== !!b.front) return !!a.front
    const ua = a.read === false
    const ub = b.read === false
    if (ua !== ub) return ua
    return a.time > b.time
  }

  /** The next entry: a cache look first (no model needed), else a due one when the model may be asked. */
  function pick() {
    const now = clock.now()
    let look = null
    let best = null
    let soonest = Infinity
    const mayAsk = collected && modelState.state === 'ready' && holdUntil <= now
    for (const q of queue.values()) {
      if (!q.looked) {
        if (!look || better(q, look)) look = q
        continue
      }
      if (!collected) continue
      const st = sourceState.get(q.source)
      const it = items.get(keyOf(q.source, q.id))
      const usesContent = !!it && it.hasContent && !q.fallback
      const due = Math.max(q.notBefore, st && usesContent ? Math.max(st.notBefore || 0, st.nextContentAt || 0) : 0)
      if (due > now) {
        soonest = Math.min(soonest, due)
        continue
      }
      if (!mayAsk) continue
      if (!best || better(q, best)) best = q
    }
    if (look) return { q: look, soonest }
    if (!mayAsk && collected && queue.size && [...queue.values()].some((q) => q.looked)) {
      soonest = Math.min(soonest, holdUntil > now ? holdUntil : Infinity, modelState.nextAt || Infinity)
    }
    return { q: best, soonest }
  }

  async function pump() {
    // A wake while a pass runs is kept, not dropped: the pass may already have picked under the old state (a Save of the
    // model list resets the model state while an item is being judged), and nothing else would wake it again.
    if (busy) {
      wakeAgain = true
      return
    }
    if (disposed) return
    wakeAgain = false
    busy = true
    try {
      if (collected && queue.size && modelState.state !== 'ready' && clock.now() >= modelState.nextAt) await checkHealth()
      for (;;) {
        if (disposed) return
        const { q, soonest } = pick()
        if (!q) {
          if (soonest !== Infinity) wakeAt(soonest)
          return
        }
        await work(q)
      }
    } catch (e) {
      log.warn(`engine: ${why(e)}`)
      // A throw ends this pass: the queue is picked up again shortly, not at the next source change.
      if (!disposed) wakeAt(clock.now() + PUMP_RETRY_MS)
    } finally {
      busy = false
      if (wakeAgain && !disposed) {
        wakeAgain = false
        wake()
      }
    }
  }

  async function checkHealth() {
    let r
    try {
      r = await deps.model.health()
    } catch {
      r = { state: 'down', reason: 'health check failed' }
    }
    const was = modelState.state
    const now = clock.now()
    const nextAt = r.state === 'ready' ? 0 : r.state === 'misconfigured' ? now + MISCONFIGURED_RECHECK_MS : r.retryAt || now + 2000
    modelState = { state: r.state, reason: r.reason || '', checkedAt: now, nextAt }
    if (was === 'ready' && r.state !== 'ready') staleToPending()
    if (r.state !== 'ready') noteError(r.state)
  }

  function modelFailed(kind, code) {
    const now = clock.now()
    const was = modelState.state
    const down = kind === 'down'
    const reason = down ? 'the model stopped answering' : kind === 'http' ? `the server refused the request (${code})` : 'the model is not set up'
    modelState = { state: down ? 'down' : 'misconfigured', reason, checkedAt: now, nextAt: now + (down ? 2000 : MISCONFIGURED_RECHECK_MS) }
    if (was === 'ready') staleToPending()
  }

  /** Drop `q` from the queue only while it is still the item's entry (a newer rev may have replaced it). */
  const drop = (q) => {
    const key = keyOf(q.source, q.id)
    if (queue.get(key) === q) queue.delete(key)
  }

  const live = (q) => {
    const it = items.get(keyOf(q.source, q.id))
    return !!it && it.rev === q.rev && it.eligible && !disposed
  }

  /** The cache for the queued rev: a hit is shown; a failed mark for this basis ends the item's work for this rev. */
  /**
   * A model verdict without the actions a person's "Should not …" ruled out for its rev (`nots`), in any project: a
   * "not file" also takes it out of the special group (to its keep group, else the first other group).
   */
  function withoutNot(v, nots) {
    if (!nots.length) return v
    const special = eff && eff.special
    const unfile = nots.includes('file') && special && v.group === special
    const keep = v.keep && v.keep !== special ? v.keep : ((eff.groups.find((g) => g.id !== special) || { id: v.group }).id)
    return { ...v, actions: v.actions.filter((x) => !nots.includes(x)), ...(unfile ? { group: keep } : {}) }
  }

  async function fromCache(q) {
    q.looked = true
    const key = keyOf(q.source, q.id)
    const rec = await deps.store.getItem(q.source, q.id)
    if (!live(q)) {
      drop(q)
      return true
    }
    const it = items.get(key)
    q.rec = rec
    // The person's verdict for the rev first, whatever basis it was written under.
    const rj = rejudges.get(key)
    const newer = (x) => !rj || rj.rev !== it.rev || (typeof x.at === 'number' && x.at > rj.newerThan)
    let v = rec ? rec.verdicts.find((x) => x.by === 'person' && x.rev === it.rev && personFits(x)) || rec.verdicts.find((x) => fits(x, it) && newer(x)) : null
    // A verdict stored before verdicts kept their read state: the record's `read` is the state its newest write judged
    // under, so it tells for the newest verdict only (a later read of the item is judged again: judgeReadAgain).
    if (v && v.by !== 'person' && v.read === undefined && rec.verdicts[0] === v) v = { ...v, read: rec.read }
    // A model verdict from the cache leaves out what a person said must not be done to the rev, in any project.
    if (v && v.by !== 'person') v = withoutNot(v, rec.verdicts.filter((x) => x.by === 'person' && x.rev === it.rev && Array.isArray(x.not)).flatMap((x) => x.not))
    // The read rule: after the person's verdict, before any model verdict (`fits` let through only one in the special
    // group) and before the failed mark. No model is needed: it works while the model is down. The summary and
    // score of the rev's model verdict stay, when there is one.
    if (!v && ruled(it)) {
      const mv = rec ? rec.verdicts.find((x) => x.by === 'model' && x.rev === it.rev) : null
      v = { rev: it.rev, basis: RULE_BASIS, at: clock.now(), group: rest, keep: rest, score: mv ? mv.score : 0, summary: mv ? mv.summary : '', why: RULE_WHY, due: '', actions: [], by: 'rule', read: true }
    }
    if (v) {
      if (v.by !== 'rule') counters.cacheHits++
      // This project has now seen the rev with a verdict: a later re-judge here (an instructions edit, the Jira watch)
      // is not the rev's first verdict, so it only re-places. Awaited, so the sight is down before anything else runs.
      if (deps.store.sight) {
        await deps.store.sight(q.source, q.id, q.rev, projectTag)
      }
      // In this window a rev taken from the cache is never news, whether its sight was written or not (a failed write
      // leaves the counter at 0; prune may drop the key of an item other windows stopped showing).
      unsighted.set(key, q.rev)
      await deps.store.touch(q.source, q.id, rec)
      // A Wrong? pressed while the sight and touch were written stands: the model's verdict would replace it on screen.
      const r = results.get(key)
      if (v.by !== 'person' && r && r.by === 'person' && r.rev === q.rev) {
        drop(q)
        return true
      }
      // A verdict from the cache only places: acting is for the window that judged the rev first.
      apply(key, v, deps.preview ? safePreview(it, v) : null)
      return true
    }
    const fm = rec ? rec.failed.find((f) => f.rev === q.rev && (f.basis === basisOf('content') || f.basis === basisOf('preview'))) : null
    if (fm) {
      failed.set(key, { rev: fm.rev, basis: fm.basis })
      drop(q)
      show(key, 'failed', null)
      return true
    }
    return false
  }

  function safePreview(it, v) {
    try {
      return deps.preview(it, v)
    } catch {
      return null
    }
  }

  /**
   * Show a verdict and log it once. `outcome`: what became of its actions, `{ did, would, refused: [{ action, note }] }`
   * (the actor's, or the show-time preview's); null: every pick counts as would-do (no actor wired).
   */
  function apply(key, v, outcome) {
    const it = items.get(key)
    if (!it || it.rev !== v.rev) return
    // A model verdict's picks are only actions the offer can ever hold: the basis does not cover the offer, so a cached
    // verdict judged under a wider one (Mark unread on a read item, before the offer became an allow-list) would still
    // show and log "would mark unread". Not the item's offer now: a Mark read Secretary did takes Mark read out of it,
    // and the row must keep the pick (its Wrong? "Should not mark read" undoes it). The person's verdict is kept as is.
    if (v.by !== 'person' && Array.isArray(v.actions) && v.actions.some((a) => !mayOffer(a))) v = { ...v, actions: v.actions.filter(mayOffer) }
    results.set(key, v)
    judgedHere.add(key)
    const q = queue.get(key)
    if (q && q.rev === v.rev) queue.delete(key)
    const rj = rejudges.get(key)
    if (rj && (rj.rev !== v.rev || v.by === 'person' || v.by === 'rule' || v.at > rj.newerThan)) rejudges.delete(key)
    show(key, 'judged', v)
    // The rule's verdict is not logged: it is no decision, and turning the switch on over a read backlog would push the
    // model's decisions out of the 200-line log. `ccc secretary why` tells it.
    if (v.by === 'person' || v.by === 'rule') return
    // A read re-judge counts only once it ran on the read item: one that judged it unread (read and unread again before
    // it started, another window's verdict made unread) leaves one more for the next read. No loop: each needs the item
    // unread when a judge reads it, then read again.
    if (v.read === false && readRejudged.get(key) === v.rev) readRejudged.delete(key)
    judgeReadAgain(key, false)
    const lk = `${key}\u0000${v.rev}\u0000${v.basis}`
    if (!logged.has(lk)) {
      logged.add(lk)
      const d = dayOf(clock.now())
      if (d !== today.day) today = { day: d, placed: 0, would: 0, did: 0 }
      today.placed++
      const picks = [...(eff && eff.special && v.group === eff.special ? ['file'] : []), ...v.actions]
      const o = outcome || { did: [], would: picks, refused: [] }
      if (o.would.length) today.would++
      if (o.did.length) today.did++
      // The time the model judged it (a verdict taken from the cache keeps its own), not the moment this window showed
      // it: a start that takes 90 cached verdicts would otherwise log them all at one time.
      pendingLog.push({ at: typeof v.at === 'number' && v.at > 0 ? v.at : clock.now(), source: it.source, id: it.id, rev: it.rev, basis: v.basis.slice(0, 8), title: String(it.item.title || '').slice(0, 120), group: v.group, keep: v.keep, why: v.why, would: o.would, did: o.did, refused: o.refused, by: v.by })
      scheduleLog()
    }
  }

  function scheduleLog() {
    if (logTimer !== null) return
    logTimer = clock.setTimeout(() => {
      logTimer = null
      const batch = pendingLog.splice(0)
      deps.store.appendLog(batch).catch((e) => log.warn(`log: ${why(e)}`))
    }, LOG_FLUSH_MS)
  }

  function retry(q, kind) {
    const key = keyOf(q.source, q.id)
    q.attempts++
    q.back = true
    if (q.attempts <= RETRY_MS.length) {
      q.notBefore = clock.now() + RETRY_MS[q.attempts - 1]
      return
    }
    // Spent: marked failed for this rev and basis, so no window asks again until something changes.
    drop(q)
    counters.failed++
    const basis = basisOf(q.kind || 'preview')
    failed.set(key, { rev: q.rev, basis })
    show(key, 'failed', null)
    deps.store.markFailed(q.source, q.id, q.rev, basis).catch((e) => log.warn(`store: failed mark: ${why(e)}`))
    log.info(`judge: an item gave no usable answer after ${RETRY_MS.length + 1} tries (${kind})`)
  }

  async function safeHistory(it, rec) {
    try {
      return await deps.history(it, rec || null)
    } catch {
      return []
    }
  }

  async function fetchContent(q) {
    const handle = sources() ? sources().handle(q.source) : null
    const st = sourceState.get(q.source) || { nulls: 0, notBefore: 0, nextContentAt: 0 }
    sourceState.set(q.source, st)
    st.nextContentAt = clock.now() + CONTENT_GAP_MS
    let answer = null
    if (handle && typeof handle.content === 'function') {
      try {
        answer = await withTimeout(handle.content(q.id), CONTENT_MS, `${q.source} content`, clock)
      } catch (e) {
        answer = undefined
        noteError(e && e.timeout ? 'contentTimeout' : 'content')
      }
    }
    const c = contentOf(answer, q.rev)
    if (c.ok) {
      st.nulls = 0
      return c
    }
    counters.contentNulls++
    if (++st.nulls >= SOURCE_NULLS) {
      st.nulls = 0
      st.notBefore = clock.now() + SOURCE_BACKOFF_MS
    }
    return null
  }

  /** One model call and its check; null when it failed (the queue entry is already rescheduled). */
  async function ask(q, userText, sent) {
    counters.requests++
    if (deps.store.countRequest) deps.store.countRequest().catch(() => {})
    const res = await deps.model.judge({ system: systemOf(eff.text), user: userText, schema: schemaOf(sent) })
    if (!res.ok) {
      if (res.kind === 'timeout') {
        counters.timeouts++
        noteError('timeout')
        holdUntil = clock.now() + HOLD_MS[Math.min(holdStreak, HOLD_MS.length - 1)]
        holdStreak++
        q.timeouts++
        if (q.timeouts >= 2 && live(q)) {
          q.timeouts = 0
          retry(q, 'timeout')
        } else q.notBefore = clock.now() + RETRY_MS[0]
        return null
      }
      // A refused key, a payment wall or a wrong path is the setup's fault, not the item's: every item stays
      // pending (checked again in a minute) instead of being marked failed, which no key fix would undo.
      if (res.kind === 'down' || res.kind === 'refused' || (res.kind === 'http' && SETUP_CODES.has(res.code))) {
        noteError(res.kind, res.code)
        modelFailed(res.kind, res.code)
        return null
      }
      noteError(res.kind, res.code)
      counters.invalid++
      if (live(q)) retry(q, res.kind)
      return null
    }
    holdStreak = 0
    const checked = checkAnswer(res.json, sent)
    if (!checked.ok) {
      counters.invalid++
      noteError(`answer:${checked.why}`)
      if (live(q)) retry(q, checked.why)
      return null
    }
    return { answer: checked.answer, ms: res.ms }
  }

  async function work(q) {
    const key = keyOf(q.source, q.id)
    if (!live(q)) return void drop(q)
    if (!basisCore || !eff || !eff.ok) {
      // Unreadable instructions: nothing is asked (it would go with no groups and end failed). The entry waits; the
      // Save that makes them readable changes the basis, and rebasis re-arms it.
      // `looked` so pick() takes it as a parked entry (one not looked at is picked first, whatever its notBefore).
      q.notBefore = Number.POSITIVE_INFINITY
      q.looked = true
      return
    }
    if (!q.looked) {
      if (await fromCache(q)) return
      return // looked now: picked again once the model may be asked
    }
    const rjc = rejudges.get(key)
    // Whether this job is a re-judge is decided here, before any await: the item going and coming back at the same rev
    // meanwhile clears the map, and the job's verdict must still never count as news.
    const again = rjc && rjc.rev === q.rev ? rjc : null
    const claimBasis = again ? `${basisCore}#${again.tag}` : basisCore
    if (!(await deps.store.claim(q.source, q.id, q.rev, claimBasis))) {
      counters.claimsLost++
      q.looked = false
      q.notBefore = clock.now() + LOSER_WAIT_MS
      // Behind the others: a cache look is due again only after the other window had time to answer.
      q.front = false
      return
    }
    working.add(key)
    try {
      q.looked = false
      if (await fromCache(q)) return
      q.looked = true
      const it = items.get(key)
      let parts = null
      let pictures = 0
      let dropped = 0
      let kind = 'preview'
      if (it.hasContent && !q.fallback) {
        const c = await fetchContent(q)
        if (!live(q)) return
        if (!c) {
          // Content kept failing: after the retries the item is judged from its title and preview.
          q.contentFails = (q.contentFails || 0) + 1
          if (q.contentFails > RETRY_MS.length) {
            q.fallback = true
            q.notBefore = 0
          } else q.notBefore = clock.now() + RETRY_MS[q.contentFails - 1]
          return
        }
        kind = 'content'
        parts = c.parts.length ? c.parts : null
        pictures = c.pictures
        dropped = c.dropped
        if (!parts && !pictures) kind = 'preview'
      }
      q.kind = kind
      const basis = basisOf(kind)
      const offer = offerOf(it.item, eff)
      const groups = eff.groups.map((g) => g.id)
      const tags = freshTags(deps.rand)
      // A re-judge's verdict must be newer than the one it replaces, even within one clock tick.
      const judgedAt = Math.max(clock.now(), again ? again.newerThan + 1 : 0)
      const history = deps.history ? await safeHistory(it, q.rec) : []
      if (!live(q)) return
      // Lookups: the keys the item names, pre-fetched (a first-run item gets the structured fields only); the rest
      // are offered to the model for one extra round.
      const lk = deps.lookups || null
      const plan = lk ? lk.plan(it, parts) : null
      const backlog = baselines.has(it.source) && typeof baselines.get(it.source) === 'number' && it.time <= baselines.get(it.source)
      let lookups = plan ? await lk.prefetch(it, plan, { structuredOnly: backlog }) : []
      if (!live(q)) return
      const render = (lks) =>
        userOf({
          now: judgedAt,
          tz: zone(),
          tags,
          source: { label: it.label, kind: it.kind },
          item: it.item,
          parts,
          pictures,
          dropped,
          offer,
          history,
          lookups: lks,
          budgetChars: (deps.model.budgetTokens ? deps.model.budgetTokens() : 32000) * CHARS_PER_TOKEN,
        })
      let user = render(lookups)
      const offered = plan ? lk.offerIds(plan, { text: [it.item.preview || '', ...(parts || []).map((p) => p.text)].join('\n'), now: judgedAt, cutMiddle: user.cut.middle }) : []
      const sent = { groups, special: eff.special, keys: offered, actions: offer.map((a) => a.id), round: 1 }
      let checked = await ask(q, user.text, sent)
      if (!checked) return
      let ms = checked.ms
      if (checked.answer.lookup.length && lk) {
        // At most one extra round; its answer stands (round 2 has no lookup field).
        const more = await lk.asked(checked.answer.lookup, offered, it, { earlier: parts ? parts.slice(1, 1 + user.cut.middle) : [] })
        if (!live(q)) return
        lookups = [...lookups, ...more]
        user = render(lookups)
        const sent2 = { ...sent, keys: [], round: 2 }
        checked = await ask(q, user.text, sent2)
        if (!checked) return
        ms += checked.ms
      }
      if (!live(q)) {
        // The rev moved on while the model answered: the answer is for an item that is no longer there.
        counters.dropped++
        return
      }
      if (basisOf(kind) !== basis) {
        // A Save or a model change while the model answered: the answer is under instructions no longer in force.
        // The entry stays (rebasis re-armed it) and is judged again under the new basis; applying this one would show
        // it until the item changed, and as the rev's first verdict it could act by the replaced instructions.
        counters.dropped++
        return
      }
      // What this judge had, for a saved correction of this row (cases.js): bounded to the rows in the feeds.
      inputs.set(key, { rev: q.rev, now: judgedAt, tz: zone(), history, lookups, item: it.item })
      const a = checked.answer
      // `read`: the read state the prompt showed (a verdict made while unread is judged again once the item is read).
      // `again`: a re-judge's, stored with it, so no window that takes it from the cache acts on it either (actor.js).
      let v = { rev: q.rev, basis, at: judgedAt, group: a.group, keep: a.keep, score: a.score, summary: a.summary, why: a.why, due: a.due, actions: a.actions, by: 'model', ms, ...(typeof it.read === 'boolean' ? { read: it.read } : {}), ...(again ? { again: true } : {}), ...(kind === 'preview' && it.hasContent ? { fallback: true } : {}) }
      counters.verdicts++
      msList.push(ms)
      if (msList.length > MS_KEEP) msList.shift()
      // Still worth writing, deciding and showing: the same rev, the same basis, and no person's verdict for it meanwhile
      // (a Wrong? pressed while this answer was on its way stands; the model's answer would undo it on screen).
      const still = () => {
        const now = items.get(key)
        if (!now || now.rev !== q.rev || basisOf(kind) !== basis) return false
        // Read meanwhile (or the switch turned on), and this verdict does not file it: the rule places it. The entry
        // was set back to a cache look (enqueue, rebasis); the answer is neither stored nor shown.
        if (ruled(now) && !exempt(v, now)) return false
        const r = results.get(key)
        return !(r && r.by === 'person' && r.rev === q.rev)
      }
      let put = null
      try {
        if (still()) put = await deps.store.putVerdict(q.source, q.id, v, still, { read: it.read === true, project: projectTag, groups: eff.groups.map((g) => g.id) })
      } catch (e) {
        noteError('cache')
        log.warn(`store: put: ${why(e)}`)
      }
      if (!still() || (put && put.person)) {
        counters.dropped++
        // Behind the person's verdict held here (its save may have failed: then no cache look would ever end the entry).
        const r = results.get(key)
        if (r && r.by === 'person' && r.rev === q.rev) drop(q)
        return
      }
      // The person said, in another project, what must not be done to this rev: not here either (shown and acted).
      if (put && Array.isArray(put.not)) v = withoutNot(v, put.not)
      // Acting is decided only on a verdict this window wrote (a failed write is no news: no action).
      let outcome = null
      if (deps.decide) {
        try {
          outcome = await deps.decide({ key, it, verdict: v, first: !again && !!(put && put.first) && unsighted.get(key) !== q.rev, firstAt: put ? put.firstAt : undefined, offer, ourBasis: basis })
        } catch (e) {
          log.warn(`act: ${why(e)}`)
        }
        if (!still()) return
      }
      apply(key, v, outcome)
      if (it.item.from && it.item.from.address) void deps.store.noteSender(it.item.from.address, a.group)
      for (const k of jiraKeysOf(it.item).slice(0, 3)) void deps.store.noteJira(k, q.source, q.id)
    } finally {
      working.delete(key)
      // The basis the claim was taken under (a re-judge's carries its tag, and a Save may have moved basisCore since).
      await deps.store.release(q.source, q.id, q.rev, claimBasis).catch(() => {})
    }
  }

  return {
    reconcile,
    /** The (source, id, rev) of every item in this window's feeds (prune keeps their records); null before the first collect. */
    liveItems() {
      return collected ? [...items.values()].map((it) => [it.source, it.id, it.rev]) : null
    },
    /** The item, what its row shows and the verdict held, or null: for the placement. */
    entry(source, id) {
      const key = keyOf(source, id)
      const it = items.get(key)
      if (!it) return null
      const s = shown.get(key)
      return { key, it, state: s && s.rev === it.rev ? s.state : null, verdict: s && s.rev === it.rev ? s.verdict : null }
    },
    /** What the last judge of this window had for the item's current rev, or null (judged elsewhere or before). */
    inputsOf(source, id) {
      const key = keyOf(source, id)
      const it = items.get(key)
      const i = inputs.get(key)
      return it && i && i.rev === it.rev ? i : null
    },
    rejudge,
    /** Every item with a row (shown). */
    keys: () => [...shown.keys()].filter((k) => items.has(k)),
    effective: () => eff,
    basis: () => basisCore,
    /** The read rule's switch as the engine last read it (plugin.js re-places when the setting differs). */
    ruleOn: () => ruleOn,
    /** When the source's first snapshot reached this project's Secretary (`b:`), or null before it is known. */
    baselineOf: (pluginId) => (baselines.has(pluginId) ? baselines.get(pluginId) : null),
    /** Show a person's verdict now (Wrong?, the Undo of a filing): written by the caller, shown at once. */
    showPerson(source, id, v) {
      const key = keyOf(source, id)
      const it = items.get(key)
      if (!it || it.rev !== v.rev) return false
      results.set(key, v)
      const q = queue.get(key)
      if (q && q.rev === v.rev) queue.delete(key)
      const rj = rejudges.get(key)
      if (rj && rj.rev === v.rev) rejudges.delete(key)
      show(key, 'judged', v)
      return true
    },
    /** Every source again (First run reads changed: which items are judged is decided in reconcile). */
    async reconcileAll() {
      const s = sources()
      if (!s) return
      for (const v of s.list()) await reconcile(v.pluginId)
    },
    wake,
    /** Read the instructions and model again (a save, a provider change): a new basis re-judges, rows stay meanwhile. */
    async rebasis() {
      const before = basisCore
      const ruleBefore = `${ruleOn}:${rest}`
      await refreshBasis()
      modelState = { state: 'unknown', reason: '', checkedAt: 0, nextAt: 0 }
      const moved = before !== basisCore
      if (!moved && ruleBefore === `${ruleOn}:${rest}`) return wake()
      if (moved) failed.clear()
      // A new basis re-judges everything; a flip of the read rule (or a new Rest group) only re-places: read items go to
      // Rest by a cache look, and items the rule placed get their model verdict back (from the cache, else the model).
      for (const key of items.keys()) reshow(key)
      for (const [key, it] of items) {
        if (needsWork(key, it)) {
          const q = queue.get(key)
          if (q && q.rev === it.rev) {
            if (moved) Object.assign(q, { looked: false, attempts: 0, notBefore: 0, fallback: false, contentFails: 0 })
            else if (ruled(it)) q.looked = false
          } else enqueue(it)
        }
      }
      wake()
    },
    /** The annotate `snapshot()`: the first call starts the work. */
    snapshot() {
      if (!collected && !disposed) {
        collected = true
        wake()
      }
      return { annotations: current() }
    },
    /** Start without a `snapshot()` call (an earlier life of this plugin in this project was collected). */
    arm() {
      if (disposed || collected) return
      collected = true
      wake()
    },
    async start() {
      await refreshBasis()
      try {
        for (const e of await deps.store.readLog()) if (e.source && e.id && e.rev && e.basis) logged.add(`${keyOf(e.source, e.id)}\u0000${e.rev}\u0000${e.basis}`)
      } catch {}
    },
    /** A verdict this window shows for (source, id), with the item's facts: for `ccc secretary why`. */
    explain(source, id) {
      const key = keyOf(source, id)
      const it = items.get(key)
      if (!it) return null
      const s = shown.get(key)
      return { item: it.item, rev: it.rev, eligible: it.eligible, state: s ? s.state : 'not judged (first run)', verdict: display(it, results.get(key) || null), offer: offerOf(it.item, eff), basis: basisCore, queued: queue.has(key), failed: failed.has(key), special: eff ? eff.special : null }
    },
    status() {
      const sorted = [...msList].sort((a, b) => a - b)
      const d = dayOf(clock.now())
      return {
        collected,
        model: { state: modelState.state, reason: modelState.reason },
        instructions: eff ? { ok: eff.ok, groups: eff.groups.map((g) => g.id), special: eff.special } : null,
        // The read rule: `rest` null while it is on means no group is named Rest, and it does nothing.
        readRest: { on: ruleOn, rest, name: rest && eff ? (eff.groups.find((g) => g.id === rest) || {}).name || rest : null },
        queue: queue.size,
        // The entries that may ask the model now (or are asking): one waiting out a 1/5/30-minute retry is not due,
        // and work waiting only for "due" (a Re-check, the replay after a Save) must not wait for it.
        due: [...queue.values()].filter((q) => !(q.notBefore > clock.now())).length + working.size,
        items: items.size,
        judged: [...shown.values()].filter((s) => s.state === 'judged').length,
        pending: [...shown.values()].filter((s) => s.state === 'pending' || s.state === 'stale').length,
        failed: [...shown.values()].filter((s) => s.state === 'failed').length,
        heldMs: Math.max(0, holdUntil - clock.now()),
        medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
        today: d === today.day ? { placed: today.placed, would: today.would, did: today.did } : { placed: 0, would: 0, did: 0 },
        counters: { ...counters },
        lastError,
      }
    },
    dispose() {
      disposed = true
      if (wakeTimer !== null) clock.clearTimeout(wakeTimer)
      if (logTimer !== null) {
        clock.clearTimeout(logTimer)
        logTimer = null
        const batch = pendingLog.splice(0)
        if (batch.length) deps.store.appendLog(batch).catch(() => {})
      }
      for (const t of staleTimers.values()) clock.clearTimeout(t)
      staleTimers.clear()
    },
  }
}

/** Jira-style keys the item names in its labels (`jira:CP-1`) or title, upper case, at most 3. */
function jiraKeysOf(item) {
  const out = []
  const add = (k) => {
    const u = k.toUpperCase()
    if (!out.includes(u) && out.length < 3) out.push(u)
  }
  for (const l of item.labels || []) {
    const m = /^jira:([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})$/.exec(l)
    if (m) add(m[1])
  }
  for (const m of String(item.title || '').matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/g)) add(m[1])
  return out
}

module.exports = { createEngine, jiraKeysOf, RETRY_MS, CONTENT_MS, CONTENT_GAP_MS, HOLD_MS, STALE_MS, LOSER_WAIT_MS, UNREAD_WINDOW_MS }
