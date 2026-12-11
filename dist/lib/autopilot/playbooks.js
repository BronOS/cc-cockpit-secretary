'use strict'
// The playbooks a Secretary Autopilot session runs, read from one folder: the app setting `playbooksFolder` (default
// ~/.config/cc-cockpit-autopilot, Autopilot's own global folder, so its playbooks carry over), with
// `playbooks/<name>.md` and the person's standing instructions in `base.md`. One folder, one level: Autopilot's
// project level is gone (a project that needs its own playbook names a different one in its instructions).
//
// Built from Autopilot (cc-cockpit-autopilot 0.5.0, MIT, same author): rules.js `parsePlaybook`, `expandFolder`,
// `levelFolder` (the global branch), `readBase` and the playbook reads of `loadFolder`; schema.js's caps,
// `PLAYBOOK_NAME`, the limits' ranges and defaults, the session model and effort lists and `hasAllowedActions`
// (copied as they are); manage.js `listPlaybooks` and `playbookPath`'s belt. Read only: Secretary never writes a
// playbook (the person edits the files, or asks Claude to).
//
// What changed, and why:
// - A link is refused (no session): `playbooks/`, a playbook and `base.md` are opened with O_NOFOLLOW and checked
//   by fstat on that descriptor. Autopilot's loader followed links (only its writer refused them); a session reads
//   the file while nobody watches, so a link swapped in to point at another file must not become its instructions.
//   The folder itself may be a link: it is the person's own setting, as in Autopilot.
// - The front matter is read: `model`, `effort`, `perDay`, `cooldownMinutes` (in Autopilot these were the rule's,
//   and Secretary has no rules). A bad value makes the playbook unusable, never a wider default. `mode` is
//   ignored with a warning: it is chosen on Secretary's page, since any tab's file tools can edit a playbook. Any
//   other key is ignored with a warning, as in Autopilot.
// - A base.md that is there but cannot be used opens no session (as Autopilot), and a playbook in act mode must
//   have its "Allowed actions" list (as Autopilot's loader).
// Every function here answers `{ problem }` rather than throwing: a session that cannot read its files does not start.

const path = require('node:path')
const nodeFs = require('node:fs')

const DEFAULT_FOLDER = '~/.config/cc-cockpit-autopilot'
const PLAYBOOKS_DIR = 'playbooks'
const BASE_FILE = 'base.md'
// A playbook is passed to Claude as one argument with the frame and the item (ctx.sessions.open): 64 KiB, and the
// base.md 16 KiB, so both, the frame and the item stay under the argument limit (Autopilot's caps).
const MAX_PLAYBOOK_BYTES = 64 * 1024
const MAX_BASE_BYTES = 16 * 1024
// The Playbooks card lists at most this many (Autopilot's MAX_RULES: as many as rules could name).
const MAX_LIST = 200
// A playbook name becomes `playbooks/<name>.md`: no dot, no slash, no backslash, so no `..` and no path outside the
// folder can be named.
const PLAYBOOK_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
// The session's model and effort: Claude Code's aliases from core's session options (the app checks them again).
// Absent: the person's default. Not fable: the costliest model runs only with the person's approval, never in a
// session nobody watches, so a playbook naming it is refused (not run on a cheaper one: the file says otherwise).
const MODEL_LIST = Object.freeze(['haiku', 'sonnet', 'opus'])
const EFFORT_LIST = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
// A session playbook's limits (Autopilot's session-rule ranges and defaults): `cooldownMinutes: 0` is no cooldown.
const LIMITS = Object.freeze({
  perDay: Object.freeze({ min: 1, max: 100, default: 10 }),
  cooldownMinutes: Object.freeze({ min: 0, max: 1440, default: 30 }),
})
const LIMIT_DEFAULTS = Object.freeze({ perDay: LIMITS.perDay.default, cooldownMinutes: LIMITS.cooldownMinutes.default })
const MODES = Object.freeze(['investigate', 'act'])
const ALLOWED_ACTIONS = 'Allowed actions'
const FRONT_KEYS = Object.freeze(['model', 'effort', 'perDay', 'cooldownMinutes'])

const kib = (n) => `${n / 1024} KiB`
const quote = (s, max) => JSON.stringify(String(s).slice(0, max))
const errText = (e) => (e && e.code === 'ENOENT' ? 'not found' : e && e.code === 'ELOOP' ? 'a symbolic link' : String((e && e.message) || e).slice(0, 200))
/** The text without a leading byte order mark (an editor on another system may write one). */
const noBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

const HEADING = /^#{1,6}[ \t]/
const ALLOWED_HEADING = /^#{1,6}[ \t]+allowed actions[ \t]*:?[ \t]*#*[ \t]*$/i
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+\S/
/**
 * Does a playbook body have an "Allowed actions" section: a Markdown heading of that name (any level,
 * any case) with at least one list item under it before the next heading? Act mode needs one: the frame lets the
 * session do only what is listed there, so a playbook without the list is one the person has not finished, never
 * run in act mode. A list item and not any text, so a stub's comment or a sentence about the list is not a list.
 * Line by line with fixed patterns (none from the person), linear in the body's length.
 */
function hasAllowedActions(body) {
  let inside = false
  for (const line of String(body == null ? '' : body).split('\n')) {
    if (HEADING.test(line)) {
      inside = ALLOWED_HEADING.test(line)
      continue
    }
    if (inside && LIST_ITEM.test(line)) return true
  }
  return false
}

/** A folder setting as a path: `~` is the home folder; anything else must already be absolute (checked by folderOf). */
function expandFolder(value, home) {
  const v = String(value).trim()
  if (v === '~') return path.resolve(home)
  if (v.startsWith('~/')) return path.resolve(home, v.slice(2))
  return path.resolve(v)
}

/**
 * The playbooks folder from the app setting `playbooksFolder`: `{ folder, problem }`. Absent is the default folder,
 * empty is "no playbooks" (the person cleared it on purpose), and a relative path is a problem, since an app setting
 * has no project to be relative to.
 */
function folderOf(raw, home) {
  if (raw === undefined || raw === null) return { folder: expandFolder(DEFAULT_FOLDER, home), problem: null }
  const v = typeof raw === 'string' ? raw.trim() : ''
  if (!v) return { folder: null, problem: null }
  if (v !== '~' && !v.startsWith('~/') && !path.isAbsolute(v)) return { folder: null, problem: `the playbooks folder ${quote(v, 80)} must be an absolute path or start with ~` }
  return { folder: expandFolder(v, home), problem: null }
}

/** `<folder>/playbooks/<name>.md` for a checked name, or null (a name from anywhere is never joined unchecked). */
function playbookPath(folder, name) {
  if (typeof name !== 'string' || !PLAYBOOK_NAME.test(name)) return null
  const dir = path.join(folder, PLAYBOOKS_DIR)
  const file = path.join(dir, `${name}.md`)
  // The belt to the pattern: the file is directly in playbooks/.
  return path.dirname(file) === dir ? file : null
}

/**
 * A file's text without following a link: opened O_NOFOLLOW (a link at the name is ELOOP), then fstat on that
 * descriptor (a FIFO or a folder is not a file; the size is the one opened, not a name looked up again).
 */
async function readNoFollow(fsp, file, max) {
  const fh = await fsp.open(file, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW)
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw new Error('not a file')
    if (st.size > max) throw new Error(`over ${kib(max)}`)
    const text = await fh.readFile({ encoding: 'utf8' })
    // A file that grew between the fstat and the read is still capped.
    if (Buffer.byteLength(text, 'utf8') > max) throw new Error(`over ${kib(max)}`)
    return { text, size: st.size }
  } finally {
    await fh.close().catch(() => {})
  }
}

/** `playbooks/` must be a real folder, not a link to one (lstat on the name). Resolves a problem line or null. */
async function dirProblem(fsp, folder) {
  try {
    const st = await fsp.lstat(path.join(folder, PLAYBOOKS_DIR))
    if (st.isSymbolicLink()) return `${PLAYBOOKS_DIR}/ is a symbolic link`
    if (!st.isDirectory()) return `${PLAYBOOKS_DIR} is not a folder`
    return null
  } catch (e) {
    return `${PLAYBOOKS_DIR}/: ${errText(e)}`
  }
}

/**
 * A playbook file: the Markdown the session follows, after an optional front matter block (`---` lines, at most
 * 2000 characters, `key: value` per line). `{ body, model, effort, limits, warnings, problem }`; `problem` is set
 * when a known key has a bad value, and then the playbook is not used.
 */
function parsePlaybook(src) {
  const warnings = []
  const problems = []
  const out = { model: null, effort: null, limits: { ...LIMIT_DEFAULTS } }
  let body = noBom(String(src)).replace(/\r\n/g, '\n')
  const fm = /^---\n([\s\S]{0,2000}?)\n---(?:\n|$)/.exec(body)
  if (fm) {
    body = body.slice(fm[0].length)
    const seen = new Set()
    for (const line of fm[1].split('\n')) {
      if (!line.trim()) continue
      const at = line.indexOf(':')
      const key = at < 0 ? line.trim() : line.slice(0, at).trim()
      const value = at < 0 ? '' : line.slice(at + 1).trim()
      if (key === 'mode') {
        warnings.push("mode in a playbook is ignored: choose Investigate or Act for it on Secretary's page")
        continue
      }
      if (!FRONT_KEYS.includes(key)) {
        warnings.push(`unknown front matter key ${quote(key, 40)} ignored`)
        continue
      }
      if (seen.has(key)) {
        problems.push(`${key} is set twice`)
        continue
      }
      seen.add(key)
      if (key === 'model') {
        if (MODEL_LIST.includes(value)) out.model = value
        else problems.push(`model must be one of ${MODEL_LIST.join(', ')} (or left out for your default)`)
      } else if (key === 'effort') {
        if (EFFORT_LIST.includes(value)) out.effort = value
        else problems.push(`effort must be one of ${EFFORT_LIST.join(', ')} (or left out for your default)`)
      } else {
        const { min, max } = LIMITS[key]
        const n = /^\d{1,5}$/.test(value) ? Number(value) : NaN
        if (Number.isInteger(n) && n >= min && n <= max) out.limits[key] = n
        else problems.push(`${key} must be a whole number from ${min} to ${max}`)
      }
    }
  }
  return { body: body.trim(), ...out, warnings, problem: problems.length ? problems.join('; ') : null }
}

/**
 * The folder's base.md: `{ base, problem }`. `base` is `{ text, size }` or null (no file, or an empty one); `problem`
 * a line when a file is there but cannot be used (over the cap, a link, not a file, unreadable). A broken base.md is
 * not dropped quietly: no session opens while it is a problem, since the person's instructions may be the very
 * limits they rely on.
 */
async function readBase(fsp, folder) {
  try {
    const { text, size } = await readNoFollow(fsp, path.join(folder, BASE_FILE), MAX_BASE_BYTES)
    const t = noBom(text).replace(/\r\n?/g, '\n').trim()
    return { base: t ? { text: t, size } : null, problem: null }
  } catch (e) {
    if (e && e.code === 'ENOENT') return { base: null, problem: null }
    return { base: null, problem: `${BASE_FILE}: ${errText(e)}` }
  }
}

/**
 * One playbook by name: `{ ok: true, name, body, model, effort, limits, warnings }` or `{ ok: false, problem }` (a bad
 * name, `playbooks/` a link, the file missing, a link, over 64 KiB, empty, or a bad front matter value).
 */
async function readPlaybook(fsp, folder, name) {
  const file = playbookPath(folder, name)
  if (!file) return { ok: false, problem: 'a playbook name is 1-64 letters, digits, "_" or "-", starting with a letter or digit (no dot, no slash)' }
  const label = `${PLAYBOOKS_DIR}/${name}.md`
  const dir = await dirProblem(fsp, folder)
  if (dir) return { ok: false, problem: dir }
  let src
  try {
    src = (await readNoFollow(fsp, file, MAX_PLAYBOOK_BYTES)).text
  } catch (e) {
    return { ok: false, problem: `${label}: ${errText(e)}` }
  }
  const pb = parsePlaybook(src)
  if (pb.problem) return { ok: false, problem: `${label}: ${pb.problem}` }
  if (!pb.body) return { ok: false, problem: `${label}: empty` }
  return { ok: true, name, body: pb.body, model: pb.model, effort: pb.effort, limits: pb.limits, warnings: pb.warnings.map((w) => `${label}: ${w}`) }
}

/**
 * Everything a session start needs from the folder, or why it cannot start: `{ ok: true, playbook, base }` (`base`
 * the base.md text, '' when there is none) or `{ ok: false, problem }`. `mode` is the playbook's mode from the page;
 * act mode needs the playbook's "Allowed actions" list. `folder` null (no folder set) is a problem too.
 */
async function loadForSession(fsp, folder, name, mode) {
  if (!folder) return { ok: false, problem: 'no playbooks folder is set' }
  if (!MODES.includes(mode)) return { ok: false, problem: `playbook ${quote(name, 64)} has no mode set on Secretary's page` }
  const b = await readBase(fsp, folder)
  if (b.problem) return { ok: false, problem: `${b.problem}; no session opens until it is fixed` }
  const pb = await readPlaybook(fsp, folder, name)
  if (!pb.ok) return pb
  if (mode === 'act' && !hasAllowedActions(pb.body)) {
    return { ok: false, problem: `mode "act" needs an "${ALLOWED_ACTIONS}" section in ${PLAYBOOKS_DIR}/${name}.md (a heading "## ${ALLOWED_ACTIONS}" with the actions listed under it as a Markdown list): the session may do only what is listed there` }
  }
  return { ok: true, playbook: pb, base: b.base ? b.base.text : '' }
}

/**
 * The playbooks in the folder for the Playbooks card: `[{ name, size, link?, invalid? }]`, sorted, at most 200. A file
 * whose name cannot be used (`a.b.md`) or a link is listed (so the person sees why it never runs) but never read.
 * `playbooks/` a link or missing: an empty list.
 */
async function listPlaybooks(fsp, folder) {
  if (!folder || (await dirProblem(fsp, folder))) return []
  const dir = path.join(folder, PLAYBOOKS_DIR)
  let names
  try {
    names = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const d of names) {
    if (!d.name.endsWith('.md') || d.name.startsWith('.')) continue
    if (out.length >= MAX_LIST) break
    const name = d.name.slice(0, -3)
    const row = { name, size: 0 }
    if (!PLAYBOOK_NAME.test(name)) row.invalid = true
    if (d.isSymbolicLink()) row.link = true
    else if (!d.isFile()) continue
    else row.size = await fsp.lstat(path.join(dir, d.name)).then((st) => st.size, () => 0)
    out.push(row)
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

module.exports = {
  DEFAULT_FOLDER,
  PLAYBOOKS_DIR,
  BASE_FILE,
  MAX_PLAYBOOK_BYTES,
  MAX_BASE_BYTES,
  MAX_LIST,
  PLAYBOOK_NAME,
  MODEL_LIST,
  EFFORT_LIST,
  LIMITS,
  LIMIT_DEFAULTS,
  MODES,
  ALLOWED_ACTIONS,
  hasAllowedActions,
  expandFolder,
  folderOf,
  playbookPath,
  parsePlaybook,
  readBase,
  readPlaybook,
  loadForSession,
  listPlaybooks,
}
