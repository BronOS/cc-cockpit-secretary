'use strict'
// Who may trigger what (the "What Secretary may do" card): one record in app storage, `policy`, written only by the
// settings page's handler. `ccc` has no write path, so a prompt-injected Claude tab cannot widen it.
//
// `{ v: 1, trial, trialOffAt, sources: { [pluginId]: { act, sessions, actAt, sessionsAt } }, playbooks: { [name]: { mode } } }`
// - Trial mode is on after install: nothing is acted on; each row says what it would have done.
// - A source with no row gets the defaults: Act on its items on, Start Autopilot sessions off.
// - A missing record is the defaults. An unreadable one (the store failed, or a shape this version cannot read) is
//   Trial on with every switch off: fail closed, never "act on" by accident.
// - Flip times, for the news gate: `trialOffAt` when Trial was last turned off, `actAt` when a source's Act was last
//   turned on, `sessionsAt` when its Start Autopilot sessions was (for a playbook pick, as `actAt` is for an action). Only revs first judged after the flip are acted on, so turning Trial off never acts on the backlog.
//   The page handler stamps them from its own clock; a payload never sets a time.

const { isObj, own, why } = require('./util')

const KEY = 'policy'
const DEFAULT_SOURCE = Object.freeze({ act: true, sessions: false, actAt: 0, sessionsAt: 0 })
const MODES = Object.freeze(['investigate', 'act'])
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,99}$/
const PLAYBOOK = /^[a-z][a-z0-9-]{0,39}$/

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** The defaults: what a fresh install has. */
const defaults = () => ({ ok: true, trial: true, trialOffAt: 0, sources: {}, playbooks: {} })
/** What an unreadable record reads as: nothing allowed. */
const locked = () => ({ ok: false, trial: true, trialOffAt: Infinity, sources: {}, playbooks: {} })

/** A stored record read; undefined is the defaults, anything malformed is locked. */
function policyOf(raw) {
  if (raw === undefined) return defaults()
  if (!isObj(raw) || own(raw, 'v') !== 1 || typeof own(raw, 'trial') !== 'boolean') return locked()
  const sources = {}
  const rs = own(raw, 'sources')
  if (rs !== undefined && !isObj(rs)) return locked()
  for (const [pid, s] of Object.entries(rs || {})) {
    if (!PLUGIN_ID.test(pid) || !isObj(s)) continue
    sources[pid] = { act: own(s, 'act') !== false, sessions: own(s, 'sessions') === true, actAt: num(own(s, 'actAt')), sessionsAt: num(own(s, 'sessionsAt')) }
  }
  const playbooks = {}
  const rp = own(raw, 'playbooks')
  for (const [name, p] of Object.entries(isObj(rp) ? rp : {})) {
    if (PLAYBOOK.test(name) && isObj(p) && MODES.includes(own(p, 'mode'))) playbooks[name] = { mode: own(p, 'mode') }
  }
  return { ok: true, trial: own(raw, 'trial'), trialOffAt: num(own(raw, 'trialOffAt')), sources, playbooks }
}

/** The switches for one source under a policy (a locked policy allows nothing). */
function sourceRule(p, pluginId) {
  if (!p || !p.ok) return { act: false, sessions: false, actAt: Infinity, sessionsAt: Infinity }
  return p.sources[pluginId] || { ...DEFAULT_SOURCE }
}

/** Read the record; a store that fails reads as locked. */
async function readPolicy(app) {
  try {
    return policyOf(await app.get(KEY))
  } catch {
    return locked()
  }
}

/**
 * The record after the page's change. `patch`: `{ trial?: boolean, sources?: { [pluginId]: { act?, sessions? } },
 * playbooks?: { [name]: { mode } } }`, untrusted; `now`: the handler's clock. A locked policy is not a base to
 * build on: there is no change from it (throws). Building from the defaults would turn Act back on for every source the
 * person had switched off, whatever the patch, as soon as a read failed once.
 */
function nextPolicy(current, patch, now) {
  if (!current || !current.ok) throw lockedError()
  const base = current
  const out = { v: 1, trial: base.trial, trialOffAt: base.trialOffAt, sources: { ...base.sources }, playbooks: { ...base.playbooks } }
  if (!isObj(patch)) return out
  const t = own(patch, 'trial')
  if (typeof t === 'boolean') {
    if (base.trial && !t) out.trialOffAt = now
    out.trial = t
  }
  const ps = own(patch, 'sources')
  if (isObj(ps)) {
    for (const [pid, s] of Object.entries(ps)) {
      if (!PLUGIN_ID.test(pid) || !isObj(s)) continue
      const was = out.sources[pid] || { ...DEFAULT_SOURCE }
      const next = { ...was }
      if (typeof own(s, 'act') === 'boolean') {
        if (!was.act && own(s, 'act')) next.actAt = now
        next.act = own(s, 'act')
      }
      if (typeof own(s, 'sessions') === 'boolean') {
        if (!was.sessions && own(s, 'sessions')) next.sessionsAt = now
        next.sessions = own(s, 'sessions')
      }
      out.sources[pid] = next
    }
  }
  const pp = own(patch, 'playbooks')
  if (isObj(pp)) {
    for (const [name, p] of Object.entries(pp)) if (PLAYBOOK.test(name) && isObj(p) && MODES.includes(own(p, 'mode'))) out.playbooks[name] = { mode: own(p, 'mode') }
  }
  return out
}

const lockedError = () => Object.assign(new Error("Secretary's settings could not be read, so nothing was saved: reload the page and try again"), { locked: true })

/** Store a change (the page handler only). Returns the policy as read back. Refuses (throws) while the record is unreadable. */
async function writePolicy(app, patch, now) {
  const next = nextPolicy(await readPolicy(app), patch, now)
  await app.set(KEY, next)
  return policyOf(next)
}

module.exports = { KEY, DEFAULT_SOURCE, MODES, PLAYBOOK, policyOf, sourceRule, readPolicy, nextPolicy, writePolicy, defaults, locked, why }
