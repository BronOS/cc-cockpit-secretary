'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const fs = require('node:fs')
const path = require('node:path')
const { schemaOf, checkAnswer, CAPS } = require('../dist/lib/answer')

const o = { groups: ['now', 'today', 'fyi', 'filed'], special: 'filed', keys: [], actions: ['markRead'], round: 1 }

test('the schema lists only types and enums, in generation order, and leaves out what has nothing to offer', T, () => {
  const s = schemaOf(o)
  assert.equal(s.additionalProperties, false)
  assert.deepEqual(Object.keys(s.properties), ['group', 'keep', 'score', 'actions', 'summary', 'reason', 'due_text'])
  assert.deepEqual(s.required, Object.keys(s.properties))
  assert.deepEqual(s.properties.keep.enum, ['now', 'today', 'fyi'])
  assert.deepEqual(s.properties.actions.items.enum, ['markRead'])
  const bare = schemaOf({ groups: ['a', 'b'], special: null, keys: [], actions: [], round: 1 })
  assert.deepEqual(Object.keys(bare.properties), ['group', 'score', 'summary', 'reason', 'due_text'])
  const withKeys = schemaOf({ ...o, keys: ['CP-1'] })
  assert.equal(Object.keys(withKeys.properties)[0], 'lookup')
  assert.ok(!('lookup' in schemaOf({ ...o, keys: ['CP-1'], round: 2 }).properties))
  // No length or count limits are sent: code checks them.
  assert.doesNotMatch(JSON.stringify(s), /maxLength|maxItems|minimum|maximum/)
})

test('the recorded answers of the real Claude CLI and the local server pass', T, () => {
  const claude = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-answer.json'), 'utf8'))
  const c = checkAnswer(claude.structured_output, { groups: ['now', 'today', 'fyi', 'rest', 'filed'], special: 'filed', keys: [], actions: ['markRead'], round: 1 })
  assert.equal(c.ok, true)
  assert.equal(c.answer.group, 'filed')
  assert.equal(c.answer.keep, 'fyi')
  assert.equal(c.answer.due, '', 'a model writing "None" means no deadline')
  const qwen = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'qwen-answer.json'), 'utf8'))
  const q = checkAnswer(qwen.choices[0].message.content, { groups: ['now', 'today', 'fyi', 'rest', 'filed'], special: 'filed', keys: [], actions: ['markRead', 'archive'], round: 1 })
  assert.equal(q.ok, true, JSON.stringify(q))
})

test('what is invalid and what is only cut', T, () => {
  const good = { group: 'now', keep: 'now', score: 80, actions: ['markRead'], summary: 'x', reason: 'y', due_text: 'Friday' }
  assert.equal(checkAnswer('nope', o).why, 'json')
  assert.equal(checkAnswer('[1]', o).why, 'shape')
  assert.equal(checkAnswer({ ...good, group: 'later' }, o).why, 'group')
  assert.equal(checkAnswer({ ...good, score: 7.5 }, o).why, 'score')
  assert.equal(checkAnswer({ ...good, score: '7' }, o).why, 'score')
  assert.equal(checkAnswer({ ...good, group: 'filed', keep: 'filed' }, o).why, 'keep')
  assert.equal(checkAnswer('```json\n' + JSON.stringify(good) + '\n```', o).ok, true, 'a code fence is forgiven')
  const r = checkAnswer({ ...good, score: 400, actions: ['markRead', 'deleteAll', 'markRead'], summary: 's'.repeat(500), reason: 'r'.repeat(500), due_text: 'd'.repeat(500), keep: 'bogus' }, o)
  assert.equal(r.ok, true)
  assert.equal(r.answer.score, 100)
  assert.deepEqual(r.answer.actions, ['markRead'])
  assert.equal(r.dropped.actions > 0, true)
  assert.ok(r.answer.summary.length <= CAPS.summary)
  assert.ok(r.answer.why.length <= CAPS.why)
  assert.ok(r.answer.due.length <= CAPS.due)
  assert.equal(r.answer.keep, 'now', 'a bad keep falls back to the group when it is not the special one')
  for (const none of ['None', 'n/a', 'none.', 'N/A']) assert.equal(checkAnswer({ ...good, due_text: none }, o).answer.due, '')
})
