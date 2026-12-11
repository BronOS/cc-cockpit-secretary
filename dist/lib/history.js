'use strict'
// History lines for the prompt (headed "History (trusted)"), strongest first, at most 6. Only words code makes: group
// ids, action ids, counts, Jira-shaped keys. Never a stored summary, `why` or a Wrong? note: those came from item
// text, and these lines sit outside the item's fence.
//   1. The person's correction of an earlier version.
//   2. Inbox's Done or snooze at an earlier rev (`memory`).
//   3. A flip to read since the last verdict: with Secretary's own markRead undo record it was Secretary; any other
//      is the person's own "handled" (the person's mark read is their "processed" signal).
//   4. The item's latest earlier verdict (another rev).
//   5. Other items naming the same Jira key.
//   6. The sender's counts per group.

const { jiraKeysOf } = require('./engine')
const { isObj } = require('./util')

const MAX_LINES = 6

/** An action id in words, for "not …": `markRead` → "mark read", `autopilot:deploy` → "start deploy", `file` → "file". */
const actionWords = (id) => {
  const s = String(id)
  if (s.startsWith('autopilot:')) return `start ${s.slice(10)}`
  return s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
}

/** `deps`: `store`, `ledger`, `memory(source, id)` → `{ rev, kind, at }` or null, `app` (ctx.appStorage). */
function createHistory(deps) {
  return async function lines(it, rec) {
    const out = []
    const verdicts = rec ? rec.verdicts : []
    const corrected = verdicts.find((v) => v.by === 'person' && v.rev !== it.rev)
    if (corrected) out.push(`you corrected an earlier version: group ${corrected.group}${(corrected.not || []).map((a) => `, not ${actionWords(a)}`).join('')}`)
    const m = deps.memory ? deps.memory(it.source, it.id) : null
    if (m && m.rev !== it.rev && (m.kind === 'done' || m.kind === 'snooze')) out.push(`you marked an earlier version ${m.kind === 'done' ? 'done' : 'snoozed'} in Inbox`)
    // Whose flip: Secretary's when its own mark read ran for that rev (a live undo record, not just a taken ledger
    // key: a taken key can be an action that then failed), else the person's own.
    if (rec && rec.readAt) {
      const ours = !!deps.ledger.live(it.source, it.id, rec.readAt.rev, 'markRead')
      out.push(ours ? 'Secretary marked it read after the last verdict' : 'you marked it read after the last verdict (handled)')
    }
    const earlier = verdicts.find((v) => v.by === 'model' && v.rev !== it.rev)
    if (earlier) out.push(`earlier version of this item: group ${earlier.group}, actions [${earlier.actions.join(', ')}]`)
    for (const k of jiraKeysOf(it.item).slice(0, 2)) {
      try {
        const raw = await deps.store.jiraItems(k)
        const n = raw.filter((x) => !(x.source === it.source && x.id === it.id)).length
        if (n) out.push(`${n} other item${n === 1 ? '' : 's'} name ${k}`)
      } catch {}
    }
    if (it.item.from && it.item.from.address) {
      try {
        const counts = await deps.store.senderCounts(it.item.from.address)
        const entries = Object.entries(counts || {}).filter(([, n]) => Number.isInteger(n) && n > 0)
        const total = entries.reduce((s, [, n]) => s + n, 0)
        if (total) out.push(`sender: ${total} earlier item${total === 1 ? '' : 's'}: ${entries.sort((a, b) => b[1] - a[1]).slice(0, 4).map(([g, n]) => `${n} ${g}`).join(', ')}`)
      } catch {}
    }
    return out.slice(0, MAX_LINES)
  }
}

module.exports = { createHistory, MAX_LINES, isObj }
