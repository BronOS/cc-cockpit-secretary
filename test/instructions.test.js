'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const { DEFAULT_TEXT, parse, merge, validate, groupName, MAX_BYTES } = require('../dist/lib/instructions')

test('the default text reads: five groups, filed special, no playbooks', T, () => {
  const p = parse(DEFAULT_TEXT)
  assert.equal(p.ok, true, p.errors.join('; '))
  assert.deepEqual(p.groups.map((g) => g.id), ['now', 'today', 'fyi', 'rest', 'filed'])
  assert.equal(p.groups.find((g) => g.special).id, 'filed')
  assert.deepEqual(p.autopilot, [])
  // Every "never" rule names a group: where the item goes instead, or the lowest it may go.
  for (const l of DEFAULT_TEXT.split('\n').filter((x) => /^- Never /.test(x))) assert.match(l, /: (put it in (now|today|fyi|rest) instead|never lower than (now|today|fyi|rest))\.$/, l)
  assert.match(DEFAULT_TEXT, /mentions me \(an @-mention, or my name in the text\)/)
})

test('errors name the line', T, () => {
  const r = parse('# Groups\n- now: a\nnot a list line\n- Bad Id: b\n- now: dup\n- x (special): c\n- y (special): d')
  assert.equal(r.ok, false)
  const all = r.errors.join('\n')
  assert.match(all, /line 3/)
  assert.match(all, /line 4/)
  assert.match(all, /now/)
  assert.match(all, /special/)
})

test('a special group needs another group; continuation lines join', T, () => {
  assert.equal(parse('# Groups\n- filed (special): x').ok, false)
  const p = parse('# Groups\n- now: first\n  and more\n- filed (special): x')
  assert.equal(p.groups[0].text, 'first and more')
})

test('merge: the project groups replace whole, playbooks merge by name, other sections under This project', T, () => {
  const g = '# Groups\n- a: x\n- b: y\n\n# Autopilot\n- deploy: when a deploy is asked\n- review: reviews\n\n# Notes\nglobal'
  const p = '# Groups\n- c: z\n\n# Autopilot\n- review: project reviews\n\n# Notes\nlocal'
  const m = merge(g, p)
  assert.equal(m.ok, true, m.errors.join('; '))
  assert.deepEqual(m.groups.map((x) => x.id), ['c'])
  assert.deepEqual(m.autopilot.map((x) => [x.name, x.text]), [['deploy', 'when a deploy is asked'], ['review', 'project reviews']])
  assert.match(m.text, /# This project/)
  assert.ok(m.text.indexOf('global') < m.text.indexOf('local'))
  assert.equal(merge(g, '').text.includes('# This project'), false)
})

test('validate checks a level merged with the other', T, () => {
  assert.equal(validate('# Notes\nonly notes', 'project', DEFAULT_TEXT).ok, true)
  assert.equal(validate('# Notes\nno groups anywhere', 'global', '').ok, false)
  assert.equal(groupName('needs-reply'), 'Needs reply')
  assert.equal(MAX_BYTES, 16384)
})
