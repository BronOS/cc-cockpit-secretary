'use strict'
// autopilot/playbooks.js on a temp folder: one level, the front matter (model, effort, limits; mode ignored), the size
// and link refusals (a link at playbooks/, a playbook or base.md opens no session), act mode's "Allowed actions",
// the folder setting, the list for the Playbooks card.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const PB = require('../dist/lib/autopilot/playbooks')

const T = { timeout: 10000 }
const fsp = fs.promises

/** A temp playbooks folder: `files` maps names under it (`playbooks/x.md`, `base.md`) to text. */
function folder(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-playbooks-'))
  fs.mkdirSync(path.join(dir, 'playbooks'))
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text)
  return dir
}
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true })

test('folderOf: absent is the default, empty is none, relative is a problem, ~ is home', T, () => {
  assert.deepEqual(PB.folderOf(undefined, '/home/ann'), { folder: '/home/ann/.config/cc-cockpit-autopilot', problem: null })
  assert.deepEqual(PB.folderOf('  ', '/home/ann'), { folder: null, problem: null })
  assert.deepEqual(PB.folderOf('~/pb', '/home/ann'), { folder: '/home/ann/pb', problem: null })
  assert.deepEqual(PB.folderOf('/srv/pb', '/home/ann'), { folder: '/srv/pb', problem: null })
  assert.match(PB.folderOf('pb', '/home/ann').problem, /must be an absolute path or start with ~/)
  assert.equal(PB.folderOf(7, '/home/ann').folder, null)
})

test('a playbook: body, front matter model, effort and limits; mode and unknown keys warned and ignored', T, async () => {
  const dir = folder({ 'playbooks/night-incident.md': '---\nmodel: sonnet\neffort: high\nperDay: 3\ncooldownMinutes: 0\nmode: act\ncolour: red\n---\n# Look\nCheck the incident.\n' })
  try {
    const pb = await PB.readPlaybook(fsp, dir, 'night-incident')
    assert.equal(pb.ok, true)
    assert.equal(pb.body, '# Look\nCheck the incident.')
    assert.deepEqual([pb.model, pb.effort, pb.limits], ['sonnet', 'high', { perDay: 3, cooldownMinutes: 0 }])
    assert.equal(pb.warnings.length, 2)
    assert.match(pb.warnings[0], /mode in a playbook is ignored/)
    assert.match(pb.warnings[1], /unknown front matter key "colour" ignored/)
    // No front matter: the defaults, 10 a day and 30 min, the person's own model and effort.
    fs.writeFileSync(path.join(dir, 'playbooks/plain.md'), '# Plain\nDo it.')
    const plain = await PB.readPlaybook(fsp, dir, 'plain')
    assert.deepEqual([plain.model, plain.effort, plain.limits], [null, null, { perDay: 10, cooldownMinutes: 30 }])
  } finally {
    rm(dir)
  }
})

test('a bad front matter value makes the playbook unusable, never a wider default', T, async () => {
  const dir = folder()
  try {
    for (const [fm, why] of [['perDay: 0', /perDay must be a whole number from 1 to 100/], ['perDay: 500', /perDay/], ['perDay: 2.5', /perDay/], ['cooldownMinutes: -1', /cooldownMinutes/], ['model: gpt', /model must be one of/], ['model: fable', /model must be one of haiku, sonnet, opus /], ['effort: extreme', /effort must be one of/], ['perDay: 3\nperDay: 50', /perDay is set twice/]]) {
      fs.writeFileSync(path.join(dir, 'playbooks/p.md'), `---\n${fm}\n---\nbody`)
      const r = await PB.readPlaybook(fsp, dir, 'p')
      assert.equal(r.ok, false, fm)
      assert.match(r.problem, why)
    }
  } finally {
    rm(dir)
  }
})

test('refused: a bad name, missing, empty, over 64 KiB, a link, playbooks/ a link; never read through a link', T, async () => {
  const dir = folder({ 'playbooks/ok.md': 'body', 'secret.md': 'NOT A PLAYBOOK', 'playbooks/empty.md': '---\nmodel: haiku\n---\n  \n' })
  const other = folder({ 'playbooks/ok.md': 'other body' })
  try {
    for (const name of ['../secret', 'a.b', '', 'x/y', '.hidden', 'a'.repeat(65), null]) {
      const r = await PB.readPlaybook(fsp, dir, name)
      assert.equal(r.ok, false, String(name))
      assert.match(r.problem, /a playbook name is/)
    }
    assert.match((await PB.readPlaybook(fsp, dir, 'nope')).problem, /playbooks\/nope\.md: not found/)
    assert.match((await PB.readPlaybook(fsp, dir, 'empty')).problem, /empty/)
    fs.writeFileSync(path.join(dir, 'playbooks/big.md'), 'x'.repeat(PB.MAX_PLAYBOOK_BYTES + 1))
    assert.match((await PB.readPlaybook(fsp, dir, 'big')).problem, /over 64 KiB/)
    fs.symlinkSync(path.join(dir, 'secret.md'), path.join(dir, 'playbooks/linked.md'))
    const linked = await PB.readPlaybook(fsp, dir, 'linked')
    assert.equal(linked.ok, false)
    assert.match(linked.problem, /a symbolic link/)
    assert.ok(!JSON.stringify(linked).includes('NOT A PLAYBOOK'))
    fs.mkdirSync(path.join(dir, 'playbooks/dir.md'))
    assert.equal((await PB.readPlaybook(fsp, dir, 'dir')).ok, false, 'a folder is not a file')
    // playbooks/ itself a link to another folder: refused, though the file there is fine.
    const viaLink = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-playbooks-'))
    fs.symlinkSync(path.join(other, 'playbooks'), path.join(viaLink, 'playbooks'))
    try {
      assert.match((await PB.readPlaybook(fsp, viaLink, 'ok')).problem, /playbooks\/ is a symbolic link/)
      assert.deepEqual(await PB.listPlaybooks(fsp, viaLink), [])
    } finally {
      rm(viaLink)
    }
    // The folder itself may be a link: it is the person's own setting.
    const alias = path.join(os.tmpdir(), `sec-playbooks-alias-${process.pid}-${Date.now()}`)
    fs.symlinkSync(other, alias)
    try {
      assert.equal((await PB.readPlaybook(fsp, alias, 'ok')).body, 'other body')
    } finally {
      fs.unlinkSync(alias)
    }
  } finally {
    rm(dir)
    rm(other)
  }
})

test('base.md: none is fine, a link, a folder or over 16 KiB is a problem and opens no session', T, async () => {
  const dir = folder({ 'playbooks/p.md': 'Do it.', 'elsewhere.md': 'secret' })
  try {
    assert.deepEqual(await PB.readBase(fsp, dir), { base: null, problem: null })
    assert.deepEqual(await PB.loadForSession(fsp, dir, 'p', 'investigate'), { ok: true, playbook: await PB.readPlaybook(fsp, dir, 'p'), base: '' })
    fs.writeFileSync(path.join(dir, 'base.md'), '  Report in English.\r\n')
    assert.equal((await PB.loadForSession(fsp, dir, 'p', 'investigate')).base, 'Report in English.')
    fs.writeFileSync(path.join(dir, 'base.md'), 'x'.repeat(PB.MAX_BASE_BYTES + 1))
    const big = await PB.loadForSession(fsp, dir, 'p', 'investigate')
    assert.deepEqual([big.ok, big.problem], [false, 'base.md: over 16 KiB; no session opens until it is fixed'])
    fs.unlinkSync(path.join(dir, 'base.md'))
    fs.symlinkSync(path.join(dir, 'elsewhere.md'), path.join(dir, 'base.md'))
    const link = await PB.loadForSession(fsp, dir, 'p', 'investigate')
    assert.equal(link.ok, false)
    assert.match(link.problem, /base\.md: a symbolic link/)
    fs.unlinkSync(path.join(dir, 'base.md'))
    fs.mkdirSync(path.join(dir, 'base.md'))
    assert.match((await PB.loadForSession(fsp, dir, 'p', 'investigate')).problem, /base\.md: not a file/)
  } finally {
    rm(dir)
  }
})

test('loadForSession: the mode comes from the page; act needs the "Allowed actions" list; no folder, no session', T, async () => {
  const dir = folder({ 'playbooks/inv.md': '# Check\nLook only.', 'playbooks/act.md': '# Fix\n\n## Allowed actions\n\n- Append a line to the ticket.' })
  try {
    assert.equal((await PB.loadForSession(fsp, dir, 'inv', 'investigate')).ok, true)
    assert.match((await PB.loadForSession(fsp, dir, 'inv', 'act')).problem, /mode "act" needs an "Allowed actions" section in playbooks\/inv\.md/)
    assert.equal((await PB.loadForSession(fsp, dir, 'act', 'act')).ok, true)
    for (const mode of [undefined, '', 'bypass']) assert.match((await PB.loadForSession(fsp, dir, 'inv', mode)).problem, /has no mode set on Secretary's page/)
    assert.match((await PB.loadForSession(fsp, null, 'inv', 'investigate')).problem, /no playbooks folder is set/)
    // hasAllowedActions is Autopilot's: a heading of that name with a list item under it, nothing less.
    assert.equal(PB.hasAllowedActions('## Allowed actions\nNone yet.'), false)
    assert.equal(PB.hasAllowedActions('### allowed actions:\n1. One'), true)
    assert.equal(PB.hasAllowedActions('## Allowed actions\n## Next\n- x'), false)
  } finally {
    rm(dir)
  }
})

test('the list for the Playbooks card: sorted, a link and an unusable name shown, other files left out', T, async () => {
  const dir = folder({ 'playbooks/b.md': 'b', 'playbooks/a.md': 'aa', 'playbooks/x.y.md': 'z', 'playbooks/notes.txt': 'n', 'playbooks/.hidden.md': 'h', 'outside.md': 'o' })
  try {
    fs.symlinkSync(path.join(dir, 'outside.md'), path.join(dir, 'playbooks/l.md'))
    assert.deepEqual(await PB.listPlaybooks(fsp, dir), [{ name: 'a', size: 2 }, { name: 'b', size: 1 }, { name: 'l', size: 0, link: true }, { name: 'x.y', size: 1, invalid: true }])
    assert.deepEqual(await PB.listPlaybooks(fsp, path.join(dir, 'nope')), [])
    assert.deepEqual(await PB.listPlaybooks(fsp, null), [])
  } finally {
    rm(dir)
  }
})
