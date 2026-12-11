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
