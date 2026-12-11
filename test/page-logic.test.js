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

test('sendsToText: follows the provider on screen, and the backend\'s answer only for the saved Other URL', () => {
  const saved = { provider: 'other', url: 'http://127.0.0.1:8000/v1' }
  assert.equal(P.sendsToText({ selected: 'claude', saved, describe: { sendsTo: null }, url: saved.url }), 'Your items are sent to Anthropic.')
  assert.equal(P.sendsToText({ selected: 'other', saved, describe: { sendsTo: null }, url: ' http://127.0.0.1:8000/v1 ' }), 'Your items stay on this computer.')
  assert.equal(P.sendsToText({ selected: 'other', saved: { provider: 'other', url: 'https://openrouter.ai/api/v1' }, describe: { sendsTo: 'openrouter.ai' }, url: 'https://openrouter.ai/api/v1' }), 'Your items are sent to openrouter.ai.')
  // A URL typed but not saved, or Other picked while Claude is saved: the page cannot know yet.
  assert.equal(P.sendsToText({ selected: 'other', saved, describe: { sendsTo: null }, url: 'https://api.openai.com/v1' }), 'Save to see where your items go.')
  assert.equal(P.sendsToText({ selected: 'other', saved: { provider: 'claude', url: saved.url }, describe: { sendsTo: 'Anthropic' }, url: saved.url }), 'Save to see where your items go.')
  assert.equal(P.sendsToText({ selected: undefined, saved, describe: {}, url: '' }), '')
})

test('errorTarget: each op\'s error beside its control, the poll\'s at the top', () => {
  assert.equal(P.errorTarget('state'), 'error')
  assert.equal(P.errorTarget('saved'), 'modelResult')
  assert.equal(P.errorTarget('savedPolicy'), 'policyResult')
  assert.equal(P.errorTarget('test'), 'testResult')
  assert.equal(P.errorTarget('recheck'), 'corrResult')
  assert.equal(P.errorTarget('openCase'), 'corrResult')
  assert.equal(P.errorTarget('savedIns'), 'insResult')
  assert.equal(P.errorTarget('toString'), 'error')
  assert.equal(P.errorTarget(undefined), 'error')
})

test('dataKey: the same data gives the same key, a change a new one', () => {
  const a = [{ pluginId: 'bronos.gmail', label: 'Mail', act: true, sessions: false }]
  assert.equal(P.dataKey(a), P.dataKey(JSON.parse(JSON.stringify(a))))
  assert.notEqual(P.dataKey(a), P.dataKey([{ ...a[0], act: false }]))
  assert.equal(P.dataKey(undefined), P.dataKey(null))
})

test('insSync: text saved elsewhere replaces an untouched box, and is flagged over an edited one', () => {
  assert.equal(P.insSync({ saved: 'a', shown: 'a', edited: false }), 'same')
  assert.equal(P.insSync({ saved: 'a', shown: 'a', edited: true }), 'same')
  assert.equal(P.insSync({ saved: 'b', shown: 'a', edited: false }), 'redraw')
  assert.equal(P.insSync({ saved: 'b', shown: 'a', edited: true }), 'stale')
})
