'use strict'
// Small helpers shared by the host and lib/. A leaf: requires only node built-ins. The first part is bronos.fm's
// dist/lib/util.js (cc-cockpit-fm 0.1.2, MIT, same author), which the copied feed.js and sources.js need as it is.

const crypto = require('node:crypto')

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** An own property only (a hostile answer can't reach `__proto__` or a getter on the prototype). */
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined)

/** An error (or anything thrown) as one short line for a log: cut to 300 characters. */
const why = (e) => String((e && e.message) || e || 'failed').slice(0, 300)

/** What a failed call of another plugin's logs: a fixed word, never its message (it can carry mail text). */
const failure = (e) => (e && e.timeout ? 'timed out' : 'failed')

/** The real clock; tests pass their own with the same three members. */
const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) }

/**
 * `p`, or a rejection after `ms` on `clock` (another plugin's service has no timeout of its own: "race your
 * own", `ccc guide api`). The rejection is an Error whose `timeout` is true.
 */
function withTimeout(p, ms, what, clock = realClock) {
  let t
  return Promise.race([
    Promise.resolve(p).finally(() => clock.clearTimeout(t)),
    new Promise((_, reject) => {
      t = clock.setTimeout(() => {
        const e = new Error(`${what} did not answer in ${Math.round(ms / 1000)} s`)
        e.timeout = true
        reject(e)
      }, ms)
    }),
  ])
}

/** The item key in memory: one rule for the queue, the held verdicts and the host. */
const keyOf = (source, id) => `${source}\u0000${id}`

// Zero-width and direction characters (U+200B-200F, U+202A-202E, U+2060-2064, U+2066-2069, the BOM): invisible,
// and the direction ones reorder what a row shows (a line could look like another), so they never go into text
// Secretary emits or hands the model.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g

/**
 * The storage keys' hash: the first 32 hex of sha256 over the JSON array of the parts. No item text is ever in a
 * key, only this; JSON keeps ("a", "b c") apart from ("a b", "c").
 */
const h = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)

/** Cut at `max` code units, never inside a surrogate pair. */
function cutAt(s, max) {
  if (s.length <= max) return s
  const last = s.charCodeAt(max - 1)
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/**
 * Model or source text as one plain line: invisible and direction characters out, controls and newlines to a
 * space, runs of space folded, cut to `max` (never inside a surrogate pair). Non-strings are ''.
 */
function oneLine(v, max) {
  if (typeof v !== 'string') return ''
  const s = v.slice(0, max * 4).replace(INVISIBLE, '').replace(/[\s\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim()
  return cutAt(s, max).trim()
}

/** The Mac's local calendar day as yyyymmdd (the daily counters' and "today"'s day). */
function dayOf(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
}

module.exports = { INVISIBLE, failure, isObj, own, why, realClock, withTimeout, keyOf, h, cutAt, oneLine, dayOf }
