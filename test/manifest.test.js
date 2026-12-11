'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const T = { timeout: 5000 }
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'))

test('the manifest: id, services, the cli, the app-scope page, the skill', T, () => {
  assert.equal(manifest.id, 'bronos.secretary')
  assert.deepEqual(manifest.services, { uses: { 'inbox-feed': 2, jira: 1, calendar: 1 }, collects: ['inbox-feed'], provides: { 'inbox-annotate': 1, 'inbox-placement': 1, autopilot: 1 } })
  const cli = manifest.contributes.cli[0]
  assert.equal(cli.name, 'secretary')
  assert.equal(cli.stdin, true)
  assert.equal(cli.stdinDash, true)
  assert.deepEqual(manifest.contributes.settings.page.scopes, ['app'])
  // The app fields are the playbooks folder and the read rule's switch (off by default); the sessions' two project
  // fields are per project (core's form). The provider, the policy and the instructions stay on the page, written by
  // its handler only.
  assert.deepEqual(Object.keys(manifest.contributes.settings.app.properties), ['playbooksFolder', 'readToRest'])
  assert.equal(manifest.contributes.settings.app.properties.readToRest.default, false)
  assert.deepEqual(Object.keys(manifest.contributes.settings.project.properties), ['sessionsHere', 'maxRunning'])
  assert.equal(manifest.contributes.settings.project.properties.sessionsHere.default, false)
  assert.ok(!JSON.stringify(manifest.contributes.settings).includes('"pattern"'), 'no regex in a schema')
  assert.ok(fs.existsSync(path.join(root, manifest.contributes.settings.page.entry)))
  for (const s of manifest.contributes.skills) assert.ok(fs.existsSync(path.join(root, s.dir, 'SKILL.md')), s.dir)
  assert.ok(fs.existsSync(path.join(root, manifest.main)))
})

test('the page never gets the API key back', T, () => {
  const host = fs.readFileSync(path.join(root, 'dist', 'lib', 'plugin.js'), 'utf8')
  // Per server: a flag and the origin from readKey, never the key itself.
  assert.match(host, /keySet = k !== null\n\s*keyServer = k && typeof k\.origin === 'string' \? k\.origin : null/)
  assert.doesNotMatch(host, /keySet = .*k\.key|keyServer = .*k\.key/)
})

test('exec is argv only: no shell anywhere', T, () => {
  // Recursive: the Autopilot ports live in dist/lib/autopilot/, and the rule holds there too.
  const files = fs.readdirSync(path.join(root, 'dist', 'lib'), { recursive: true }).filter((f) => f.endsWith('.js'))
  assert.ok(files.includes(path.join('autopilot', 'frame.js')))
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, 'dist', 'lib', f), 'utf8')
    assert.doesNotMatch(src, /child_process|['"]sh['"]|['"]-c['"]|bash/, f)
  }
})

test('the marketplace preview: a regular still PNG, 1280x800, at most 512 KiB', T, () => {
  const p = path.join(root, 'preview.png')
  assert.ok(fs.lstatSync(p).isFile(), 'a regular file, not a symlink')
  const b = fs.readFileSync(p)
  assert.ok(b.length <= 512 * 1024)
  assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  assert.deepEqual([b.readUInt32BE(16), b.readUInt32BE(20)], [1280, 800])
  const types = []
  for (let pos = 8; pos < b.length; pos += 12 + b.readUInt32BE(pos)) types.push(b.toString('ascii', pos + 4, pos + 8))
  assert.ok(!types.includes('acTL'), 'not animated')
})
