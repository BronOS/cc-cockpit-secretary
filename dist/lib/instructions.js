'use strict'
// The instructions: Markdown in the person's words, one global text plus an optional per-project text. Code reads
// only two lists out of them; the model reads the whole text as written.
//
// - Sections are the lines that start with "# " (one hash and a space). Text before the first heading is a
//   section with no title. Titles are compared case-insensitively.
// - `# Groups`: one line per group, `- <id> [(special)]: <what belongs there>`; ids `^[a-z][a-z0-9-]{0,31}$`, 1 to
//   20, unique; at most one special group (filed items: collapsed in Inbox, every row there has Undo), and with a
//   special group at least one other (the answer's `keep`, where an item goes when filing is not allowed). An
//   indented line continues the line above it; blank lines are fine; any other line is an error with its number.
// - `# Autopilot`: `- <name>: <when to start that playbook>`, names `^[a-z][a-z0-9-]{0,39}$`, at most 20, unique.
//   A name with no playbook file is not an error here: the playbooks are read when a session starts.
// - The merge (global, then the project): the project's `# Groups` replaces the global one whole (as a project's
//   Inbox rules do); `# Autopilot` entries are merged by name, the project's winning; every other section of the
//   project comes after the global text under `# This project`. The model is given the merged text, and the
//   verdict cache's basis hashes it, so an edit at either level re-judges what it changes.
// - At most 16 KB (UTF-8) a level. `validate` is the one check before any save (the page and `ccc`).
// - A fresh install has no text stored: DEFAULT_TEXT is in force and shown in the editor until the first Save.

const MAX_BYTES = 16 * 1024
const MAX_GROUPS = 20
const MAX_PLAYBOOKS = 20
const GROUP_ID = /^[a-z][a-z0-9-]{0,31}$/
/** A list line: `- <name>[ (special)]: <text>`; a group's name may have spaces (`- Needs reply: …`). */
const ITEM_LINE = /^[-*] +([^:()]+?)( +\(special\))? *: *(.*)$/
/** A group's id: its name in lower case, spaces as `-` ("Needs reply" → `needs-reply`). */
const slugOf = (name) => name.trim().toLowerCase().replace(/\s+/g, '-')
const PLAYBOOK = /^[a-z][a-z0-9-]{0,39}$/
const THIS_PROJECT = '# This project'

const DEFAULT_TEXT = `# Groups
- Now: Needs me now. Someone waits on me today, something is broken, or a person asks me something directly.
- Today: I must act today, not this minute.
- FYI: Worth reading, nothing to do, and anything that would be noise but mentions me (an @-mention, or my name in the text).
- Rest: Everything else.
- Filed (special): Not mine or already handled: automatic notices about work that is not mine, newsletters, promotions.

# What may be marked read
- Everything in filed.
- Never file or mark read anything that mentions me (an @-mention, or my name in the text): put it in fyi instead.

# Working hours
- 9:00-18:00, Monday to Friday. Outside them only incidents are "now".

# Autopilot
`

/** The text split into sections: `{ title (null before the first heading), key (lower case), head, lines: { text, n } }`. */
function sectionsOf(text) {
  const out = []
  let cur = { title: null, key: '', head: null, lines: [] }
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  lines.forEach((line, i) => {
    if (/^# \S/.test(line)) {
      out.push(cur)
      const title = line.slice(2).trim()
      cur = { title, key: title.toLowerCase(), head: line, lines: [] }
    } else cur.lines.push({ text: line, n: i + 1 })
  })
  out.push(cur)
  return out
}

/**
 * The list items of one section: `- <word> [(special)]: <text>` with indented continuation lines. Returns
 * `{ items: { word, special, text, n }[], errors: string[] }`.
 */
function listOf(section) {
  const items = []
  const errors = []
  for (const { text, n } of section.lines) {
    if (!text.trim()) continue
    if (/^\s+\S/.test(text) && items.length) {
      items[items.length - 1].text += ` ${text.trim()}`
      continue
    }
    const m = ITEM_LINE.exec(text)
    if (!m) {
      errors.push(`line ${n} in "# ${section.title}" is not "- name: text"`)
      continue
    }
    items.push({ word: m[1].trim(), special: !!m[2], text: m[3].trim(), n })
  }
  return { items, errors }
}

/**
 * One level's text read: `{ ok, errors, groups: { id, special, text }[] | null, autopilot: { name, text }[] | null }`;
 * `null` when the text has no such section (a project then takes the global one).
 */
function parse(text) {
  const errors = []
  if (typeof text !== 'string') return { ok: false, errors: ['the instructions are not text'], groups: null, autopilot: null }
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) errors.push(`the text is over ${MAX_BYTES / 1024} KB`)
  const sections = sectionsOf(text)
  const gs = sections.filter((s) => s.key === 'groups')
  const as = sections.filter((s) => s.key === 'autopilot')
  if (gs.length > 1) errors.push('"# Groups" is there twice')
  if (as.length > 1) errors.push('"# Autopilot" is there twice')
  let groups = null
  if (gs.length) {
    const { items, errors: e } = listOf(gs[0])
    errors.push(...e)
    groups = []
    const seen = new Set()
    for (const it of items) {
      const id = slugOf(it.word)
      if (!GROUP_ID.test(id)) errors.push(`line ${it.n}: "${it.word.slice(0, 40)}" is not a group name (letters a-z, digits, spaces and -, starting with a letter, at most 32)`)
      else if (seen.has(id)) errors.push(`line ${it.n}: the group "${it.word}" is there twice`)
      else {
        seen.add(id)
        groups.push({ id, name: it.word, special: it.special, text: it.text })
      }
    }
    if (groups.length === 0 && !e.length) errors.push('"# Groups" lists no group')
    if (groups.length > MAX_GROUPS) errors.push(`more than ${MAX_GROUPS} groups`)
    const special = groups.filter((g) => g.special)
    if (special.length > 1) errors.push('more than one group is (special)')
    if (special.length === 1 && groups.length === 1) errors.push('the (special) group needs at least one other group')
    // The first group is the one nothing is done in (a row placed there is never marked read): a filed item is placed
    // in its keep group, so a special group listed first would never hold that rule back.
    else if (groups.length > 1 && groups[0].special) errors.push('the (special) group cannot be the first: list it after the others')
  }
  let autopilot = null
  if (as.length) {
    const { items, errors: e } = listOf(as[0])
    errors.push(...e)
    autopilot = []
    const seen = new Set()
    for (const it of items) {
      if (it.special) errors.push(`line ${it.n}: "(special)" belongs to groups only`)
      else if (!PLAYBOOK.test(it.word)) errors.push(`line ${it.n}: "${it.word.slice(0, 40)}" is not a playbook name (a-z, 0-9 and -, starting with a letter, at most 40)`)
      else if (seen.has(it.word)) errors.push(`line ${it.n}: the playbook "${it.word}" is there twice`)
      else {
        seen.add(it.word)
        autopilot.push({ name: it.word, text: it.text })
      }
    }
    if (autopilot.length > MAX_PLAYBOOKS) errors.push(`more than ${MAX_PLAYBOOKS} playbooks`)
  }
  return { ok: errors.length === 0, errors, groups, autopilot }
}

const renderSection = (s) => [...(s.head !== null ? [s.head] : []), ...s.lines.map((l) => l.text)].join('\n')
/**
 * The Groups list as the model reads it: each group line under its id (`- FYI: …` → `- fyi: …`), the id the answer's
 * `group` must be (the schema's enum). The prompt was trialed with ids there, and the frame says "one group id from
 * the instructions' Groups list"; the person's own names are what Inbox shows.
 */
const renderGroups = (s) =>
  [
    ...(s.head !== null ? [s.head] : []),
    ...s.lines.map((l) => {
      const m = ITEM_LINE.exec(l.text)
      return m && GROUP_ID.test(slugOf(m[1])) ? `- ${slugOf(m[1])}${m[2] ? ' (special)' : ''}: ${m[3]}` : l.text
    }),
  ].join('\n')
const renderAutopilot = (list) => ['# Autopilot', ...list.map((a) => `- ${a.name}: ${a.text}`)].join('\n')

/**
 * The text in force for a project and its lists: `{ ok, errors, text, groups, special, autopilot }`. `global` and
 * `project` are the stored texts (`project` '' or null: none). `special` is the special group's id or null.
 */
function merge(global, project) {
  const g = parse(global)
  const p = project ? parse(project) : { ok: true, errors: [], groups: null, autopilot: null }
  const errors = [...g.errors.map((e) => `all projects: ${e}`), ...p.errors.map((e) => `this project: ${e}`)]
  const groups = p.groups || g.groups || []
  if (!errors.length && groups.length === 0) errors.push('no "# Groups" list is in force for this project')
  const byName = new Map()
  for (const a of g.autopilot || []) byName.set(a.name, a)
  for (const a of p.autopilot || []) byName.set(a.name, a)
  const autopilot = [...byName.values()]
  // The text: the global sections in their order, with Groups and Autopilot replaced by what is in force; then the
  // project's other sections under one heading.
  const parts = []
  let wroteAutopilot = false
  for (const s of sectionsOf(global)) {
    if (s.key === 'groups' && p.groups) parts.push(renderGroups(sectionsOf(project).find((x) => x.key === 'groups')))
    else if (s.key === 'groups') parts.push(renderGroups(s))
    else if (s.key === 'autopilot') {
      parts.push(renderAutopilot(autopilot))
      wroteAutopilot = true
    } else parts.push(renderSection(s))
  }
  if (p.groups && !g.groups) parts.push(renderGroups(sectionsOf(project).find((x) => x.key === 'groups')))
  if (!wroteAutopilot && autopilot.length) parts.push(renderAutopilot(autopilot))
  if (project) {
    const rest = sectionsOf(project).filter((s) => s.key !== 'groups' && s.key !== 'autopilot')
    const body = rest.map(renderSection).join('\n').trim()
    if (body) parts.push(`${THIS_PROJECT}\n${body}`)
  }
  const special = groups.find((x) => x.special)
  return {
    ok: errors.length === 0,
    errors,
    text: parts.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    groups: groups.map((x) => ({ ...x })),
    special: special ? special.id : null,
    autopilot,
  }
}

/**
 * The check before a save of one level: `{ ok, errors }`. The level's own lists must read, and the text in force
 * after the save (with the other level as stored) must have groups; a global text must also read on its own.
 */
function validate(text, level, other) {
  const own = parse(text)
  if (!own.ok) return { ok: false, errors: own.errors }
  const m = level === 'project' ? merge(other, text) : merge(text, other)
  if (!m.ok) return { ok: false, errors: m.errors }
  // The global text is the whole text of every project with none of its own: it must read alone too (saved from a
  // project with its own Groups, a global text with none passed, and every other project then judged nothing).
  if (level === 'global' && other && other.trim()) {
    const alone = merge(text, '')
    if (!alone.ok) return { ok: false, errors: alone.errors.map((e) => `without this project's text (as other projects use it): ${e}`) }
  }
  return { ok: true, errors: [] }
}

/**
 * The group "Already read items always go to Rest" places read items in: the one named Rest, in any case (its id is
 * `rest`: ids are the names in lower case), and never the special group (filed). Null when there is none: the setting
 * then does nothing and says so. By its name, not by its place in the list: the groups are free text.
 */
function restGroupOf(effective) {
  const g = effective && Array.isArray(effective.groups) ? effective.groups.find((x) => x.id === 'rest' && !x.special) : null
  return g ? g.id : null
}

/** A group's display name: its id with the first letter upper case and dashes as spaces ("needs-reply" → "Needs reply"). */
const groupName = (id) => (id.charAt(0).toUpperCase() + id.slice(1)).replace(/-/g, ' ')

module.exports = { DEFAULT_TEXT, MAX_BYTES, MAX_GROUPS, GROUP_ID, PLAYBOOK, slugOf, parse, merge, validate, sectionsOf, groupName, restGroupOf }
