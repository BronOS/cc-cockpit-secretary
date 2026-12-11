'use strict'
// Saved corrections: one file per case, `<dataDir>/cases/<id>.json` (`ctx.dataDir` is per project and plugin), created
// exclusively (`wx`: a case is never overwritten), with an id code makes. Never logged: a case holds an item's text.
//
// A case is built when the person presses Wrong?. It freezes the inputs of the request, never the rendered prompt, so
// a replay goes through today's frame and today's instructions:
// - the item's facts as the feed gave them (with its own actions: playbooks are rebuilt from the instructions at replay),
//   the source's label and kind;
// - "now": when the model judged that rev (its verdict's `at`), and the time zone, so a replay judges the same moment;
// - the parts from a fresh `content(id)`, taken right after the press. When that answer is for another rev (the item
//   moved on) or there is none, the case is `partial`: it keeps the title and preview only, and says why;
// - the history lines and lookup results the judge had, when this window still holds them (`kept` says which).
// What it must get: `expected` `{ group, file: true | false | null, not: [action ids] }`; what it got: `got`.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { realClock, dayOf, isObj, own, why } = require('./util')

const MAX_CASES = 500
const MAX_BYTES = 512 * 1024
const ID = /^c[0-9]{8}-[0-9a-f]{8}$/
const CASE_VERSION = 1

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
const strList = (v, n, max) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, n).map((x) => x.slice(0, max)) : [])

/** A stored case checked field by field (the file is ours, but a replay must never trip on a hand-edited one). */
function caseOf(raw) {
  if (!isObj(raw) || own(raw, 'v') !== CASE_VERSION || typeof own(raw, 'id') !== 'string' || !ID.test(raw.id)) return null
  const src = own(raw, 'source')
  const item = own(raw, 'item')
  const exp = own(raw, 'expected')
  if (!isObj(src) || !isObj(item) || !isObj(exp) || typeof own(exp, 'group') !== 'string') return null
  if (typeof own(raw, 'now') !== 'number' || typeof own(raw, 'rev') !== 'string') return null
  const parts = own(raw, 'parts')
  return {
    v: CASE_VERSION,
    id: raw.id,
    at: typeof own(raw, 'at') === 'number' ? raw.at : 0,
    source: { pluginId: str(own(src, 'pluginId'), 100), label: str(own(src, 'label'), 60), kind: str(own(src, 'kind'), 20) },
    item,
    rev: raw.rev,
    now: raw.now,
    tz: str(own(raw, 'tz'), 64) || 'UTC',
    parts: Array.isArray(parts) ? parts.filter(isObj).slice(0, 200) : null,
    pictures: Number.isInteger(own(raw, 'pictures')) ? raw.pictures : 0,
    dropped: Number.isInteger(own(raw, 'dropped')) ? raw.dropped : 0,
    history: strList(own(raw, 'history'), 6, 400),
    lookups: Array.isArray(own(raw, 'lookups'))
      ? raw.lookups
          .filter((l) => isObj(l) && typeof l.title === 'string' && typeof l.text === 'string')
          .slice(0, 6)
          .map((l) => ({ title: l.title, text: l.text, ...(Array.isArray(l.facts) ? { facts: l.facts.filter((f) => typeof f === 'string').slice(0, 8) } : {}) }))
      : [],
    kept: isObj(own(raw, 'kept')) ? { history: raw.kept.history === true, lookups: raw.kept.lookups === true } : { history: false, lookups: false },
    partial: typeof own(raw, 'partial') === 'string' ? raw.partial.slice(0, 80) : null,
    expected: { group: exp.group.slice(0, 32), file: own(exp, 'file') === true ? true : own(exp, 'file') === false ? false : null, not: strList(own(exp, 'not'), 8, 60) },
    got: isObj(own(raw, 'got')) ? { group: str(raw.got.group, 32), actions: strList(raw.got.actions, 8, 60) } : null,
    note: str(own(raw, 'note'), 500),
    improve: own(raw, 'improve') === true,
  }
}

/**
 * `deps`: `dir` (`ctx.dataDir`), `content(pluginId, id)` → FeedContent (checked by content.js) or null, `clock`, `log`,
 * `rand()` → 8 hex digits (tests).
 */
function createCases(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const rand = deps.rand || (() => crypto.randomBytes(4).toString('hex'))
  const dir = path.join(deps.dir, 'cases')
  /** The folder itself must be a real folder: a symlink there would point reads and writes somewhere else. */
  const realDir = () => {
    try {
      const st = fs.lstatSync(dir)
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  }

  function ids() {
    let names
    try {
      if (!realDir()) return []
      names = fs.readdirSync(dir)
    } catch {
      return []
    }
    return names
      .filter((n) => n.endsWith('.json') && ID.test(n.slice(0, -5)))
      .map((n) => n.slice(0, -5))
      .sort()
  }

  function read(id) {
    if (typeof id !== 'string' || !ID.test(id) || !realDir()) return null
    try {
      const fd = fs.openSync(path.join(dir, `${id}.json`), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      try {
        if (fs.fstatSync(fd).size > MAX_BYTES) return null
        return caseOf(JSON.parse(fs.readFileSync(fd, 'utf8')))
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return null
    }
  }

  /**
   * Save a case from a Wrong? press. `seed`: `{ source: { pluginId, label, kind, hasContent }, item, rev, now, tz,
   * history, lookups, kept, expected, got, note, improve }`. The content is read here, fresh. Resolves the id, or null
   * (the cap, a failed write; logged with counts only).
   */
  async function add(seed) {
    if (ids().length >= MAX_CASES) {
      log.warn(`cases: not saved, the limit of ${MAX_CASES} is reached`)
      return null
    }
    let parts = null
    let pictures = 0
    let dropped = 0
    let partial = null
    if (seed.source.hasContent) {
      let c = null
      try {
        c = await deps.content(seed.source.pluginId, seed.item.id)
      } catch {}
      if (!c) partial = 'the full item could not be read'
      else if (c.rev !== seed.rev) partial = 'the item changed before it was saved'
      else {
        parts = c.parts.length ? c.parts : null
        pictures = c.pictures
        dropped = c.dropped
      }
    }
    if (!partial && typeof seed.partial === 'string') partial = seed.partial
    const id = `c${dayOf(clock.now())}-${String(rand()).replace(/[^0-9a-f]/g, '').slice(0, 8).padStart(8, '0')}`
    const body = {
      v: CASE_VERSION,
      id,
      at: clock.now(),
      source: { pluginId: seed.source.pluginId, label: seed.source.label, kind: seed.source.kind },
      item: seed.item,
      rev: seed.rev,
      now: seed.now,
      tz: seed.tz,
      parts,
      pictures,
      dropped,
      history: seed.history || [],
      lookups: seed.lookups || [],
      kept: seed.kept || { history: false, lookups: false },
      partial,
      expected: seed.expected,
      got: seed.got || null,
      note: seed.note || '',
      improve: seed.improve === true,
    }
    const checked = caseOf(body)
    const text = checked ? JSON.stringify(checked) : null
    if (!text || Buffer.byteLength(text) > MAX_BYTES) {
      log.warn('cases: not saved, the case does not fit')
      return null
    }
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!realDir()) {
        log.warn('cases: not saved, the cases folder is not a plain folder')
        return null
      }
      fs.writeFileSync(path.join(dir, `${id}.json`), text, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      log.warn(`cases: not saved: ${e && e.code ? e.code : why(e)}`)
      return null
    }
    return id
  }

  return { add, read, ids, count: () => ids().length, dir }
}

/**
 * Whether an answer meets a case: `{ group, actions, ok }` per field. `special`: today's special group id or null.
 * The group must be the person's; "filed" (expected.file true) means the special group; a "not" action must be absent
 * (`file` in `not` means "not in the special group").
 */
function meets(c, answer, special) {
  const e = c.expected
  const filed = !!special && answer.group === special
  let group
  if (e.file === true || (special && e.group === special)) group = filed
  else group = answer.group === e.group
  const actions = e.not.every((a) => (a === 'file' ? !filed : !answer.actions.includes(a)))
  return { group, actions, ok: group && actions }
}

module.exports = { createCases, caseOf, meets, MAX_CASES, MAX_BYTES, CASE_VERSION }
