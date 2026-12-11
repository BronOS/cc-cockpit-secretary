'use strict'
// `inbox-placement` 1: Inbox draws the instructions' groups and places each row where Secretary's verdict says.
// Inbox uses the project's picked provider (`use`, not `collects`), so only one placement provider counts.
//
// - `sync` (once right after the start, and whenever the groups change: the instructions, a filing's "· N today"),
//   `placement` per row (whole, only when it changed), `cleared`, `status` (the header chip).
// - A row's group: the verdict's; for the special group only while a live undo record of the filing exists for
//   that rev (else `keep`, with "would file" in Trial), in every window and after a restart; a stale row is never
//   in the special group. Pending and failed rows carry no group: Inbox shows them as not judged yet.
// - The read rule ("Already read items always go to Rest", `deps.readRule()` → the Rest group or null): a row whose
//   item is read now (the feed's state) and whose verdict is not the person's is shown in Rest, its summary kept, its
//   why led by "Read:", with no would-do or refusal note but a filing's and no "Should not …" choice but the filing's
//   (gates.js runs nothing else for it). A filed row stays in Filed; one waiting to be filed waits in Rest. Only the
//   row: the verdict, the cache and the annotation are the model's. Told by the read state and the switch, so every
//   window places it alike, and a flip places every row again with no model request.
// - `memory`: Inbox's Done and snooze, kept in this window for the history lines.
// - `rowAction`: every argument is untrusted: the ref must be a row's current rev, the action one the row offers,
//   Wrong?'s group a group of the instructions and its choices among the row's own.
// No item text in a log line.

const { groupName } = require('./instructions')
const { wouldNote, notAllowed } = require('./gates')
const { isObj, keyOf, oneLine, own, why } = require('./util')

const OTHER_PROJECT_NOTE = 'marked read by another project'

const SERVICE = 'inbox-placement'
const MAX_PLACEMENTS = 5000
const MAX_MEMORY = 1000
const CHOICE_ID = /^[a-z][A-Za-z0-9:-]{0,39}$/
const KINDS = new Set(['done', 'snooze', 'none'])
const KNOWN_LABELS = { markRead: 'Mark read', markUnread: 'Mark unread', archive: 'Archive' }
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max

const READ_WHY = 'Read: in Rest by your setting.'
/** An action's would-do or refusal note (the facts, "marked read", "filed to …", are not). */
const ACT_NOTE = /^(would |not allowed: )/

/**
 * `deps`: `engine`, `ledger`, `actor`, `corrections`, `emit(event, data)`, `status()` → `{ text }`, `log`, and
 * `readRule()` (optional) → the read rule's Rest group id, or null while it is off.
 */
function createProvider(deps) {
  const log = deps.log || { warn() {} }
  const last = new Map() // key -> JSON of the placement sent
  let lastGroups = null
  let lastStatus = null
  const memory = new Map() // key -> { rev, kind, at }

  function emit(event, data) {
    try {
      deps.emit(event, data)
    } catch (e) {
      log.warn(`${SERVICE} ${event}: ${why(e)}`)
    }
  }

  function groups() {
    const e = deps.engine.effective()
    if (!e || !e.ok) return []
    return e.groups.map((g, i) => ({
      id: g.id,
      name: (g.name || groupName(g.id)).slice(0, 40),
      ...(g.special ? { special: true, today: deps.ledger.todayCount('file') } : {}),
      ...(i === 0 ? { badge: true } : {}),
    }))
  }

  function wrongChoices(v, offer, special) {
    const out = []
    // After a mark read the item offers Mark unread instead, so the label may no longer be in the offer.
    const labelOf = (id) => ((offer || []).find((a) => a.id === id) || {}).label || KNOWN_LABELS[id] || id
    if (special) out.push(v.group === special ? { id: 'not:file', label: 'Should not be filed' } : { id: 'file', label: 'Should be filed' })
    for (const a of v.actions) {
      const id = `not:${a}`
      // A playbook pick reads as the row's own "would start <name>" does, never its raw id.
      const words = a.startsWith('autopilot:') ? `start ${a.slice(10)}` : String(labelOf(a)).toLowerCase()
      if (CHOICE_ID.test(id)) out.push({ id, label: oneLine(`Should not ${words}`, 60) })
    }
    return out.slice(0, 6)
  }

  /**
   * The read rule's Rest group when it places this entry's row (else null): the switch is on with a Rest group, the
   * item is read now, a verdict (not the person's) is shown, and the row is not filed.
   */
  function ruleOf(entry) {
    const rest = deps.readRule ? deps.readRule() : null
    if (!rest || !entry || !entry.verdict || entry.it.read !== true || entry.verdict.by === 'person') return null
    if (entry.state !== 'judged' && entry.state !== 'stale') return null
    const e = deps.engine.effective()
    const special = e ? e.special : null
    const filed = !!special && entry.verdict.group === special && entry.state === 'judged' && !!deps.ledger.live(entry.it.source, entry.it.id, entry.it.rev, 'file')
    return filed ? null : rest
  }

  /** The placement for one row now, or null when the row has none. */
  function placementOf(key) {
    const [source, id] = key.split('\u0000')
    const entry = deps.engine.entry(source, id)
    if (!entry || !entry.state) return null
    const { it, state, verdict: v } = entry
    const base = { source: it.source, id: it.id, rev: it.rev }
    if (state === 'pending') return { ...base, state: 'pending' }
    if (state === 'failed') return { ...base, state: 'pending', notes: ['model answer unusable'] }
    if (!v) return { ...base, state: 'pending' }
    const e = deps.engine.effective()
    const special = e ? e.special : null
    const filed = !!special && v.group === special && state === 'judged' && !!deps.ledger.live(it.source, it.id, it.rev, 'file')
    const rest = ruleOf(entry)
    const group = rest || (special && v.group === special ? (filed ? special : v.keep || v.group) : v.group)
    const p = { ...base, state, group, score: v.score }
    if (v.summary) p.summary = v.summary.slice(0, 200)
    const whyText = rest ? `${READ_WHY}${v.why ? ` ${v.why}` : ''}` : v.why
    if (whyText) p.why = whyText.slice(0, 160)
    if (v.due) p.due = v.due.slice(0, 80)
    // After Wrong? the row is the person's: what the model's verdict would have done, or was refused, is not said
    // any more ("would mark read" after "Should not mark read" read as Secretary going against them). A fact stays.
    // Under the read rule nothing but a filing runs, so only the filing's own would-do or refusal is said: the notes as
    // gates.js words them for the action `file` (a playbook named "file" says "would start file", not one of these).
    const fileAction = { id: 'file', label: 'File', to: special ? ((e.groups || []).find((g) => g.id === special) || {}).name || special : null }
    const fileNotes = new Set([wouldNote(fileAction), notAllowed(fileAction)])
    const notes = deps.actor.notesFor(entry, deps.engine.basis()).filter((n) => (v.by !== 'person' || n === OTHER_PROJECT_NOTE) && (!rest || !ACT_NOTE.test(n) || fileNotes.has(n)))
    if (notes.length) p.notes = notes
    const undoable = deps.ledger.liveFor(it.source, it.id, it.rev).length > 0
    p.rowActions = [{ id: 'wrong', label: 'Wrong?' }, ...(undoable ? [{ id: 'undo', label: 'Undo' }] : [])]
    p.wrongChoices = wrongChoices(rest ? { ...v, actions: [] } : v, it.item.actions, special)
    return p
  }

  /** Send a row's placement when it changed (a change of the groups, such as "today" after a filing, is a sync). */
  function show(key) {
    if (lastGroups !== null && JSON.stringify(groups()) !== lastGroups) return sync()
    const p = placementOf(key)
    if (!p) return
    const json = JSON.stringify(p)
    if (last.get(key) === json) return
    last.set(key, json)
    emit('placement', p)
  }

  function clear(list) {
    const keys = []
    for (const k of list) {
      const key = keyOf(k.source, k.id)
      if (last.delete(key)) keys.push({ source: k.source, id: k.id })
    }
    for (let i = 0; i < keys.length; i += 500) emit('cleared', { keys: keys.slice(i, i + 500) })
  }

  function snapshot() {
    const placements = []
    for (const key of deps.engine.keys()) {
      if (placements.length >= MAX_PLACEMENTS) break
      const p = placementOf(key)
      if (!p) continue
      placements.push(p)
      last.set(key, JSON.stringify(p))
    }
    const g = groups()
    lastGroups = JSON.stringify(g)
    return { groups: g, placements, status: deps.status() }
  }

  const sync = () => emit('sync', snapshot())

  /** Re-place every row (a policy change, the ledger read again); a change of the groups sends a whole sync. */
  function refreshAll() {
    if (JSON.stringify(groups()) !== lastGroups) return sync()
    for (const key of deps.engine.keys()) show(key)
    status()
  }

  function status() {
    const s = deps.status()
    const json = JSON.stringify(s)
    if (json === lastStatus) return
    lastStatus = json
    emit('status', s)
  }

  // ---- the service ----

  async function memoryCall(arg) {
    if (!isObj(arg) || !Array.isArray(own(arg, 'entries'))) return { ok: false, message: 'bad memory call' }
    const entries = own(arg, 'entries').slice(0, MAX_MEMORY)
    if (own(arg, 'full') === true) memory.clear()
    for (const e of entries) {
      if (!isObj(e) || !str(own(e, 'source'), 100) || !str(own(e, 'id'), 500) || !str(own(e, 'rev'), 100) || !KINDS.has(own(e, 'kind'))) continue
      const key = keyOf(e.source, e.id)
      memory.delete(key)
      if (e.kind !== 'none') memory.set(key, { rev: e.rev, kind: e.kind, at: typeof own(e, 'at') === 'number' ? e.at : 0 })
    }
    // Calls without `full` only add: keep the newest entries, as many as Inbox may place.
    for (const k of memory.keys()) {
      if (memory.size <= MAX_PLACEMENTS) break
      memory.delete(k)
    }
    return { ok: true }
  }

  async function rowAction(ref, action, data) {
    const no = (message) => ({ ok: false, message })
    if (!isObj(ref) || !str(own(ref, 'source'), 100) || !str(own(ref, 'id'), 500) || !str(own(ref, 'rev'), 100)) return no('Unknown row.')
    const key = keyOf(ref.source, ref.id)
    const entry = deps.engine.entry(ref.source, ref.id)
    if (!entry || entry.it.rev !== ref.rev) return no('The item changed; try again on the new version.')
    const p = placementOf(key)
    if (!p || !p.rowActions || !p.rowActions.some((a) => a.id === action)) return no('That is not offered on this row.')
    try {
      if (action === 'undo') {
        const r = await deps.actor.undo(entry, (en) => deps.corrections.toKeep(en))
        show(key)
        refreshAll()
        return r
      }
      // Wrong?
      if (!isObj(data)) return no('Pick the right group.')
      const e = deps.engine.effective()
      const group = own(data, 'group')
      if (typeof group !== 'string' || !e.groups.some((g) => g.id === group)) return no('Pick one of the groups.')
      const choices = own(data, 'actions') === undefined ? [] : own(data, 'actions')
      if (!Array.isArray(choices) || choices.length > 6 || !choices.every((c) => typeof c === 'string' && p.wrongChoices.some((w) => w.id === c))) return no('Unknown choice.')
      const note = own(data, 'note') === undefined ? '' : own(data, 'note')
      if (typeof note !== 'string' || note.length > 500) return no('The note is too long.')
      const improve = own(data, 'improve') === true
      await deps.corrections.wrong(entry, { group, actions: [...new Set(choices)], note, improve })
      show(key)
      refreshAll()
      return { ok: true }
    } catch (err) {
      log.warn(`rowAction: ${why(err)}`)
      return no('Secretary could not do that now.')
    }
  }

  const service = {
    describe: async () => ({ label: 'Secretary', features: [] }),
    snapshot: async () => snapshot(),
    memory: (arg) => memoryCall(arg),
    rowAction: (ref, action, data) => rowAction(ref, action, data),
  }

  /** Whether the read rule places the row now (for `ccc secretary why`). */
  const readRuled = (key) => {
    const [source, id] = key.split('\u0000')
    return !!ruleOf(deps.engine.entry(source, id))
  }

  return { service, show, clear, sync, refreshAll, status, snapshot, placementOf, readRuled, memoryOf: (source, id) => memory.get(keyOf(source, id)) || null }
}

module.exports = { createProvider, SERVICE }
