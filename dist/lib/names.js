'use strict'
// Words for the person: a group by the name the instructions write ("FYI", not `fyi`), an action by what it does
// ("mark read", "start night-incident"), for `ccc secretary log` and the page's Recent decisions. The stored log keeps
// ids (a later rename of a group must not rewrite history); these are applied when it is shown, with the names in
// force then (an id no longer in the list is shown as it is).

const KNOWN = { markRead: 'mark read', markUnread: 'mark unread', file: 'file' }

/**
 * An action id in words. `fileTo`: the special group's name, so filing names where it goes ("file to Filed"): a filing
 * verdict shows in its keep group until it is filed, and a bare "would file" beside "FYI" read as if the two disagreed.
 */
function actionWords(id, fileTo) {
  const s = String(id)
  if (s === 'file' && fileTo) return `file to ${fileTo}`
  if (s.startsWith('autopilot:')) return `start ${s.slice(10)}`
  return KNOWN[s] || s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
}

const LABELS = { markRead: 'Mark read', markUnread: 'Mark unread', file: 'File' }

/** An action's label for the page, beside its id: `markRead` → "Mark read", `file` → "File", `autopilot:p` → "Start p". */
function actionLabel(id) {
  const s = String(id)
  if (s.startsWith('autopilot:')) return `Start ${s.slice(10)}`
  if (LABELS[s]) return LABELS[s]
  const w = s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return w.charAt(0).toUpperCase() + w.slice(1)
}

/** `effective` (merge()'s result) → id → the group's name as written. */
const groupNames = (effective) => {
  const m = new Map()
  for (const g of (effective && effective.groups) || []) m.set(g.id, g.name || g.id)
  return (id) => (typeof id === 'string' && m.has(id) ? m.get(id) : id)
}

/** A log entry with its group, keep and action ids in words (a copy; a session line is left as it is). */
function namedEntry(e, effective) {
  if (!e || e.kind === 'session') return e
  const name = groupNames(effective)
  const fileTo = effective && effective.special ? name(effective.special) : null
  const words = (list) => (Array.isArray(list) ? list.map((a) => actionWords(a, fileTo)) : list)
  return {
    ...e,
    group: name(e.group),
    keep: e.keep ? name(e.keep) : e.keep,
    did: words(e.did),
    would: words(e.would),
    refused: Array.isArray(e.refused) ? e.refused.map((r) => ({ ...r, action: actionWords(r.action, fileTo) })) : e.refused,
  }
}

module.exports = { actionWords, actionLabel, groupNames, namedEntry }
