'use strict'
// The closed list of what the model may pick for one item: pure, no policy or gate (those are the acting side's,
// checked again before any effect). Filing is not here: putting the item in the special group is the filing, and
// the acting side treats it as the action `file`.
//
// - `markRead` when the item's source offers it now: the one source action Secretary takes in this version. Every
//   other action a source declares is left out: `markUnread` (an item already read offers it, and a model then picked
//   it for read items, undoing the person's own read), `open` (it opens a window on the person's screen), `done` and
//   `archive` (decided: no done or archive at the source in this version; trials saw the default text archive a
//   thread holding the person's own promise), and anything a source adds later until it is decided here.
// - `autopilot:<name>` for each playbook named in the instructions' `# Autopilot` list.
// An id is used as it is in the answer schema's enum, so only ids of the feed contract's shape pass (feed.js already
// checked them: `^[a-z][A-Za-z0-9-]{0,39}$`).

const OFFERED = new Set(['markRead'])
const LEFT_OUT = new Set(['open', 'done', 'archive', 'markUnread'])
const AUTOPILOT = 'autopilot:'
const MAX_OFFER = 21 // markRead + 20 playbooks

/** `[{ id, label }]` for `item` (a checked FeedItem) under the instructions in force (`merge()`'s result). */
function offerOf(item, effective) {
  const out = []
  const seen = new Set()
  for (const a of (item && item.actions) || []) {
    if (!a || typeof a.id !== 'string' || !OFFERED.has(a.id) || seen.has(a.id)) continue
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

module.exports = { offerOf, isPlaybookAction, AUTOPILOT, LEFT_OUT, OFFERED }
