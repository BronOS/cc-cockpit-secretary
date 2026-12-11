'use strict'
// Whether a `ccc` call comes from one of Secretary's Autopilot run tabs: those read an outsider's item, so they may
// not rewrite the instructions (`instructions set`, `revert`), read the saved corrections or start a re-check.
//
// Two places say so. First the sessions part's memory (runs.runTabOf): it knows a run from before its tab's open()
// (the prompt may run before open() resolves, and while any open is in flight every tab is refused for that moment),
// and it stays right when a record's save failed. Then the stored records (`runs` in the project's storage,
// Autopilot's shape: an array of `{ source, itemId, tabId, sessionId, … }`), which a restart loads. A call with no tab id
// (a shell, `--project`) is never a run tab. A record list that cannot be read, or is not a list, refuses (fail closed):
// a Claude tab then gets "try again", never a write it should not have.
//
// A speed bump, not a boundary (README): a run tab can still drop its tab token, or open another Claude tab, and
// write from there. What it slows down is a prompt-injected session rewriting the person's instructions in passing.

const { isObj } = require('./util')

const RUNS_KEY = 'runs'

/**
 * `storage`: ctx.storage; `live(tabId)`: the sessions part's memory ('run' | 'opening' | 'restoring' | 'suspect' |
 * 'unknown' | false). Returns `runTabOf(tabId)` → Promise<false | 'run' | 'opening' | 'restoring' | 'suspect' | 'unknown' |
 * 'unreadable'>: false for a tab that may
 * write, else why not.
 */
function createRunTab(storage, live = () => false) {
  return async function runTabOf(tabId) {
    if (typeof tabId !== 'string' || !tabId) return false
    let mem
    try {
      mem = live(tabId)
    } catch {
      return 'unreadable'
    }
    if (mem) return mem
    if (!storage) return false
    let raw
    try {
      raw = await storage.get(RUNS_KEY)
    } catch {
      return 'unreadable'
    }
    if (raw === undefined || raw === null) return false
    if (!Array.isArray(raw)) return 'unreadable'
    return raw.some((r) => isObj(r) && r.tabId === tabId) ? 'run' : false
  }
}

/** The refusal's text for `runTabOf`'s answer; `what`: what the call would do ("change the instructions"). */
function runTabRefusal(why, what) {
  if (why === 'opening') return `refused for now: an Autopilot session is opening in this window and its tab is not known yet, so no Claude tab may ${what}; try again in a moment`
  if (why === 'suspect') return `refused: this tab was open when Secretary restarted, and an Autopilot session tab from before the restart could not be matched, so it may be that one; it may not ${what} until it closes`
  if (why === 'restoring') return `refused for now: Secretary is matching its Autopilot session tabs after a restart, so no Claude tab may ${what}; try again in a minute`
  if (why === 'unknown') return `refused: an Autopilot session tab was opened without a tab id from the app, so no Claude tab may ${what} until the window reloads`
  if (why === 'unreadable') return `refused for now: Secretary's session records could not be read, so no Claude tab may ${what}; try again`
  return `refused: an Autopilot session of Secretary may not ${what}`
}

module.exports = { createRunTab, runTabRefusal, RUNS_KEY }
