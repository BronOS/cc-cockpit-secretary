'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { offerOf, isPlaybookAction } = require('../dist/lib/offer')

test('the item actions without open and done, then one per playbook', T, () => {
  const item = { actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }, { id: 'done', label: 'Done' }, { id: 'markRead', label: 'again' }] }
  const o = offerOf(item, { autopilot: [{ name: 'deploy', text: 'x' }] })
  assert.deepEqual(o, [{ id: 'markRead', label: 'Mark read' }, { id: 'autopilot:deploy', label: 'start the playbook "deploy"' }])
  assert.ok(isPlaybookAction('autopilot:deploy'))
  assert.ok(!isPlaybookAction('markRead'))
  assert.deepEqual(offerOf({}, null), [])
})

test('at most 28', T, () => {
  const o = offerOf({ actions: Array.from({ length: 8 }, (_, i) => ({ id: `a${i}` })) }, { autopilot: Array.from({ length: 30 }, (_, i) => ({ name: `p${i}` })) })
  assert.equal(o.length, 28)
})
