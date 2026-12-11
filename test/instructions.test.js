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
  const r = parse('# Groups\n- now: a\nnot a list line\n- 9 lives: b\n- now: dup\n- x (special): c\n- y (special): d')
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

test('a group is named as written before the colon; its id is the name in lower case with - for spaces', T, () => {
  const r = parse('# Groups\n- Needs reply: a\n- FYI: b\n- Filed (special): c')
  assert.equal(r.ok, true, r.errors.join())
  assert.deepEqual(r.groups.map((g) => [g.id, g.name, g.special]), [['needs-reply', 'Needs reply', false], ['fyi', 'FYI', false], ['filed', 'Filed', true]])
  assert.match(parse('# Groups\n- FYI: a\n- fyi: b').errors.join(), /line 3: the group "fyi" is there twice/)
  assert.match(parse('# Groups\n- Срочно: a\n- rest: b').errors.join(), /line 2: "Срочно" is not a group name/)
  // The default text names them as the person reads them.
  assert.deepEqual(parse(DEFAULT_TEXT).groups.map((g) => g.name), ['Now', 'Today', 'FYI', 'Rest', 'Filed'])
})

test('the model reads each group line under its id; other sections as written', T, () => {
  const m = merge('# Groups\n- Needs reply: a\n  more\n- Filed (special): c\n\n# Notes\n- Mr Smith: my manager', null)
  assert.equal(m.ok, true, m.errors.join())
  assert.match(m.text, /^# Groups\n- needs-reply: a\n {2}more\n- filed \(special\): c\n/)
  assert.match(m.text, /- Mr Smith: my manager/)
  const p = merge(DEFAULT_TEXT, '# Groups\n- Mine: x\n- Later: y')
  assert.match(p.text, /# Groups\n- mine: x\n- later: y/)
})

test('the (special) group cannot be first: the first group is where nothing is done, and a filed item shows in its keep group', T, () => {
  const p = parse('# Groups\n- Filed (special): notices\n- Now: urgent\n')
  assert.ok(p.errors.some((e) => /cannot be the first/.test(e)))
  assert.deepEqual(parse('# Groups\n- Now: urgent\n- Filed (special): notices\n').errors, [])
})

test('a global text must read on its own too: projects with no text of their own use it as it is', T, () => {
  const project = '# Groups\n- mine: what is mine\n'
  const r = validate('# Notes\nonly notes', 'global', project)
  assert.equal(r.ok, false)
  assert.match(r.errors[0], /^without this project's text \(as other projects use it\): /)
  assert.equal(validate(DEFAULT_TEXT, 'global', project).ok, true)
  assert.equal(validate(DEFAULT_TEXT + '\n# Notes\nmore', 'global', '').ok, true)
})
