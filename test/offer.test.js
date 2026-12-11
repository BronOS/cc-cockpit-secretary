'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { offerOf, isPlaybookAction } = require('../dist/lib/offer')

test('markRead alone of the item actions, then one per playbook', T, () => {
  const item = { actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }, { id: 'done', label: 'Done' }, { id: 'markRead', label: 'again' }] }
  const o = offerOf(item, { autopilot: [{ name: 'deploy', text: 'x' }] })
  assert.deepEqual(o, [{ id: 'markRead', label: 'Mark read' }, { id: 'autopilot:deploy', label: 'start the playbook "deploy"' }])
  assert.ok(isPlaybookAction('autopilot:deploy'))
  assert.ok(!isPlaybookAction('markRead'))
  assert.deepEqual(offerOf({}, null), [])
})

test('never markUnread, archive or an action a source adds: a read item offers nothing but the playbooks', T, () => {
  const read = { actions: [{ id: 'open', label: 'Open' }, { id: 'markUnread', label: 'Mark unread' }, { id: 'archive', label: 'Archive' }, { id: 'snooze', label: 'Snooze' }] }
  assert.deepEqual(offerOf(read, null), [])
  assert.deepEqual(offerOf(read, { autopilot: [{ name: 'deploy' }] }).map((a) => a.id), ['autopilot:deploy'])
})

test('at most 21: markRead and 20 playbooks', T, () => {
  const o = offerOf({ actions: [{ id: 'markRead' }, ...Array.from({ length: 7 }, (_, i) => ({ id: `a${i}` }))] }, { autopilot: Array.from({ length: 30 }, (_, i) => ({ name: `p${i}` })) })
  assert.equal(o.length, 21)
  assert.equal(o[0].id, 'markRead')
})
