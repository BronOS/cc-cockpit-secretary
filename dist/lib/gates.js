'use strict'
// The gates every action passes before any effect, in this order (filing counts as the action `file`):
//   1. In the offer: the item offered it when it was judged (`file`: the verdict's group is the special one).
//   2. Trial off and the source's Act switch on (a missing policy is the defaults, an unreadable one allows nothing).
//   3. No source action on an item placed in the first (badge) group: one fixed rule after the answer.
//   4. News only: the rev's first verdict, the item's time after this project's first sight of the source (`b:`),
//      and first judged after Trial was turned off and after the source's Act was turned on. A re-judge only re-places.
//   5. Just before acting, read again from the feed store: the same rev, the action still offered, not already read
//      for `markRead`.
//   6. The ledger's `ax:` increment answers 1, and only in the window whose basis decided the action.
//   7. The daily limit (items, not actions), checked once per item by the caller (`capGate`).
// Nothing protects mentions or direct messages in code: the instructions do. A gate that throws, or a key it cannot
// read, is no action with the note "not run".
// Autopilot sessions have their own gates in their own part; here a playbook pick is only ever "would start".

const { isPlaybookAction, AUTOPILOT } = require('./offer')
const { sourceRule } = require('./policy')

const NOTE_MAX = 40
const NOTES_MAX = 3
const fit = (s) => (s.length <= NOTE_MAX ? s : `${s.slice(0, NOTE_MAX - 1)}…`)
const lower = (label) => String(label || '').replace(/\s+/g, ' ').trim().toLowerCase()

/** "would mark read", "would file", "would start night-incident". */
function wouldNote(action) {
  if (action.id === 'file') return 'would file'
  if (isPlaybookAction(action.id)) return fit(`would start ${action.id.slice(AUTOPILOT.length)}`)
  return fit(`would ${lower(action.label || action.id)}`)
}
const notAllowed = (action) => fit(`not allowed: ${lower(action.label || action.id)}`)

/**
 * Gates 1-3 for one action: pure, the same at show time (a row's notes) and at act time. `c`: `{ action: { id,
 * label }, offered: Set<id>, verdict, special, firstGroup, placed, source, policy }`. Returns null (passes) or
 * `{ gate, note }`.
 */
function staticGates(c) {
  const a = c.action
  if (isPlaybookAction(a.id)) return { gate: 0, note: wouldNote(a) }
  const inOffer = a.id === 'file' ? !!c.special && c.verdict.group === c.special : c.offered.has(a.id)
  if (!inOffer) return { gate: 1, note: null }
  const rule = sourceRule(c.policy, c.source)
  if (!c.policy || !c.policy.ok) return { gate: 2, note: notAllowed(a) }
  if (c.policy.trial) return { gate: 2, note: wouldNote(a) }
  if (!rule.act) return { gate: 2, note: notAllowed(a) }
  if (a.id !== 'file' && c.placed === c.firstGroup) return { gate: 3, note: notAllowed(a) }
  return null
}

/**
 * Gates 1-6 for one action at act time. `c` as `staticGates` plus `first` (the rev's first verdict), `firstAt`,
 * `time` (the item's), `baseline` (`b:` or null), `id`, `rev`, `ourBasis`. `deps`: `current()` → the item as
 * the feed store has it now (or null), `take(action)` → the ledger's increment answered 1. Never throws: a throw is
 * `{ gate, note: 'not run' }`. Returns `{ run: true }` or `{ run: false, gate, note }`.
 */
async function check(c, deps) {
  let gate = 1
  try {
    const s = staticGates(c)
    if (s) return { run: false, ...s }
    gate = 4
    const rule = sourceRule(c.policy, c.source)
    const since = Math.max(c.policy.trialOffAt || 0, rule.actAt || 0)
    if (!c.first || typeof c.baseline !== 'number' || !(c.time > c.baseline) || !(c.firstAt > since)) return { run: false, gate, note: null }
    gate = 5
    const now = await deps.current()
    if (!now || now.rev !== c.rev) return { run: false, gate, note: null }
    if (c.action.id !== 'file') {
      if (!(now.actions || []).some((x) => x.id === c.action.id)) return { run: false, gate, note: null }
      if (c.action.id === 'markRead' && now.read === true) return { run: false, gate, note: null }
    }
    gate = 6
    if (c.verdict.by !== 'model' || c.verdict.basis !== c.ourBasis) return { run: false, gate, note: null }
    if (!(await deps.take(c.action.id))) return { run: false, gate, note: null }
    return { run: true }
  } catch {
    return { run: false, gate, note: 'not run' }
  }
}

/** Gate 7, once per item. `count()` is the ledger's `countItem`. `{ ok, notify }`, fail closed. */
async function capGate(count) {
  try {
    const r = await count()
    return { ok: r.ok, notify: r.first, note: r.ok ? null : 'cap reached' }
  } catch {
    return { ok: false, notify: false, note: 'not run' }
  }
}

/** A row's notes, at most 3 of at most 40 characters, first ones first, no repeats. */
function notesOf(list) {
  const out = []
  for (const n of list) if (n && !out.includes(n) && out.length < NOTES_MAX) out.push(fit(n))
  return out
}

module.exports = { staticGates, check, capGate, notesOf, wouldNote, notAllowed, fit, NOTE_MAX, NOTES_MAX }
