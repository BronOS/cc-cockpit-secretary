'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { actionLabel, actionWords } = require('../dist/lib/names')

test('action labels for the page and words for the log', T, () => {
  assert.deepEqual(['markRead', 'file', 'autopilot:night-incident', 'markUnread', 'snoozeUntil'].map(actionLabel), ['Mark read', 'File', 'Start night-incident', 'Mark unread', 'Snooze until'])
  assert.equal(actionWords('file', 'Filed'), 'file to Filed')
  assert.equal(actionWords('markRead'), 'mark read')
})
