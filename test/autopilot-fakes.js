'use strict'
// The storage fakes of the Autopilot ports' tests, copied from Autopilot's test/fakes.js (cc-cockpit-autopilot 0.5.0,
// MIT, same author) so the ported cases run as they did: `fakeStorage` (ctx.storage) and `fakeAppStorage`
// (ctx.appStorage, with `increment` atomic as main's and `calls` counting every call). Plus a call cap: a claim or a
// sweep that loops fails in a moment instead of spinning.

const NOW = Date.parse('2026-11-03T12:42:00Z')
const MIN = 60000
const HOUR = 60 * MIN
const CALL_CAP = 100000

/** The per-project store (ctx.storage). */
function fakeStorage() {
  const store = new Map()
  return {
    map: store,
    async get(k) {
      return store.has(k) ? structuredClone(store.get(k)) : undefined
    },
    async set(k, v) {
      if (typeof k !== 'string' || !k || k.length > 200) throw new Error(`bad storage key ${k}`)
      if (JSON.stringify(v).length > 1024 * 1024) throw new RangeError('value over 1 MiB')
      store.set(k, structuredClone(v))
    },
    async delete(k) {
      store.delete(k)
    },
    async keys() {
      return [...store.keys()]
    },
  }
}

/**
 * The app-wide store (ctx.appStorage): like ctx.storage, plus `increment`, atomic as main's (read and
 * write in one step, no await between), so two hosts sharing one store race the way two windows do.
 * `calls` counts every call (the claims' cost); `failing`: every call rejects (main gone).
 */
function fakeAppStorage() {
  const st = fakeStorage()
  st.calls = 0
  st.failing = false
  const count = () => {
    if (++st.calls > CALL_CAP) throw new Error('fake appStorage: call cap reached (a loop?)')
  }
  for (const name of ['get', 'set', 'delete', 'keys']) {
    const f = st[name].bind(st)
    st[name] = async (...a) => {
      count()
      if (st.failing) throw new Error('appStorage is not answering')
      return f(...a)
    }
  }
  st.increment = async (k, by = 1) => {
    count()
    if (st.failing) throw new Error('appStorage is not answering')
    const cur = st.map.has(k) ? st.map.get(k) : 0
    if (typeof cur !== 'number') throw new TypeError(`${k} is not a number`)
    st.map.set(k, cur + by)
    return cur + by
  }
  return st
}

module.exports = { NOW, MIN, HOUR, fakeStorage, fakeAppStorage }
