'use strict'
// The per-playbook session limits, from Autopilot's state.js (cc-cockpit-autopilot 0.5.0, MIT, same author): only
// its `opens` part, the time and playbook of every session opened in the last 24 h, kept in the project's storage
// (`opens`). The other keys of Autopilot's state (`enabled`, `fired`, `log`) are not here: Secretary's verdicts say
// what fires, and `log` is Secretary's own decision log under the same storage.
//
// Per project, as in Autopilot: each project's window is its own host and the store's only writer, so a
// get-then-set is safe. The checks, in Autopilot's order: 10 sessions in the last hour for all playbooks together
// (the flood stop), then the playbook's `perDay`, then its `cooldownMinutes` (a playbook's front matter, defaults 10
// and 30 min, playbooks.js). Secretary's app-wide 20 sessions a day (`d:<day>:sess`) is another gate, outside this
// file. Act-mode entries (Autopilot's `kind: 'act'`, item actions without a session) do not exist here: Secretary's
// item actions have their own daily cap.
//
// Cached in memory after `load()` and written through; a failed write is the caller's to log, and the memory copy
// stays right for this run. Values read back are checked like any input.

const KEY = 'opens'
const DAY = 24 * 3600000
const HOUR = 3600000
const GLOBAL_PER_HOUR = 10
// A playbook name (playbooks.js PLAYBOOK_NAME, at most 64); cut longer only for a hand-edited store.
const NAME_MAX = 80

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const time = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function opensOf(raw) {
  if (!Array.isArray(raw)) return []
  return raw.filter((e) => isObj(e) && typeof e.playbook === 'string' && time(e.at) !== null).map((e) => ({ playbook: e.playbook.slice(0, NAME_MAX), at: e.at }))
}

/** `storage`: ctx.storage. */
function createLimits(storage) {
  let opens = []
  const save = () => storage.set(KEY, opens)

  return {
    async load() {
      opens = opensOf(await storage.get(KEY))
    },

    /**
     * Why playbook `pb` (`{ name, limits: { perDay, cooldownMinutes } }`) may not open a session at `t`, or null. The
     * hourly cap first (it is the flood stop for every playbook together), then the playbook's day count, then its
     * cooldown.
     */
    limitReason(pb, t) {
      const lastHour = opens.filter((o) => t - o.at < HOUR).length
      if (lastHour >= GLOBAL_PER_HOUR) return `${GLOBAL_PER_HOUR} sessions in the last hour (all playbooks)`
      const mine = opens.filter((o) => o.playbook === pb.name && t - o.at < DAY)
      if (mine.length >= pb.limits.perDay) return `${mine.length} sessions in 24 h for this playbook (perDay ${pb.limits.perDay})`
      const last = mine.reduce((m, o) => Math.max(m, o.at), -Infinity)
      const cool = pb.limits.cooldownMinutes * 60000
      if (cool > 0 && t - last < cool) return `cooldown: the last session for this playbook was ${Math.max(0, Math.floor((t - last) / 60000))} min ago (cooldownMinutes ${pb.limits.cooldownMinutes})`
      return null
    },

    /** A session opened for the playbook `name` at `t`. */
    async recordOpen(name, t) {
      opens.push({ playbook: String(name).slice(0, NAME_MAX), at: t })
      opens = opens.filter((o) => t - o.at < DAY)
      await save()
    },

    /** Drop opens over a day old. */
    async prune(t) {
      const n = opens.length
      opens = opens.filter((o) => t - o.at < DAY)
      if (opens.length !== n) await save()
    },

    // For tests.
    _size: () => opens.length,
  }
}

module.exports = { KEY, GLOBAL_PER_HOUR, opensOf, createLimits }
