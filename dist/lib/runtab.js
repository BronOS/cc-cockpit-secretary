'use strict'
// Whether a `ccc` call comes from one of Secretary's Autopilot run tabs: those read an outsider's item, so they may
// not rewrite the instructions (`instructions set`, `revert`). The records are the sessions part's (`runs` in the
// project's storage, Autopilot's shape: an array of `{ source, itemId, tabId, sessionId, … }`); until that part runs
// there are none and every tab may write, as the person's own Claude tabs always may. A call with no tab id (a shell,
// `--project`) is never a run tab. A record list that cannot be read refuses (fail closed): a Claude tab then gets
// "try again", never a write it should not have.

const { isObj } = require('./util')

const RUNS_KEY = 'runs'

/** `storage`: ctx.storage. Returns `isRunTab(tabId)` → Promise<boolean>. */
function createRunTab(storage) {
  return async function isRunTab(tabId) {
    if (typeof tabId !== 'string' || !tabId) return false
    if (!storage) return false
    let raw
    try {
      raw = await storage.get(RUNS_KEY)
    } catch {
      return true
    }
    return Array.isArray(raw) && raw.some((r) => isObj(r) && r.tabId === tabId)
  }
}

module.exports = { createRunTab, RUNS_KEY }
