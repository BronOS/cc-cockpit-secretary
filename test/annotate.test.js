'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { labelsOf, annotationOf, UNUSABLE } = require('../dist/lib/annotate')

const v = (o = {}) => ({ group: 'now', keep: 'now', actions: [], summary: 'Sum', ...o })

test('the label order and the cut at 5', T, () => {
  assert.deepEqual(labelsOf(null, 'pending', 'filed'), ['sec:pending'])
  assert.deepEqual(labelsOf(v(), 'judged', 'filed'), ['sec:now'])
  assert.deepEqual(labelsOf(v({ group: 'filed', keep: 'fyi', actions: ['a', 'b', 'c', 'd'] }), 'stale', 'filed'), ['sec:fyi', 'sec:stale', 'sec:would-file', 'sec:would-a', 'sec:would-b'])
  // An action id too long for a 40-character label gets none.
  assert.deepEqual(labelsOf(v({ actions: ['autopilot:a-playbook-name-much-too-long', 'markRead'] }), 'judged', null), ['sec:now', 'sec:would-markRead'])
  assert.ok(labelsOf(v({ actions: ['x'.repeat(29)] }), 'judged', null).every((l) => l.length <= 40))
})

test('the annotation: summary as line; failed is pending with the fixed note', T, () => {
  assert.deepEqual(annotationOf('mail', 'a', 'r', v(), 'judged', null), { source: 'mail', id: 'a', rev: 'r', labels: ['sec:now'], line: 'Sum' })
  assert.deepEqual(annotationOf('mail', 'a', 'r', null, 'pending', null), { source: 'mail', id: 'a', rev: 'r', labels: ['sec:pending'] })
  assert.deepEqual(annotationOf('mail', 'a', 'r', null, 'failed', null), { source: 'mail', id: 'a', rev: 'r', labels: ['sec:pending'], line: UNUSABLE })
})
