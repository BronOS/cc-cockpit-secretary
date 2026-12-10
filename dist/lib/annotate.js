'use strict'
// The first slice's output: Secretary's verdict as an `inbox-annotate` v1 annotation, which Inbox collects. The
// person adds Inbox rules on the labels (`labels has sec:now → Now`, …), so the instructions' groups reach the
// list with no Inbox change; kept later as the fallback for an Inbox that has no placement contract.
//
// - `line`: the verdict's summary.
// - Labels, in this order, cut at 5 (Inbox keeps 5 per annotation): `sec:<group>`, the state (`sec:pending` while not
//   judged, `sec:stale` while an older verdict stands in for a new rev), `sec:would-file`, then `sec:would-<action>`.
//   Trial mode is always on in this slice, so nothing is run: a verdict for the special group shows its `keep`
//   group plus `sec:would-file`, and every action the model picked shows as `sec:would-<action>`. Inbox cuts a label
//   at 40 characters (a cut label matches no rule), so an action id too long for one gets no label; `ccc secretary
//   log` has the full list.

const PREFIX = 'sec:'
const LABEL_MAX = 40
const LABELS_MAX = 5

/**
 * The labels for an item. `v`: the verdict shown (null: none); `state`: 'pending' | 'judged' | 'stale' | 'failed';
 * `special`: the special group's id or null.
 */
function labelsOf(v, state, special) {
  if (!v) return [`${PREFIX}pending`]
  const filed = !!special && v.group === special
  const shown = filed ? v.keep || v.group : v.group
  const out = [`${PREFIX}${shown}`]
  if (state === 'stale') out.push(`${PREFIX}stale`)
  if (filed) out.push(`${PREFIX}would-file`)
  for (const a of v.actions || []) {
    const l = `${PREFIX}would-${a}`
    if (l.length <= LABEL_MAX) out.push(l)
  }
  return out.slice(0, LABELS_MAX)
}

const UNUSABLE = 'model answer unusable'

/**
 * The annotation for (source, id, rev): the verdict's summary as `line` and the labels. An item the model gave no
 * usable answer for (after the retries) stays not judged, with a fixed note as its line until a new rev or basis.
 */
function annotationOf(source, id, rev, v, state, special) {
  const a = { source, id, rev, labels: labelsOf(state === 'pending' || state === 'failed' ? null : v, state, special) }
  if (state === 'failed') a.line = UNUSABLE
  else if (v && (state === 'judged' || state === 'stale') && v.summary) a.line = v.summary
  return a
}

module.exports = { labelsOf, annotationOf, PREFIX, LABEL_MAX, LABELS_MAX, UNUSABLE }
