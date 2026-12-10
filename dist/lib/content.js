'use strict'
// FeedContent as Secretary takes it from a source's `content(id)`. Based on bronos.fm's dist/lib/content.js
// (cc-cockpit-fm 0.1.2, MIT, same author). The source is another plugin, so its answer is untrusted: the caps are
// checked again here, whatever the source promised.
//
// - The rev must be exactly the rev Secretary queued; anything else is "no content" and the item is tried later.
// - Text: control characters dropped (newlines and tabs kept), each part at most 10,000 characters (the
//   contract's cap; a source may cut lower), at most 200 parts, at most 50,000 characters in all: the oldest parts
//   dropped whole, never the first (the item's opening) and never the newest. Raw strings are sliced before any
//   regex runs on them.
// - Forwarded parts (Gmail's `'forwarded'` feature): a part `{ from?, time, text, forwarded: true }` right after the
//   message that holds the forward. A message and the forwards after it are one unit when the oldest are dropped,
//   so a forward never stays without the message that sent it ("FYI, see below") nor goes on alone.
// - Pictures are not shown to the model in this version (the local model is text-only): only their number is kept,
//   so the prompt can say "2 pictures not shown".
// - Nothing to read (`parts: []`, or parts with no text left) is an answer, not a failure: `ok` with no parts, and
//   the item is judged from its title and preview. Only `null` means "not now" and is retried.

const { cutAt, isObj, own } = require('./util')

const CONTENT_CAPS = Object.freeze({ text: 50000, part: 10000, from: 120, parts: 200, images: 64 })

/** Text with CRLF folded and control characters (but newline and tab) dropped, at most 10,000 characters. */
function cleanText(v) {
  if (typeof v !== 'string') return null
  // Twice the cap before the regexes: CRLF folding and dropped characters only shorten it.
  return cutAt(v.slice(0, CONTENT_CAPS.part * 2).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g, '').trim(), CONTENT_CAPS.part)
}

/** A one-line name cut to `max`, or null. */
function nameOf(v, max) {
  if (typeof v !== 'string') return null
  const one = v.slice(0, max * 4).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
  if (!one) return null
  return cutAt(one, max)
}

/** A rev the way Inbox's feed check reads it (`line(v, CAPS.rev)` in feed.js), so it compares with the queued one. */
function revOf(v) {
  if (typeof v !== 'string') return null
  const one = v.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
  if (!one) return null
  return one.length > 100 ? `${one.slice(0, 99)}…` : one
}

const posTime = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

function partOf(raw) {
  if (!isObj(raw)) return null
  const text = cleanText(own(raw, 'text'))
  if (!text) return null
  const out = { text }
  const from = nameOf(own(raw, 'from'), CONTENT_CAPS.from)
  if (from) out.from = from
  const time = posTime(own(raw, 'time'))
  if (time !== undefined) out.time = time
  if (own(raw, 'self') === true) out.self = true
  if (own(raw, 'forwarded') === true) out.forwarded = true
  return out
}

/**
 * Units: a message with the forwarded parts right after it. A forwarded part with no message before it (the
 * source's first part) is its own unit.
 */
function unitsOf(parts) {
  const units = []
  for (const p of parts) {
    if (p.forwarded && units.length) units[units.length - 1].push(p)
    else units.push([p])
  }
  return units
}

const unitLen = (u) => u.reduce((n, p) => n + p.text.length, 0)

/**
 * Keep the total text at most `cap`: drop the oldest units but the first and the newest. A unit can exceed the
 * per-part cap (a message plus its forward), so the first and the newest may together be over `cap`: they are
 * kept anyway, and the prompt's budget cut (prompt.js) shortens what is still too long.
 */
function capParts(parts, cap) {
  const units = unitsOf(parts)
  let total = units.reduce((n, u) => n + unitLen(u), 0)
  let dropped = 0
  while (units.length > 2 && total > cap) {
    const u = units.splice(1, 1)[0]
    total -= unitLen(u)
    dropped += u.length
  }
  return { parts: units.flat(), dropped }
}

/**
 * `content(id)`'s answer checked against the queued `rev`: `{ ok: true, parts, pictures, dropped }` (`parts` may
 * be empty: nothing to read; `dropped`: parts left out for the 50,000 cap) or `{ ok: false, why }` with `why` one
 * of `null` (the source said null), `shape`, `rev`. Never throws.
 */
function contentOf(raw, rev) {
  if (raw === null || raw === undefined) return { ok: false, why: 'null' }
  if (!isObj(raw)) return { ok: false, why: 'shape' }
  if (revOf(own(raw, 'rev')) !== rev) return { ok: false, why: 'rev' }
  const list = own(raw, 'parts')
  if (!Array.isArray(list)) return { ok: false, why: 'shape' }
  // Bound the work on a hostile huge array: the first part and the newest ones are what the cut keeps.
  const picked = list.length > CONTENT_CAPS.parts ? [list[0], ...list.slice(list.length - CONTENT_CAPS.parts + 1)] : list
  const checked = []
  for (const p of picked) {
    const part = partOf(p)
    if (part) checked.push(part)
  }
  const { parts, dropped } = capParts(checked, CONTENT_CAPS.text)
  const images = own(raw, 'images')
  const pictures = Array.isArray(images) ? Math.min(images.length, CONTENT_CAPS.images) : 0
  return { ok: true, parts, pictures, dropped: dropped + Math.max(0, list.length - picked.length) }
}

module.exports = { CONTENT_CAPS, contentOf, capParts, unitsOf, revOf }
