'use strict'
// What the model gets to see beside the item: Jira issues the item names, other feed items naming them and, behind a
// flag until the frame's sentence for them is trialled, a calendar day and the messages the budget cut.
//
// Provenance (fail closed): a key qualifies only when the item itself names it: its title, its `jira:` labels, its
// preview or the text of its own parts. A key that only a lookup result names is never looked up, and one the model
// asks for that was not offered is dropped (the answer's enum already holds only offered ones) and counted.
//
// - Pre-fetched for round 1: the keys in the title and labels (at most 3), never the item's own issue (a Jira item is
//   that issue: its content is the item). A first-run item (one that was in the feed before the source was first seen)
//   gets the structured fields only: no description, so a backlog costs no document calls.
// - Offered for round 2 (the answer's `lookup`): keys in the preview and parts not pre-fetched, at most 10; at most one
//   extra round, then the answer stands.
// - A key's text (D6, D30): status, assignee, priority, type and summary from `issue(key)`; then the description and
//   latest comments: from `content(key)` when the key is in the Jira feed, else `document(key)` turned into plain text.
//   Documents are 6 a minute (Jira's own limit, counted here too so a call past it is never made), 5 minutes cached;
//   past the limit, on any refusal or past 8 s the text says "description unavailable", never Jira's error text. Every
//   call has a deadline inside the item's budget.
// - Other feed items naming the key (`related`): local data, no call.
// - Everything here is other people's text: the prompt fences it with its own tag under a title code writes.

const { withTimeout, realClock, isObj, own, oneLine } = require('./util')
const { contentOf } = require('./content')

const KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6})\b/g
const LABEL_RE = /^jira:([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,6})$/
const MAX_PRE = 3
const MAX_OFFER = 10
const CALL_MS = 8000
const CACHE_MS = 5 * 60000
const NEGATIVE_MS = 60000
const DOCS_PER_MINUTE = 6
const TEXT_MAX = 4000
const HTML_MAX = 200000
const RELATED_MAX = 5
const DAY_RANGE = 7
const UNAVAILABLE = 'description unavailable'

/** Keys in a text, in order, each once (upper case); the text is cut before the regex runs. */
function keysIn(text, out = [], max = Infinity) {
  for (const m of String(text || '').slice(0, 60000).matchAll(KEY_RE)) {
    if (out.length >= max) break
    if (!out.includes(m[1])) out.push(m[1])
  }
  return out
}

/** HTML to plain text in one pass, no regex over the markup: tags dropped, blocks to new lines, scripts skipped. */
function htmlText(html, max = TEXT_MAX) {
  const s = String(html || '').slice(0, HTML_MAX)
  const low = s.toLowerCase()
  let out = ''
  let i = 0
  while (i < s.length && out.length < max * 2) {
    const lt = s.indexOf('<', i)
    if (lt < 0) {
      out += s.slice(i)
      break
    }
    out += s.slice(i, lt)
    const gt = s.indexOf('>', lt)
    if (gt < 0) break
    const tag = low.slice(lt + 1, Math.min(gt, lt + 12)).replace(/^\//, '').split(/[\s/>]/)[0]
    if (tag === 'script' || tag === 'style') {
      const end = low.indexOf(`</${tag}`, gt)
      i = end < 0 ? s.length : low.indexOf('>', end) + 1 || s.length
      continue
    }
    if (/^(p|div|br|li|tr|h[1-6]|blockquote|pre|table|ul|ol|section|article)$/.test(tag)) out += '\n'
    i = gt + 1
  }
  const text = out
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
  return text.length > max ? `${text.slice(0, max)} [cut]` : text
}

/**
 * `deps`: `jira()` → `{ pluginId, handle }` or null (the project's jira provider: `issue`, `document`), `sources()`
 * (the feed store: `get(pid)`, `handle(pid)`), `related(key, source, id)` → `[{ label, title, time, group }]`,
 * `calendar()` → a handle with `day({ date })` or null, `flags` (`{ calendar, earlier }`), `clock`, `log`.
 */
function createLookups(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const flags = { calendar: false, earlier: false, ...(deps.flags || {}) }
  const cache = new Map() // key|mode -> { at, until, value }
  let docTimes = []
  const counters = { calls: 0, documents: 0, refused: 0, dropped: 0, cacheHits: 0 }

  /** The keys an item names: `pre` (title, labels) and `offer` (preview and parts), minus the item's own issue. */
  function plan(it, parts) {
    const j = deps.jira()
    const self = j && it.source === j.pluginId ? String(it.id).toUpperCase() : null
    const pre = []
    for (const l of it.item.labels || []) {
      const m = LABEL_RE.exec(l)
      if (m && !pre.includes(m[1].toUpperCase()) && pre.length < MAX_PRE) pre.push(m[1].toUpperCase())
    }
    keysIn(it.item.title, pre, MAX_PRE)
    const body = keysIn(it.item.preview)
    for (const p of parts || []) keysIn(p.text, body, MAX_OFFER * 3)
    const named = new Set([...pre, ...body])
    const offer = body.filter((k) => !pre.includes(k) && k !== self).slice(0, MAX_OFFER)
    return { pre: pre.filter((k) => k !== self), offer, named, self }
  }

  function cached(ck) {
    const c = cache.get(ck)
    if (c && c.until > clock.now()) {
      counters.cacheHits++
      return c.value
    }
    if (c) cache.delete(ck)
    return null
  }

  const put = (ck, value, ms) => {
    cache.set(ck, { until: clock.now() + ms, value })
    if (cache.size > 500) cache.delete(cache.keys().next().value)
  }

  async function call(p, what) {
    counters.calls++
    return withTimeout(p, CALL_MS, what, clock)
  }

  /** The description and latest comments, as plain text, or UNAVAILABLE. Never Jira's own error text. */
  async function longText(j, key) {
    const ck = `${key}|long`
    const hit = cached(ck)
    if (hit) return hit
    const s = deps.sources ? deps.sources() : null
    const view = s ? s.get(j.pluginId) : null
    const inFeed = view ? view.items.find((x) => x.id === key) : null
    let text = UNAVAILABLE
    try {
      if (inFeed && view.features.has('content')) {
        const raw = await call(s.handle(j.pluginId).content(key), 'jira content')
        const c = contentOf(raw, inFeed.rev)
        if (c.ok) text = oneText(c.parts)
      } else {
        const now = clock.now()
        docTimes = docTimes.filter((t) => now - t < 60000)
        if (docTimes.length >= DOCS_PER_MINUTE) counters.refused++
        else {
          docTimes.push(now)
          counters.documents++
          const d = await call(j.handle.document(key, { maxImages: 0, maxHtmlBytes: 64 * 1024 }), 'jira document')
          if (isObj(d) && typeof own(d, 'html') === 'string') text = htmlText(d.html) || UNAVAILABLE
        }
      }
    } catch {
      counters.refused++
    }
    put(ck, text, text === UNAVAILABLE ? NEGATIVE_MS : CACHE_MS)
    return text
  }

  const oneText = (parts) => {
    const s = parts.map((p) => (p.from ? `${oneLine(p.from, 80)}: ${p.text}` : p.text)).join('\n\n')
    return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)} [cut]` : s || UNAVAILABLE
  }

  /**
   * One key's lookup `{ title, facts, text }`; `structuredOnly` leaves the description out. `facts` are the issue's
   * fields as Jira reports them (status, assignee, priority, type): they go outside the lookup fence, so a description
   * that writes "Status: Done / Assignee: Oleg (you)" stays text. `text` is people's words (summary, description,
   * comments, other items' titles), fenced.
   */
  async function issue(key, it, structuredOnly) {
    const j = deps.jira()
    const title = `Jira issue ${key}`
    if (!j) return { title, facts: ['Jira: unavailable'], text: '' }
    const ck = `${key}|facts`
    let facts = cached(ck)
    if (!facts) {
      try {
        const f = await call(j.handle.issue(key, { maxAgeMs: CACHE_MS }), 'jira issue')
        facts = isObj(f) ? f : 'unavailable'
      } catch {
        facts = 'unavailable'
      }
      put(ck, facts, facts === 'unavailable' ? NEGATIVE_MS : CACHE_MS)
    }
    const lines = []
    const fields = []
    if (facts === 'unavailable') fields.push('Jira: unavailable')
    else {
      const f = (k, max = 120) => oneLine(String(own(facts, k) || ''), max)
      // Values as Jira holds them, which people set (a display name, a status name): quoted, with no "(you)" of their
      // own, so only code's marks ("(done)", "(you)") stand outside the quotes.
      const q = (s) => `"${s.replace(/\(\s*you\s*\)/gi, '').replace(/["\u201c\u201d]/g, "'").replace(/\s+/g, ' ').trim()}"`
      fields.push(`status ${f('status') ? q(f('status')) : 'unknown'}${facts.done === true ? ' (done)' : ''}`, `assignee ${f('assignee') ? q(f('assignee')) : 'nobody'}${facts.mine === true ? ' (you)' : ''}`)
      if (f('priority')) fields.push(`priority ${q(f('priority'))}`)
      if (f('type')) fields.push(`type ${q(f('type'))}`)
      lines.push(`Summary: ${f('summary', 300)}`)
      if (!structuredOnly) lines.push('Description and latest comments:', await longText(j, key))
    }
    const rel = deps.related ? deps.related(key, it.source, it.id).slice(0, RELATED_MAX) : []
    if (rel.length) {
      lines.push('Other items naming it:')
      for (const r of rel) lines.push(`- ${oneLine(r.label, 40)}: ${oneLine(r.title, 120)}${r.group ? ` (placed in ${r.group})` : ''}`)
    }
    return { title, facts: fields, text: lines.join('\n') }
  }

  /** Round 1: the pre-fetched lookups. */
  async function prefetch(it, p, o = {}) {
    const out = []
    for (const k of p.pre) out.push(await issue(k, it, o.structuredOnly === true))
    return out
  }

  /** Ids the answer's `lookup` may name: offered keys; behind their flags, calendar days and earlier parts. */
  function offerIds(p, o = {}) {
    const ids = [...p.offer]
    if (flags.calendar && deps.calendar) for (const d of datesIn(o.text || '', o.now)) ids.push(`calendar:${d}`)
    if (flags.earlier && o.cutMiddle > 0) ids.push('earlier-parts')
    return ids.slice(0, MAX_OFFER + 4)
  }

  /** Round 2: what the model asked for, each id checked against what was offered. */
  async function asked(ids, offered, it, o = {}) {
    const out = []
    for (const id of ids) {
      if (!offered.includes(id)) {
        counters.dropped++
        log.warn('lookup: an id that was not offered was dropped')
        continue
      }
      if (id === 'earlier-parts') {
        if (o.earlier && o.earlier.length) out.push({ title: 'Earlier messages of this item', text: oneText(o.earlier) })
      } else if (id.startsWith('calendar:')) out.push(await day(id.slice(9)))
      else out.push(await issue(id, it, false))
    }
    return out
  }

  async function day(date) {
    const title = `Calendar ${date}`
    try {
      const d = await call(deps.calendar().day({ date }), 'calendar day')
      if (!isObj(d) || own(d, 'state') !== 'ok' || !Array.isArray(own(d, 'events'))) return { title, text: 'Calendar: unavailable' }
      const lines = d.events.slice(0, 10).map((e) => `- ${e.allDay ? 'all day' : `${hm(e.start)}-${hm(e.end)}`}: ${oneLine(e.title, 120)}${e.response ? ` (${oneLine(e.response, 20)})` : ''}`)
      return { title, text: lines.length ? lines.join('\n') : 'No events.' }
    } catch {
      return { title, text: 'Calendar: unavailable' }
    }
  }

  const hm = (ms) => {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  /** ISO dates (YYYY-MM-DD) the text names within ±7 days of now. */
  function datesIn(text, now) {
    const out = []
    for (const m of String(text).slice(0, 60000).matchAll(/\b(20[0-9]{2})-([01][0-9])-([0-3][0-9])\b/g)) {
      const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      if (Number.isNaN(t) || Math.abs(t - now) > (DAY_RANGE + 1) * 86400000) continue
      if (!out.includes(m[0]) && out.length < 3) out.push(m[0])
    }
    return out
  }

  /** The watch's fresh read of an issue's facts, kept as the cached ones (the watch re-judges on a change it saw). */
  function remember(key, f) {
    if (typeof key === 'string' && isObj(f)) put(`${key}|facts`, f, CACHE_MS)
  }

  return { plan, prefetch, offerIds, asked, issue, remember, counters, UNAVAILABLE }
}

module.exports = { createLookups, keysIn, htmlText, UNAVAILABLE, DOCS_PER_MINUTE, CACHE_MS }
