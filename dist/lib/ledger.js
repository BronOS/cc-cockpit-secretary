'use strict'
// The action ledger, app-wide (every window and project reads the same):
// - `ax:<h(source,id,rev,action)>`: `increment` answering 1 makes the action this window's to run, once for that rev,
//   across every window. Fails closed: a store error is no action.
// - `d:<yyyymmdd>:act`: items acted on today, counted once per item (filing and a mark read of one item are one).
//   The fixed daily limit is 100; the increment that answers 101 is the one that tells the person, so the notice
//   comes once across windows with no extra key.
// - `u:<yyyymmdd>:<h(source,id,rev,action)>`: the undo record `{ source, id, rev, action, group, why, title, at,
//   basis, undone? }`, 14 days (`basis`: the first 8 of the deciding basis, so another project's row can say who
//   marked it read). A row is in the special group iff a record for (item, rev, 'file') exists and is not undone,
//   in every window and after a restart, so records are found by their hash across days: an index of the `u:` keys
//   read at start and again on `refresh()` (the plugin's minute tick), values read once and re-read for live records.
// Records carry a title (the Recent decisions list) and `why`: the owner's own data, never logged.

const { dayOf, h, isObj, own, realClock, why } = require('./util')

const DAILY_ITEMS = 100
const UNDO_DAYS = 14

const actionHash = (source, id, rev, action) => h(source, id, rev, action)

function createLedger(app, opts = {}) {
  const clock = opts.clock || realClock
  const log = opts.log || { warn() {} }
  /** hash -> { key, value } for every `u:` record seen */
  const index = new Map()

  /** Gate 6: the action is this window's to run for this rev. Throws when the store fails (the gate refuses). */
  async function take(source, id, rev, action) {
    return (await app.increment(`ax:${actionHash(source, id, rev, action)}`)) === 1
  }

  /** Whether any window took the action for this rev (read only). */
  async function taken(source, id, rev, action) {
    const v = await app.get(`ax:${actionHash(source, id, rev, action)}`)
    return typeof v === 'number' && v >= 1
  }

  /** Gate 7: count one item for today. `{ ok, n, first }`: `first` is true only for the increment that passed the limit. */
  async function countItem() {
    const n = await app.increment(`d:${dayOf(clock.now())}:act`)
    return { ok: n <= DAILY_ITEMS, n, first: n === DAILY_ITEMS + 1 }
  }

  /** Whether today's limit is reached (read only; a store failure counts as reached). */
  async function capReached() {
    try {
      const n = await app.get(`d:${dayOf(clock.now())}:act`)
      return typeof n === 'number' && n >= DAILY_ITEMS
    } catch {
      return true
    }
  }

  function valueOf(raw) {
    if (!isObj(raw)) return null
    const s = (k, max) => (typeof own(raw, k) === 'string' ? own(raw, k).slice(0, max) : '')
    if (!s('source', 100) || !s('id', 500) || !s('rev', 100) || !s('action', 60)) return null
    return {
      source: s('source', 100),
      id: s('id', 500),
      rev: s('rev', 100),
      action: s('action', 60),
      group: s('group', 32),
      why: s('why', 160),
      title: s('title', 120),
      at: typeof own(raw, 'at') === 'number' ? own(raw, 'at') : 0,
      basis: s('basis', 8),
      project: s('project', 8),
      ...(typeof own(raw, 'undone') === 'number' ? { undone: own(raw, 'undone') } : {}),
    }
  }

  /** Write the undo record for an action just run. */
  async function record(r) {
    const hash = actionHash(r.source, r.id, r.rev, r.action)
    const key = `u:${dayOf(clock.now())}:${hash}`
    const value = { source: r.source, id: r.id, rev: r.rev, action: r.action, group: r.group || '', why: String(r.why || '').slice(0, 160), title: String(r.title || '').slice(0, 120), at: clock.now(), basis: String(r.basis || '').slice(0, 8), ...(typeof r.project === 'string' && r.project ? { project: r.project.slice(0, 8) } : {}) }
    await app.set(key, value)
    index.set(hash, { key, value })
    return { key, hash }
  }

  /** The live (not undone) record of (item, rev, action), or null. */
  function live(source, id, rev, action) {
    const e = index.get(actionHash(source, id, rev, action))
    return e && e.value && e.value.undone === undefined ? { key: e.key, ...e.value } : null
  }

  /** Every live record of (item, rev). */
  function liveFor(source, id, rev) {
    const out = []
    for (const e of index.values()) if (e.value && e.value.source === source && e.value.id === id && e.value.rev === rev && e.value.undone === undefined) out.push({ key: e.key, ...e.value })
    return out
  }

  /** Mark a record undone (Undo). Re-reads it first: another window may have undone it already. */
  async function undo(key) {
    const raw = await app.get(key)
    const v = valueOf(raw)
    if (!v) return false
    if (v.undone !== undefined) return false
    const next = { ...v, undone: clock.now() }
    await app.set(key, next)
    index.set(key.slice(key.lastIndexOf(':') + 1), { key, value: next })
    return true
  }

  /** Today's live records of one action (`Group.today` for 'file'). */
  function todayCount(action) {
    const d = dayOf(clock.now())
    let n = 0
    for (const e of index.values()) if (e.key.startsWith(`u:${d}:`) && e.value && e.value.action === action && e.value.undone === undefined) n++
    return n
  }

  /**
   * Read the `u:` keys again: new keys are read, and live records whose item `watch(source, id)` names are read
   * again (another window's Undo). Returns the (source, id) pairs whose record changed.
   */
  async function refresh(watch = () => false) {
    const changed = []
    let keys
    try {
      keys = (await app.keys()).filter((k) => k.startsWith('u:'))
    } catch (e) {
      log.warn(`ledger: keys: ${why(e)}`)
      return changed
    }
    const seen = new Set()
    for (const key of keys) {
      const hash = key.slice(key.lastIndexOf(':') + 1)
      seen.add(hash)
      const had = index.get(hash)
      if (had && had.key === key && !(had.value && had.value.undone === undefined && watch(had.value.source, had.value.id))) continue
      let v = null
      try {
        v = valueOf(await app.get(key))
      } catch {}
      if (!v) continue
      if (!had || JSON.stringify(had.value) !== JSON.stringify(v)) changed.push({ source: v.source, id: v.id })
      index.set(hash, { key, value: v })
    }
    for (const [hash, e] of index) {
      if (seen.has(hash)) continue
      index.delete(hash)
      if (e.value) changed.push({ source: e.value.source, id: e.value.id })
    }
    return changed
  }

  /** The newest records first, for the page's Recent decisions and `ccc secretary why`. */
  const recent = (n = 50) => [...index.values()].map((e) => ({ key: e.key, ...e.value })).sort((a, b) => b.at - a.at).slice(0, n)

  return { take, taken, countItem, capReached, record, live, liveFor, undo, todayCount, refresh, recent }
}

module.exports = { createLedger, actionHash, DAILY_ITEMS, UNDO_DAYS }
