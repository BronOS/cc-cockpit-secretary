'use strict'
// The watch: an item that names a Jira issue is judged again when that issue becomes done or changes assignee (what
// the instructions most often turn on: "not mine any more", "already fixed"). Only re-placed: the rev's first verdict
// exists, so the news gate refuses every action; a rev the person corrected is never re-judged.
//
// - Every 5 minutes, at most 20 keys a tick (round robin), through the jira service's `issue(key)` with a 5-minute
//   `maxAgeMs` (Jira answers most from its own poll; its lookup limit is 30 a minute).
// - The first answer for a key is only remembered. A change is (key, done, assignee); each item is re-judged at most
//   once per change, and the claim carries the change so two windows ask the model once.
// - Keys come from the items in this window's feeds (title and jira: labels), never the item's own issue.
// - Nothing is logged but counts.

const { h, realClock, withTimeout } = require('./util')
const { jiraKeysOf } = require('./engine')

const TICK_MS = 5 * 60000
const PER_TICK = 20
const MAX_KEYS = 500
/** One issue call's deadline: a call that never answers must not stop the watch (the next tick is set when one ends). */
const CALL_MS = 20000

/**
 * `deps`: `engine`, `jira()` → `{ pluginId, handle }` or null, `clock`, `log`; `lookups` (optional): its
 * `remember(key, facts)` takes the facts the watch just read, so the re-judge reads them and not a copy from before.
 */
function createWatch(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const facts = new Map() // key -> { done, assignee }
  let cursor = 0
  let timer = null
  let stopped = false
  const counters = { checks: 0, changes: 0, rejudged: 0, failed: 0 }

  /** key -> [{ source, id }]: the items naming each key now. */
  function named() {
    const j = deps.jira()
    const out = new Map()
    for (const k of deps.engine.keys()) {
      const i = k.indexOf('\u0000')
      const source = k.slice(0, i)
      const id = k.slice(i + 1)
      const e = deps.engine.entry(source, id)
      if (!e) continue
      for (const key of jiraKeysOf(e.it.item)) {
        if (j && source === j.pluginId && String(id).toUpperCase() === key) continue
        if (!out.has(key)) {
          if (out.size >= MAX_KEYS) continue
          out.set(key, [])
        }
        out.get(key).push({ source, id })
      }
    }
    return out
  }

  async function tick() {
    const j = deps.jira()
    if (!j) return
    const map = named()
    const keys = [...map.keys()].sort()
    for (const k of [...facts.keys()]) if (!map.has(k)) facts.delete(k)
    if (!keys.length) return
    const n = Math.min(PER_TICK, keys.length)
    for (let i = 0; i < n && !stopped; i++) {
      const key = keys[(cursor + i) % keys.length]
      let f
      try {
        counters.checks++
        f = await withTimeout(j.handle.issue(key, { maxAgeMs: TICK_MS }), CALL_MS, 'jira issue', clock)
      } catch {
        counters.failed++
        continue
      }
      if (!f || typeof f !== 'object') continue
      const now = { done: f.done === true, assignee: typeof f.assignee === 'string' ? f.assignee.slice(0, 200) : '' }
      const before = facts.get(key)
      facts.set(key, now)
      if (!before) continue
      const becameDone = now.done && !before.done
      if (!becameDone && now.assignee === before.assignee) continue
      counters.changes++
      const tag = h(key, String(now.done), now.assignee).slice(0, 16)
      // The judge's lookup keeps an issue's facts for 5 minutes: without this it would read the old ones and spend
      // the change's one re-judge on them.
      if (deps.lookups && typeof deps.lookups.remember === 'function') deps.lookups.remember(key, f)
      for (const it of map.get(key) || []) if (deps.engine.rejudge(it.source, it.id, tag)) counters.rejudged++
    }
    cursor = (cursor + n) % Math.max(1, keys.length)
    if (counters.changes) log.info(`watch: ${counters.changes} changes, ${counters.rejudged} items judged again`)
  }

  function schedule() {
    if (stopped) return
    timer = clock.setTimeout(() => {
      tick()
        .catch(() => counters.failed++)
        .finally(schedule)
    }, TICK_MS)
  }

  return {
    start() {
      stopped = false
      schedule()
    },
    tick,
    counters,
    dispose() {
      stopped = true
      if (timer) clock.clearTimeout(timer)
    },
  }
}

module.exports = { createWatch, TICK_MS, PER_TICK, CALL_MS }
