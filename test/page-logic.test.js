'use strict'
// The settings page's pure parts (settings/logic.js): what the page decides, without a browser.
const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../settings/logic.js')

test('refillModel: the first state and the page\'s own Save refill the model fields, a key\'s reply does not', () => {
  assert.equal(P.refillModel({ first: true, op: 'state', ownSave: false }), true)
  assert.equal(P.refillModel({ first: false, op: 'saved', ownSave: true }), true)
  // Set key / Clear key answer with op 'saved' too: a URL typed but not saved must survive them.
  assert.equal(P.refillModel({ first: false, op: 'saved', ownSave: false }), false)
  assert.equal(P.refillModel({ first: false, op: 'state', ownSave: true }), false)
  assert.equal(P.refillModel({ first: false, op: 'test', ownSave: false }), false)
})

test('testText: an error reply says so (Test is re-enabled for every reply)', () => {
  assert.equal(P.testText({ op: 'test', error: 'boom' }), 'Test failed: boom')
  assert.equal(P.testText({ op: 'test' }), 'Test failed: no answer.')
  assert.equal(P.testText({ test: { health: { state: 'down', reason: 'connection refused' } } }), 'Not ready: connection refused')
  assert.equal(P.testText({ test: { health: { state: 'ready' } } }), 'Ready.')
  assert.equal(P.testText({ test: { health: { state: 'ready' }, judge: { ok: true, group: 'fyi', summary: 'Lunch.' }, ms: 900 } }), 'Works (0.9 s): put a sample lunch invitation in "fyi": Lunch.')
  assert.equal(P.testText({ test: { health: { state: 'ready' }, judge: { ok: false, why: 'not JSON' } } }), 'Reachable, but the answer was not usable (not JSON).')
})
