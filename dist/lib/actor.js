'use strict'
// Runs what a fresh verdict asks for, through the gates (gates.js), and keeps each row's notes.
//
// - `decide` is called once per verdict this window wrote from a model answer; a verdict from the cache only
//   places (`preview`). Filing is no call to the source: the undo record (`u:` 'file') is what puts the row in the
//   special group, in every window. A source action is the source's own `act(id, action)`, under a time limit; its
//   result comes back as the source's `item` event.
// - The daily limit is checked once per item, after the per-action gates, before any effect. Past it every automatic
//   action pauses for the day; the one window whose count passed the limit tells the person once.
// - Notes per row, at most 3 of 40 characters: "would mark read", "would file", "not allowed: mark read",
//   "cap reached", "not run", "marked read by another project". Nothing here logs an item's text.
// - A playbook pick that passes gates 1-6 goes to the sessions part (`deps.sessions.start`), which has its own gates
//   and its own daily limit; it is not counted against the 100 items and leaves no undo record (a session is not
//   undone). Started, it is in `did`; refused, its few words are the row's note.
// - Undo: marks unread when the item offers it (else says it cannot), takes a filing back to `keep` and records the
//   person's verdict, and marks the undo records undone.

const { check, capGate, staticGates, notesOf, readHeld } = require('./gates')
const { sourceRule } = require('./policy')
const { isPlaybookAction, AUTOPILOT, offerOf } = require('./offer')
const { actionHash } = require('./ledger')
const { realClock, why, withTimeout, keyOf } = require('./util')
const { groupNames } = require('./names')

const ACT_MS = 20000
const PAUSED_TEXT = 'Secretary paused automatic actions for today: the daily limit of 100 items is reached. Sorting and summaries go on.'

/**
 * `deps`: `store`, `ledger`, `sources()` (the feed store), `effective()` (the instructions in force), `baselineOf(pluginId)`,
 * `readPolicy()` (never throws: an unreadable policy is the locked one), `readRule()` (the read rule's Rest group, or null
 * while it is off), `notify(text)`, `clock`, `log`, and
 * `sessions` (sessions.js: `available`, `start({ source, item, name })` → `{ ok, note }`), absent in a window without one.
 */
function createActor(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  let policy = null
  /** key -> { rev, notes } from the last decision */
  const decided = new Map()
  /** key -> the rev a cached verdict's playbook pick was tried at (once per rev in this window). */
  const triedCached = new Map()
  let pausedDay = null

  const sessionsOn = () => !!(deps.sessions && deps.sessions.available)
  const readRuleOn = () => !!(deps.readRule && deps.readRule())

  const setPolicy = (p) => {
    policy = p
  }

  function current(source, id) {
    const s = deps.sources()
    const view = s ? s.get(source) : null
    return view ? view.items.find((x) => x.id === id) || null : null
  }

  function picksOf(verdict, offer, special) {
    const labelOf = (id) => ((offer || []).find((a) => a.id === id) || {}).label || id
    // The filing names the special group as the instructions write it: the row shows in its keep group until filed.
    const e = deps.effective()
    const g = e && special ? (e.groups || []).find((x) => x.id === special) : null
    const to = g ? g.name || g.id : special
    return [...(special && verdict.group === special ? [{ id: 'file', label: 'File', to }] : []), ...verdict.actions.map((id) => ({ id, label: labelOf(id) }))]
  }

  const placedOf = (verdict, special) => (special && verdict.group === special ? verdict.keep || verdict.group : verdict.group)

  async function runOne(it, a, verdict, ourBasis) {
    const e = deps.effective()
    // Re-read just before the effect: since gate 5, playbook starts, the cap's count and earlier acts each took up to
    // their timeout, and a source's act takes no rev. A reply that arrived meanwhile must not be marked read by the old
    // verdict, and Trial (or Act off) set in another window must stop it.
    // The policy first (it awaits the store), then the item (read in the same step as the act's start).
    let p
    try {
      p = await deps.readPolicy()
    } catch {
      return false
    }
    if (!p || !p.ok || p.trial || !sourceRule(p, it.source).act) return false
    const now = current(it.source, it.id)
    if (!now || now.rev !== it.rev) return false
    if (a.id !== 'file') {
      if (!(now.actions || []).some((x) => x.id === a.id)) return false
      if (a.id === 'markRead' && now.read === true) return false
    }
    if (a.id !== 'file') {
      const handle = deps.sources() ? deps.sources().handle(it.source) : null
      if (!handle || typeof handle.act !== 'function') return false
      let res
      try {
        res = await withTimeout(handle.act(it.id, a.id), ACT_MS, `${it.source} act`, clock)
      } catch (err) {
        log.warn(`act: ${err && err.timeout ? 'timeout' : 'failed'}`)
        return false
      }
      if (!res || res.ok !== true) return false
    }
    try {
      await deps.ledger.record({ source: it.source, id: it.id, rev: it.rev, action: a.id, group: a.id === 'file' ? e.special : placedOf(verdict, e.special), why: verdict.why, title: it.item.title, basis: String(ourBasis).slice(0, 8), project: deps.projectTag })
    } catch (err) {
      // It ran: say so. Only its Undo is lost (and a filing with no record is not shown filed).
      log.warn(`ledger: record: ${why(err)}`)
      return a.id !== 'file'
    }
    return true
  }

  /**
   * Gate 6's claim of an action, listed on the item's record at once: a claim the cap then refuses, or an act that
   * fails, still has its `ax:` key deleted with the record (listed only after a success, those keys leaked).
   */
  async function takeListed(it, aid, ourBasis) {
    const ok = await deps.ledger.take(it.source, it.id, it.rev, aid)
    if (ok) await deps.store.addAx(it.source, it.id, `${actionHash(it.source, it.id, it.rev, aid)}:${String(ourBasis).slice(0, 8)}`).catch(() => {})
    return ok
  }

  /** A fresh verdict's actions, through every gate. Returns `{ did, would, refused }` for the log. */
  async function decide({ key, it, verdict, first, firstAt, offer, ourBasis }) {
    const e = deps.effective()
    // Read now, never the cached copy: Trial turned on in another window must stop this one at once.
    const p = await deps.readPolicy()
    policy = p
    const offered = new Set((offer || []).map((a) => a.id))
    const special = e.special
    const firstGroup = e.groups.length ? e.groups[0].id : null
    const placed = placedOf(verdict, special)
    const notes = []
    const would = []
    const refused = []
    const passing = []
    for (const a of picksOf(verdict, offer, special)) {
      const r = await check(
        { action: a, offered, verdict, special, firstGroup, placed, source: it.source, policy: p, sessions: sessionsOn(), first: first && !verdict.again, firstAt, time: it.time, baseline: deps.baselineOf(it.source), id: it.id, rev: it.rev, ourBasis, readRule: readRuleOn() },
        { current: async () => current(it.source, it.id), take: (aid) => takeListed(it, aid, ourBasis) }
      )
      if (r.run) passing.push(a)
      else if (r.note) {
        notes.push(r.note)
        if (r.note.startsWith('would ')) would.push(a.id)
        else refused.push({ action: a.id, note: r.note })
      }
    }
    const did = []
    const actions = passing.filter((a) => !isPlaybookAction(a.id))
    for (const a of passing.filter((x) => isPlaybookAction(x.id))) {
      let r
      try {
        r = await deps.sessions.start({ source: it.source, item: it.item, name: a.id.slice(AUTOPILOT.length) })
      } catch (err) {
        log.warn(`sessions: ${why(err)}`)
        r = { ok: false, note: 'not run' }
      }
      if (r.ok) did.push(a.id)
      else if (r.note) {
        notes.push(r.note)
        if (r.note.startsWith('would ')) would.push(a.id)
        else refused.push({ action: a.id, note: r.note })
      }
    }
    if (actions.length) {
      const cap = await capGate(() => deps.ledger.countItem())
      if (cap.notify) {
        pausedDay = String(new Date(clock.now()).toDateString())
        Promise.resolve(deps.notify(PAUSED_TEXT)).catch(() => {})
      }
      if (!cap.ok) {
        pausedDay = String(new Date(clock.now()).toDateString())
        for (const a of actions) refused.push({ action: a.id, note: cap.note })
        notes.push(cap.note)
      } else {
        for (const a of actions) {
          let ok = false
          try {
            ok = await runOne(it, a, verdict, ourBasis)
          } catch (err) {
            log.warn(`act: ${why(err)}`)
          }
          if (ok) did.push(a.id)
          else {
            refused.push({ action: a.id, note: 'not run' })
            notes.push('not run')
          }
        }
      }
    }
    decided.set(key, { rev: it.rev, notes: notesOf(notes) })
    return { did, would, refused }
  }

  /** What a verdict's actions would meet under the policy now, with no effect (a cached verdict, a row's notes). */
  function preview(it, verdict, offer) {
    const e = deps.effective()
    if (!e) return { did: [], would: [], refused: [] }
    const p = policy || { ok: false }
    // The offer the verdict was judged with (the item's actions and the instructions' playbooks), as `decide` gets it
    // from the engine: the item's own actions alone never hold a playbook, so a cached row's pick failed gate 1.
    const off = offer || offerOf(it.item, e)
    const offered = new Set(off.map((a) => a.id))
    const placed = placedOf(verdict, e.special)
    const firstGroup = e.groups.length ? e.groups[0].id : null
    const would = []
    const refused = []
    const notes = []
    if (verdict.by === 'person') return { did: [], would, refused, notes }
    for (const a of picksOf(verdict, off, e.special)) {
      // Already done for this rev (a restart, or Trial turned back on since): nothing to say it would do.
      if (deps.ledger.live(it.source, it.id, it.rev, a.id)) continue
      // A playbook pick of a verdict this window did not decide (the shared cache, or a restart) is tried once per rev
      // through the session gates (startCached). Its gates read the policy fresh there: this cached copy can be a
      // minute old, and another window's save (sessions turned on, Trial turned on) must count at once. Its note is
      // the try's own, shown once it has one; none is made here from the old copy.
      if (isPlaybookAction(a.id) && sessionsOn() && typeof deps.sessions.noteOf === 'function') {
        if (!offered.has(a.id)) continue
        const n = deps.sessions.noteOf(it.source, it.id, it.rev)
        if (n) {
          notes.push(n)
          if (n.startsWith('would ')) would.push(a.id)
          else refused.push({ action: a.id, note: n })
        } else if (verdict.by === 'model') startCached(it, verdict, a, { offered, special: e.special, firstGroup, placed })
        continue
      }
      const s = staticGates({ action: a, offered, verdict, special: e.special, firstGroup, placed, source: it.source, policy: p, sessions: sessionsOn() })
      if (!s || !s.note) continue
      notes.push(s.note)
      if (s.note.startsWith('would ')) would.push(a.id)
      else refused.push({ action: a.id, note: s.note })
    }
    return { did: [], would, refused, notes }
  }

  /**
   * A playbook pick in a verdict this window got from the shared cache. The engine lets such a verdict only place
   * (the window that judged the rev first acts), but that window's project may run no sessions (`sessionsHere` off,
   * a limit), and a session must not be lost for it. So a window with sessions on tries it once per rev, with gate 4
   * read from the rev's first verdict app-wide (the record's `firstAt`, after Trial off and the source's sessions
   * switch, the item newer than this project's baseline) and only within CACHED_FRESH_MS of it (a restart hours later
   * starts nothing old), then gate 5's rev. sessions.js runs its own gates; the claim and its app-wide start mark keep
   * the rev to one session whichever window starts it. Not awaited: a row draw never waits on it.
   */
  function startCached(it, verdict, a, at) {
    // A re-judge's verdict (the person read the item, a Jira issue changed) only places, in every window: the rev's
    // first verdict's time would let it through gate 4 here.
    if (verdict.again) return
    // Read now under the read rule: not tried, so the pick is tried once it is unread or the switch is off.
    if (readHeld(readRuleOn(), a.id, current(it.source, it.id))) return
    const k = keyOf(it.source, it.id)
    if (triedCached.get(k) === it.rev) return
    if (triedCached.size > 5000) triedCached.clear()
    triedCached.set(k, it.rev)
    const name = a.id.slice(AUTOPILOT.length)
    void (async () => {
      // Gates 2 and 3 on the policy as stored now (as decide reads it), which also refreshes this window's copy.
      const p = await deps.readPolicy()
      policy = p
      const s = staticGates({ action: a, verdict, source: it.source, policy: p, sessions: sessionsOn(), ...at })
      if (s) {
        if (s.note) deps.sessions.noteRow(it.source, it.id, it.rev, s.note)
        return
      }
      const rec = await deps.store.getItem(it.source, it.id)
      const firstAt = rec && rec.firstAt ? rec.firstAt[it.rev] : undefined
      if (!p.ok || typeof firstAt !== 'number') return
      const since = Math.max(p.trialOffAt || 0, sourceRule(p, it.source).sessionsAt || 0)
      const baseline = deps.baselineOf(it.source)
      const fresh = deps.sessions.CACHED_FRESH_MS || 0
      if (!(firstAt > since) || typeof baseline !== 'number' || !(it.time > baseline) || clock.now() - firstAt > fresh) return
      const now = current(it.source, it.id)
      if (!now || now.rev !== it.rev) return
      if (readHeld(readRuleOn(), a.id, now)) {
        // Read meanwhile: left untried for this rev, as above.
        if (triedCached.get(k) === it.rev) triedCached.delete(k)
        return
      }
      await deps.sessions.start({ source: it.source, item: it.item, name, cached: true })
    })().catch((e) => log.warn(`sessions (cached): ${why(e)}`))
  }

  /** A row's notes: the decision's for this rev, else the preview's; plus another project's mark read. */
  function notesFor(entry, ourBasis) {
    const d = decided.get(entry.key)
    const base = d && d.rev === entry.it.rev ? d.notes : entry.verdict ? preview(entry.it, entry.verdict).notes : []
    const recs = deps.ledger.liveFor(entry.it.source, entry.it.id, entry.it.rev)
    // Another project's act: by the project tag it was recorded with (the basis changes with every Save of this
    // project's own text, which made its own earlier acts read as another project's); a record from before tags, by
    // its basis.
    const isOther = (r) => (r.project && deps.projectTag ? r.project !== deps.projectTag : !!(r.basis && ourBasis && r.basis !== String(ourBasis).slice(0, 8)))
    const other = recs.some((r) => r.action === 'markRead' && isOther(r))
    // What Secretary did to this rev, said on the row beside its Undo (an acted row showed Undo with nothing saying
    // what it would undo). The person's own filing from Wrong? is not Secretary's (basis "person").
    const e = deps.effective ? deps.effective() : null
    const name = groupNames(e)
    const done = []
    for (const r of recs) {
      if (isOther(r) || r.basis === 'person') continue
      if (r.action === 'markRead') done.push('marked read')
      else if (r.action === 'file' && e && e.special) done.push(`filed to ${name(e.special)}`)
    }
    return notesOf([...(other ? ['marked read by another project'] : []), ...done, ...base])
  }

  /**
   * Undo a row's actions for its rev (`only`: just these action ids, for Wrong?). `toKeep(entry)` records the
   * person's verdict back in `keep` when a filing was undone.
   */
  async function undo(entry, toKeep, only = null) {
    const { it } = entry
    const recs = deps.ledger.liveFor(it.source, it.id, it.rev).filter((r) => !only || only.includes(r.action))
    if (!recs.length) return { ok: false, message: 'Nothing to undo for this version of the item.' }
    const problems = []
    let unfiled = false
    for (const r of recs) {
      if (r.action === 'file') {
        if (await deps.ledger.undo(r.key)) unfiled = true
        continue
      }
      if (r.action === 'markRead') {
        const now = current(it.source, it.id)
        if (now && now.read === false) {
          await deps.ledger.undo(r.key)
          continue
        }
        const offers = now && (now.actions || []).some((x) => x.id === 'markUnread')
        const handle = deps.sources() ? deps.sources().handle(it.source) : null
        if (!offers || !handle) {
          problems.push('this source cannot mark it unread')
          continue
        }
        let res = null
        try {
          res = await withTimeout(handle.act(it.id, 'markUnread'), ACT_MS, `${it.source} act`, clock)
        } catch {}
        if (res && res.ok === true) await deps.ledger.undo(r.key)
        else problems.push('marking it unread failed')
        continue
      }
      problems.push(`cannot undo ${r.action}`)
    }
    if (unfiled) await toKeep(entry)
    decided.delete(keyOf(it.source, it.id))
    return problems.length ? { ok: false, message: `Undo: ${problems.join('; ')}.`.slice(0, 300) } : { ok: true }
  }

  return { setPolicy, policy: () => policy, decide, preview, notesFor, undo, paused: () => pausedDay === String(new Date(clock.now()).toDateString()) }
}

module.exports = { createActor, PAUSED_TEXT, ACT_MS }
