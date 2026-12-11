'use strict'
// The closed list of what the model may pick for one item: pure, no policy or gate (those are the acting side's,
// checked again before any effect). Filing is not here: putting the item in the special group is the filing, and
// the acting side treats it as the action `file`.
//
// - The item's own actions as its source declares them now (`markRead`, `markUnread`, …), except `open` (it
//   opens a window on the person's screen and changes nothing), `done` and `archive` (decided: no done or archive at
//   the source in this version, whatever the source declares; trials saw the default text archive a thread holding
//   the person's own promise).
// - `autopilot:<name>` for each playbook named in the instructions' `# Autopilot` list.
// An id is used as it is in the answer schema's enum, so only ids of the feed contract's shape pass (feed.js already
// checked them: `^[a-z][A-Za-z0-9-]{0,39}$`).

const LEFT_OUT = new Set(['open', 'done', 'archive'])
const AUTOPILOT = 'autopilot:'
const MAX_OFFER = 28 // 8 item actions (the feed's cap) + 20 playbooks

/** `[{ id, label }]` for `item` (a checked FeedItem) under the instructions in force (`merge()`'s result). */
function offerOf(item, effective) {
  const out = []
  const seen = new Set()
  for (const a of (item && item.actions) || []) {
    if (!a || typeof a.id !== 'string' || LEFT_OUT.has(a.id) || seen.has(a.id)) continue
    seen.add(a.id)
    out.push({ id: a.id, label: a.label || a.id })
  }
  for (const p of (effective && effective.autopilot) || []) {
    const id = `${AUTOPILOT}${p.name}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: `start the playbook "${p.name}"` })
  }
  return out.slice(0, MAX_OFFER)
}

const isPlaybookAction = (id) => typeof id === 'string' && id.startsWith(AUTOPILOT)

module.exports = { offerOf, isPlaybookAction, AUTOPILOT, LEFT_OUT }
