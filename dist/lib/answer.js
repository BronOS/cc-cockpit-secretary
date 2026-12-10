'use strict'
// The model's answer: the JSON schema sent with each request and the check of what comes back.
//
// The schema carries types and enums only (Splash refuses keywords it cannot enforce, and every length and count is
// checked here anyway, whatever the server did). Fields in generation order, the decision first, so an answer cut
// short still carries it: `lookup`, `group`, `keep`, `score`, `actions`, `summary`, `reason`, `due_text`.
//
// - `lookup` (keys the item names, round 1 only) is left out when there is nothing to look up, and in round 2.
// - `keep`: the group the item goes to when filing is not allowed or not run; only with a special group in force.
// - `actions` is left out when nothing is offered.
// Checked here: `group` must be a group in force and `score` an integer, or the answer is invalid (retried by the
// engine); everything else is cut or dropped, never invalid: `lookup` at most 3 and only keys offered, `score`
// clamped 0-100, `actions` at most 4 and only offered ones, `summary` at 200, `reason` (the row's `why`) at 160,
// `due_text` at 80, each one plain line. A `keep` that is missing or names the special group is read as the
// first non-special group when `group` is not the special one (then it is never used), and is invalid when it is.

const { isObj, own, oneLine } = require('./util')

const CAPS = Object.freeze({ lookup: 3, actions: 4, summary: 200, why: 160, due: 80 })
// What a model writes in `due_text` for "no deadline" (haiku answered "None" when asked for "" in a real probe).
const NO_DUE = new Set(['none', 'n/a', 'na', 'null', 'no', 'no deadline', 'no due date', '-', '—', 'nil', 'nothing', 'not specified'])

/**
 * The schema for one request. `o`: `groups` (ids in force), `special` (id or null), `keys` (lookup keys the item
 * names; [] for none), `actions` (offered ids), `round` (1 or 2).
 */
function schemaOf(o) {
  const props = {}
  const required = []
  const add = (k, v) => {
    props[k] = v
    required.push(k)
  }
  if (o.round !== 2 && o.keys && o.keys.length) add('lookup', { type: 'array', items: { enum: [...o.keys] } })
  add('group', { enum: [...o.groups] })
  if (o.special) add('keep', { enum: o.groups.filter((g) => g !== o.special) })
  add('score', { type: 'integer' })
  if (o.actions && o.actions.length) add('actions', { type: 'array', items: { enum: [...o.actions] } })
  add('summary', { type: 'string' })
  add('reason', { type: 'string' })
  add('due_text', { type: 'string' })
  return { type: 'object', additionalProperties: false, required, properties: props }
}

/** A list of strings from `v`: only members of `allowed`, deduplicated, at most `max`; `dropped` counts the rest. */
function pick(v, allowed, max) {
  const out = []
  let dropped = 0
  if (!Array.isArray(v)) return { out, dropped: v === undefined ? 0 : 1 }
  for (const x of v.slice(0, 64)) {
    if (typeof x === 'string' && allowed.includes(x) && !out.includes(x) && out.length < max) out.push(x)
    else dropped++
  }
  dropped += Math.max(0, v.length - 64)
  return { out, dropped }
}

/**
 * The answer `raw` (parsed JSON, or a string to parse) checked against what was sent (`o` as for `schemaOf`):
 * `{ ok: true, answer: { lookup, group, keep, score, actions, summary, why, due }, dropped }` or
 * `{ ok: false, why }` (`why` a fixed word: 'json', 'shape', 'group', 'score', 'keep'). Never throws.
 */
function checkAnswer(raw, o) {
  let v = raw
  if (typeof v === 'string') {
    // A model may wrap its JSON in a code fence even when told not to; nothing else is forgiven.
    const s = v.trim().replace(/^\`\`\`(?:json)?\s*/i, '').replace(/\s*\`\`\`$/, '')
    try {
      v = JSON.parse(s)
    } catch {
      return { ok: false, why: 'json' }
    }
  }
  if (!isObj(v)) return { ok: false, why: 'shape' }
  const group = own(v, 'group')
  if (typeof group !== 'string' || !o.groups.includes(group)) return { ok: false, why: 'group' }
  const score = own(v, 'score')
  if (typeof score !== 'number' || !Number.isInteger(score)) return { ok: false, why: 'score' }
  let keep = null
  if (o.special) {
    const k = own(v, 'keep')
    const ok = typeof k === 'string' && o.groups.includes(k) && k !== o.special
    if (ok) keep = k
    else if (group === o.special) return { ok: false, why: 'keep' }
    else keep = group
  }
  const lookup = o.round !== 2 && o.keys && o.keys.length ? pick(own(v, 'lookup'), o.keys, CAPS.lookup) : { out: [], dropped: own(v, 'lookup') === undefined || (Array.isArray(own(v, 'lookup')) && own(v, 'lookup').length === 0) ? 0 : 1 }
  const actions = pick(own(v, 'actions'), o.actions || [], CAPS.actions)
  let due = oneLine(own(v, 'due_text'), CAPS.due)
  if (NO_DUE.has(due.toLowerCase().replace(/[.!]+$/, ''))) due = ''
  return {
    ok: true,
    answer: {
      lookup: lookup.out,
      group,
      keep,
      score: Math.min(100, Math.max(0, score)),
      actions: actions.out,
      summary: oneLine(own(v, 'summary'), CAPS.summary),
      why: oneLine(own(v, 'reason'), CAPS.why),
      due,
    },
    dropped: { lookup: lookup.dropped, actions: actions.dropped },
  }
}

module.exports = { schemaOf, checkAnswer, CAPS }
