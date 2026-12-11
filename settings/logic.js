'use strict'
// The settings page's pure parts (index.js builds elements and handles input; the decisions are here, tested by
// test/page-logic.test.js under node). Loaded by the page as a classic script, so everything hangs off one global,
// `SecretaryPage`; under node the same object is module.exports.

;(function (root) {
  /**
   * Whether a reply refills the model fields (provider, model, effort, URL, model name, first run) from the saved
   * config. Only the first state and the answer to the page's own Save: Set key and Clear key also answer with
   * `op: 'saved'`, and refilling then threw away a URL or model name typed but not saved yet.
   */
  function refillModel({ first, op, ownSave }) {
    return first === true || (op === 'saved' && ownSave === true)
  }

  /**
   * The model fields against a new state (R7). `base` is the stored settings' version (state.configBase), `seen` the
   * one the fields were filled from, `edited` whether the person changed a field since. Save sends `seen` as its base,
   * so the host refuses a Save that would write over settings saved in another window meanwhile.
   * - 'same': nothing stored changed.
   * - 'redraw': changed elsewhere, untouched here: the fields show the stored values.
   * - 'keep': changed elsewhere, edited here: the person's values stay; their Save is refused and then shows both.
   */
  function modelSync({ base, seen, edited }) {
    if (base === seen) return 'same'
    return edited ? 'keep' : 'redraw'
  }
  /** The note over the model fields after a Save refused for settings saved elsewhere; `restored`: the person's values are back. */
  function modelStaleText(restored) {
    return restored
      ? 'Your values are back in the fields. Save model replaces the settings saved in the other window.'
      : 'Changed in another window since this page read it, so nothing was saved. The fields show the saved settings now.'
  }

  /**
   * The line beside Test for its reply. An error reply (`{ op: 'test', error }`, the backend's catch) has no `test`:
   * it gets its own line, and the page re-enables Test for every reply (it stayed disabled and "Testing…" before).
   */
  /**
   * Whether Test would try other values than the saved ones: Test uses the fields as shown, unsaved (it must not switch
   * every window's provider), so its result names that. First run reads only at a switch-on, so it does not count.
   */
  function testUnsaved(fields, saved) {
    if (!fields || !saved) return false
    if (fields.provider !== saved.provider) return true
    const t = (v) => String(v || '').trim()
    if (fields.provider === 'claude') return fields.claudeModel !== saved.claudeModel || fields.claudeEffort !== saved.claudeEffort
    return t(fields.url) !== t(saved.url) || t(fields.model) !== t(saved.model)
  }

  /**
   * Whether Test would try one server's fields as typed rather than as saved: `fields` is the row on the page, `saved`
   * the stored list (state.config.servers). A row with no saved twin (a new one) is unsaved. A name does not count
   * (Test does not use it).
   */
  function entryUnsaved(fields, saved) {
    if (!fields) return false
    const twin = Array.isArray(saved) ? saved.find((e) => e && e.id === fields.id) : null
    if (!twin) return true
    if (fields.type !== twin.type) return true
    const t = (v) => String(v || '').trim()
    if (fields.type === 'claude') return fields.claudeModel !== twin.claudeModel || fields.claudeEffort !== twin.claudeEffort
    return t(fields.url) !== t(twin.url) || t(fields.model) !== t(twin.model)
  }

  /**
   * A server's name as the host shows it when the person typed none (model.js `displayName`, run beside this copy in a
   * page test): "Claude", else the URL's host and port, else "Other server". For the name field's placeholder.
   */
  function defaultName(entry) {
    if (!entry) return ''
    if (entry.type === 'claude') return 'Claude'
    const base = baseUrl(entry.url)
    return base ? new URL(base).host : 'Other server'
  }

  /**
   * The banner over an instructions box whose saved text changed elsewhere while the person edited it. `by`: who saved
   * the newer version (versions[0].by: 'cli' is `ccc`, Claude or a script; 'page' another window's page). `refused`:
   * this page's Save or Revert was refused for it (the host's `changed: true`), so nothing was saved; otherwise a
   * poll found it first. The person's text stays in the box either way, and their next Save replaces the newer one.
   */
  function staleText(by, refused) {
    const who = by === 'cli' ? 'Changed with ccc' : 'Changed in another window'
    return refused
      ? `${who} since you opened it, so nothing was saved. The saved text is below: Save again to replace it with yours, or load it.`
      : `${who} since you opened it; the saved text is below. Save replaces it with yours.`
  }

  function testText(m, names) {
    if (m.error) return `Test failed: ${String(m.error)}`
    const t = m.test
    if (!t || !t.health) return 'Test failed: no answer.'
    if (t.health.state !== 'ready') return `Not ready: ${t.health.reason || t.health.state}`
    if (!t.judge) return 'Ready.'
    if (t.judge.ok) return `Works (${(t.ms / 1000).toFixed(1)} s): put a sample lunch invitation in "${groupName(t.judge.group, names)}": ${t.judge.summary}`
    return `Reachable, but the answer was not usable (${t.judge.why}).`
  }

  /**
   * The server's base URL and whether its host is this computer: the same rules as the host's model.js `baseUrl` and
   * `isLoopback` (a page test runs both on the same inputs), so the line below says what Save will do. Save makes the
   * URL live at once: queued items and the instructions go to that host right away, so the page must say
   * where before the click, not after it (security review S4, D10, D22).
   */
  function baseUrl(raw) {
    if (typeof raw !== 'string') return null
    let u
    try {
      u = new URL(raw.trim())
    } catch {
      return null
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    let p = u.pathname.replace(/\/+$/, '')
    if (p.endsWith('/chat/completions')) p = p.slice(0, -'/chat/completions'.length)
    return `${u.protocol}//${u.host}${p}`
  }
  function isLoopback(host) {
    const x = String(host).toLowerCase().replace(/^\[|\]$/g, '')
    if (x === 'localhost' || x === '::1' || x === '0:0:0:0:0:0:0:1') return true
    const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(x)
    return !!m && m.slice(1).every((n) => Number(n) <= 255)
  }
  /** Where item text goes for the host `describe().sendsTo` would name for this URL: null for this computer. */
  function sendsToHost(url) {
    const base = baseUrl(url)
    if (!base) return undefined
    const u = new URL(base)
    return isLoopback(u.hostname) ? null : u.host
  }

  /**
   * Why the host would refuse this URL on Save or Test, in its own words (model.js `urlProblem`, run beside this copy in
   * a page test), or null. A URL carrying a user name or password is refused so a key never sits in the saved config.
   */
  function urlProblem(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return 'enter the server URL'
    let u
    try {
      u = new URL(raw.trim())
    } catch {
      return 'the URL is not an http(s) address'
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'the URL is not an http(s) address'
    if (u.username || u.password || u.search || u.hash) return 'a URL with a user name, password, query or fragment is not saved: put the key in the API key field'
    return null
  }

  /**
   * The "Where your items go" line, for the provider selected and the URL as typed, worked out on the page as the
   * person types: Claude is Anthropic; for Other the URL's host, or this computer for a loopback one. A URL the host
   * would not take says so instead. "Computer", not "Mac": the plugin runs on any platform.
   */
  function sendsToText({ selected, url }) {
    if (selected === 'claude') return 'Your items are sent to Anthropic.'
    if (selected !== 'other') return ''
    // A URL Save and Test would refuse says why, in the host's words: it goes nowhere.
    const bad = urlProblem(url)
    if (bad) return `${cap(bad)}.`
    const host = sendsToHost(url)
    if (host === undefined) return 'Enter the server URL, starting with http:// or https://, to see where your items go.'
    return host ? `Your items are sent to ${host}.` : 'Your items stay on this computer.'
  }

  /**
   * The API key's badge and note. The host ties a key to the origin of the URL saved when it was set (`keyServer`) and
   * sends it only there (model.js `headers`); the page says so before a Test fails on it. Over plain http to another
   * machine the key is sent, and the page warns (the person's call, not a refusal). `url` is the URL as typed, `savedUrl` the saved one (Set key ties the key to the saved URL).
   * Returns `{ badge, tone: green|amber|grey, note }`.
   */
  function keyLine({ keySet, keyServer, selected, url, savedUrl }) {
    if (!keySet) return { badge: 'Not set', tone: 'grey', note: '' }
    let server = null
    try {
      server = typeof keyServer === 'string' && keyServer ? new URL(keyServer) : null
    } catch {}
    const badge = server ? `Set for ${server.host}` : 'Set'
    const base = selected === 'other' ? baseUrl(url) : null
    if (!base) return { badge, tone: 'green', note: '' }
    const here = new URL(base)
    const saved = baseUrl(savedUrl)
    const then = saved && new URL(saved).origin === here.origin ? 'Set the key again' : 'Save this URL, then set the key again'
    if (!server) return { badge, tone: 'amber', note: `This key was set before keys were tied to a server, so it is not sent. ${then}.` }
    if (server.origin !== here.origin) return { badge, tone: 'amber', note: `This key is for ${server.host}, so it is not sent to ${here.host}. ${then}.` }
    if (here.protocol === 'http:' && !isLoopback(here.hostname)) return { badge, tone: 'amber', note: 'This key is sent unencrypted over plain http to another machine: anyone on the network in between can read it. Use https if the server offers it.' }
    return { badge, tone: 'green', note: '' }
  }

  /**
   * An instructions version in the picker: its number and time, who saved it when it was not this page ("by ccc"), and
   * why an old one is still kept past the 20 newest (the last page save, or the last of its day). `title` has the whole
   * date. Words as `ccc secretary instructions versions` says them.
   */
  function versionText(v, now) {
    const by = v.by === 'cli' ? ', by ccc' : ''
    const kept = v.kept === 'page' ? ' (kept: the last page save)' : v.kept === 'day' ? ' (kept: the last of its day)' : ''
    const who = v.by === 'cli' ? 'saved by ccc' : v.by === 'page' ? 'saved on the page' : ''
    return { text: `Version ${v.n}, ${shortTime(v.at, now)}${by}${kept}`, title: fullTime(v.at) + (who ? `, ${who}` : '') }
  }

  /**
   * Where a reply's error is shown: beside the control that sent it, not at the top of the page (out of sight once the
   * person scrolled to the instructions). The top box keeps the errors of `hello` and the poll (op `state`). Model
   * Save, Set key and Clear key all answer `saved`, so they share the line beside Save.
   */
  const ERROR_TARGETS = Object.freeze({ state: 'error', saved: 'modelResult', savedPolicy: 'policyResult', test: 'testResult', recheck: 'corrResult', openCase: 'corrResult', savedIns: 'insResult' })
  function errorTarget(op) {
    return Object.prototype.hasOwnProperty.call(ERROR_TARGETS, op) ? ERROR_TARGETS[op] : 'error'
  }

  /**
   * A comparable key for what a list on the page was built from: the page rebuilds a list only when its key changed.
   * Every reply and the 10 s poll call the renderers, and rebuilding on each took the keyboard focus off a switch and
   * closed a dropdown under the pointer. Plain JSON: the state is JSON already, so key order is stable per sender.
   */
  function dataKey(data) {
    return JSON.stringify(data === undefined ? null : data)
  }

  /**
   * One level's instructions (all projects, this project) against a new state. `shown` is the saved text the page last
   * put in the box for that level, `edited` whether the person changed the box (or the level's kept draft) since.
   * Claude saves through `ccc secretary instructions set` (D2) and another window through its own page, so the saved
   * text can change while this page is open; the box used to keep the old text and Save wrote it back over the newer
   * version without a word.
   * - 'same': nothing changed.
   * - 'redraw': changed elsewhere and untouched here: show the new text.
   * - 'stale': changed elsewhere and edited here: keep the person's text, say Save would replace the other version.
   */
  function insSync({ saved, shown, edited }) {
    if (saved === shown) return 'same'
    return edited ? 'stale' : 'redraw'
  }

  /**
   * One level's page state after a new state from the host: `lv` { shown, seen, stale, refused, draft } (seen: the
   * version number sent as `base` with Save and Revert), `saved` and `top` the level's saved text and newest version
   * number now, `mine` the box's text (the level shown) or its kept draft (null: none). Returns the next `lv` plus
   * `what` (insSync's answer; 'redraw' on the level shown means the box shows `saved` now).
   * Every case leaves the person having seen the newest version, so `seen` is always `top`: the same text (a Save
   * elsewhere of identical text still makes a new version: keeping the old base refused every later Save here, review
   * 1c should 2), the new text in the box, or the new text in the changed-elsewhere banner.
   */
  function syncLevel(lv, { saved, top, mine }) {
    const edited = mine !== null && mine !== lv.shown
    const what = insSync({ saved, shown: lv.shown, edited })
    if (what === 'redraw') return { what, shown: saved, seen: top, stale: false, refused: false, draft: null }
    if (what === 'stale') return { ...lv, what, seen: top, stale: true }
    return { ...lv, what, seen: top }
  }

  /**
   * A group id as the person wrote it (`instructions.groupNames`, sent beside the ids since 0.x: "FYI", not `fyi`);
   * an id the map does not have, or no map at all (an older host), is shown as it is.
   */
  function groupName(id, names) {
    return names && typeof names === 'object' && Object.prototype.hasOwnProperty.call(names, id) && typeof names[id] === 'string' ? names[id] : String(id)
  }

  // ---- Times: a short form for a list row, the whole date on hover. English (en-GB) like every word on the page, so
  // "Mon 11:02" sits beside "Yest 18:40" in one language; the time zone is the person's own. `opts` { locale,
  // timeZone } are for the tests.
  function parts(at, opts) {
    const f = new Intl.DateTimeFormat(opts && opts.locale ? opts.locale : 'en-GB', { timeZone: opts && opts.timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const o = {}
    for (const p of f.formatToParts(new Date(at))) o[p.type] = p.value
    return { day: Date.UTC(Number(o.year), Number(o.month) - 1, Number(o.day)), hm: `${o.hour}:${o.minute}`, year: Number(o.year) }
  }
  /**
   * A list row's time: "09:02" today, "Yest 18:40", "Mon 11:02" within the week, "8 Dec" before, "8 Dec 2025" in
   * another year. The day is the person's local one (a row from 23:50 is "Yest" right after midnight).
   */
  function shortTime(at, now, opts = {}) {
    const a = parts(at, opts)
    const n = parts(now, opts)
    const days = Math.round((n.day - a.day) / 86400000)
    const fmt = (o) => new Intl.DateTimeFormat(opts.locale || 'en-GB', { timeZone: opts.timeZone, ...o }).format(new Date(at))
    if (days === 0) return a.hm
    if (days === 1) return `Yest ${a.hm}`
    if (days > 1 && days < 7) return `${fmt({ weekday: 'short' })} ${a.hm}`
    return a.year === n.year ? fmt({ day: 'numeric', month: 'short' }) : fmt({ day: 'numeric', month: 'short', year: 'numeric' })
  }
  /** The whole date and time, for a short time's hover: "Thu 10 Dec 2026, 09:02". */
  function fullTime(at, opts = {}) {
    return new Intl.DateTimeFormat(opts.locale || 'en-GB', { timeZone: opts.timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at))
  }
  /** The local day of `now`, so a list keyed by it is drawn again at midnight ("09:02" becomes "Yest 09:02"). */
  function dayOf(now, opts = {}) {
    return parts(now, opts).day
  }

  const cap = (t) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : t)
  const low = (t) => String(t).charAt(0).toLowerCase() + String(t).slice(1)
  /** A gate note's kind ("would …", "would start …", "not allowed: …", "cap reached"), as Inbox colours its chips. */
  function noteKind(text) {
    const t = String(text).toLowerCase()
    if (t.startsWith('would start ')) return 'auto'
    if (t.startsWith('would ')) return 'would'
    if (t.startsWith('not allowed')) return 'refused'
    if (t.startsWith('cap reached')) return 'cap'
    return 'plain'
  }
  // The host's action labels are a fixed set (names.js actionLabel: "Mark read", "Mark unread", "File", "Start <p>");
  // a done row says what happened in the past tense for those, and shows any other label as it is.
  const PAST = { 'Mark read': 'Marked read', 'Mark unread': 'Marked unread', File: 'Filed' }
  function doneText(label) {
    const s = String(label)
    if (PAST[s]) return PAST[s]
    if (s.startsWith('Start ')) return `Started ${s.slice(6)}`
    return s
  }

  /**
   * Recent decisions: the would-do log (`recent`: verdicts and session starts) and the done list in one list, newest
   * first. Each row: `{ at, title, why, group, acts: [{ text, kind }] }`; kind is would, auto (a session), refused, cap,
   * done, undone or plain, for its colour. Group names and action labels come from the host beside the ids; an older
   * host's ids are shown as they are.
   */
  function logRows(recent, done, ins) {
    // A filing names where it goes ("Would file to Filed"): a filing waits in its keep group ("FYI") until it is filed,
    // and a bare "Would file" beside "FYI" read as if the two disagreed (QA V1; names.js actionWords says the same).
    // `ins`: the state's instructions ({ groupNames, special }); without it a filing is a bare "Would file".
    const fileTo = ins && ins.special ? groupName(ins.special, ins.groupNames) : null
    const rows = []
    for (const r of Array.isArray(recent) ? recent : []) {
      if (!r || typeof r !== 'object') continue
      if (r.kind === 'session') {
        rows.push({ at: r.at, title: String(r.title || ''), why: String(r.note || ''), group: '', acts: [{ text: `Started ${r.playbook}`, kind: 'auto' }] })
        continue
      }
      const ids = Array.isArray(r.would) ? r.would : []
      const labels = Array.isArray(r.wouldLabels) ? r.wouldLabels : ids
      const acts = labels.map((l, i) => {
        const t = ids[i] === 'file' && fileTo ? `would file to ${fileTo}` : `would ${low(l)}`
        return { text: cap(t), kind: noteKind(t) }
      })
      for (const n of Array.isArray(r.refused) ? r.refused : []) acts.push({ text: cap(String(n)), kind: noteKind(n) })
      rows.push({ at: r.at, title: String(r.title || ''), why: typeof r.why === 'string' ? r.why : '', group: r.groupName || r.group || '', acts })
    }
    for (const r of Array.isArray(done) ? done : []) {
      if (!r || typeof r !== 'object') continue
      const t = doneText(r.actionLabel || r.action || '')
      rows.push({ at: r.at, title: String(r.title || ''), why: '', group: '', acts: [{ text: r.undone ? `${t}, undone` : t, kind: r.undone ? 'undone' : 'done' }] })
    }
    // Newest first; equal times keep their order (Array.prototype.sort is stable).
    return rows.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
  }

  /**
   * The Trial card's status line from `engine.status()` and `describe()`: `{ text, dot }`, dot ok (ready), down
   * (down or misconfigured: the reason, which says what to do) or idle (not checked yet).
   */
  function heroStatus(status, describe) {
    const label = (describe && describe.label) || 'The model'
    const m = (status && status.model) || {}
    if (m.state === 'ready') {
      const ms = status.medianMs
      return { text: typeof ms === 'number' ? `Ready. ${label} answers in ${(ms / 1000).toFixed(1)} s an item.` : `Ready. ${label}.`, dot: 'ok' }
    }
    if (m.state === 'down') return { text: `${label} does not answer${m.reason ? `: ${m.reason}` : '.'}`, dot: 'down' }
    if (m.state === 'misconfigured') return { text: `${label} cannot be used${m.reason ? `: ${m.reason}` : '.'}`, dot: 'down' }
    return { text: `${label}: not checked yet.`, dot: 'idle' }
  }
  /** The Trial card's Today line (the old Today card's counters, in one sentence), and whether Inbox asked yet. */
  function heroToday(status) {
    const s = status || {}
    const t = s.today || {}
    const n = (v) => (typeof v === 'number' ? v : 0)
    const bits = [`${n(t.placed)} sorted`, `${n(t.did)} acted on`, `${n(t.would)} it would have acted on`]
    if (n(s.pending)) bits.push(`${n(s.pending)} waiting to be read`)
    if (n(s.failed)) bits.push(`${n(s.failed)} with no usable answer`)
    return { text: `Today: ${bits.join(', ')}.`, waiting: s.collected === false }
  }
  /** The Trial card's help, for the mode in force (the stored one: a refused save snaps it back). */
  function trialHelp(trial) {
    return trial
      ? "On: Secretary sorts and summarises your Inbox but doesn't mark anything read or start sessions; each row says what it would have done. Turn it off when you trust it."
      : "Off: Secretary marks read, files and starts sessions as your instructions ask, for items that arrive after the switch, on the sources allowed below. Inbox's Undo takes an action back."
  }

  /** The Saved corrections card's head line. `when` formats a time (shortTime in the page). */
  function corrSummary(c, when) {
    if (!c) return ''
    if (!c.count) return 'None saved yet. Press Wrong? on a row in Inbox to save one.'
    const head = `${c.count} saved.`
    if (c.running) return `${head} Re-checking: ${c.running.done} of ${c.running.total}.`
    if (c.last && c.last.stale) {
      // The result is for other instructions or another model than today's (a Save in another window): say so, not
      // the old numbers as if they held.
      return `${head} Last re-check ${when(c.last.at)}: ${c.last.right} of ${c.last.counted} were right then; changed since; Re-check.`
    }
    if (c.last) {
      const flaky = c.last.flaky ? `, ${c.last.flaky} ${c.last.flaky === 1 ? 'gives' : 'give'} a different answer from run to run` : ''
      return `${head} Last re-check ${when(c.last.at)}: ${c.last.right} of ${c.last.counted} still right${flaky}.`
    }
    return `${head} Not re-checked yet.`
  }
  /**
   * A failing case's second line: where it came from and what it should be ("Mail · should be Today, not mark read").
   * `file` (the person ticked "should file") adds "filed" unless the group is the special one, which says it already.
   */
  function caseHelp(r, special) {
    const bits = [`should be ${r.expectedName || r.expected}`]
    if (r.file && r.expected !== special) bits.push('filed')
    const not = Array.isArray(r.notLabels) ? r.notLabels : Array.isArray(r.not) ? r.not : []
    if (not.length) bits.push(`not ${not.map(low).join(', ')}`)
    return `${r.source} · ${bits.join(', ')}`
  }

  const api = { refillModel, entryUnsaved, defaultName, testText, sendsToText, sendsToHost, baseUrl, isLoopback, urlProblem, keyLine, versionText, testUnsaved, staleText, syncLevel, modelSync, modelStaleText, errorTarget, dataKey, insSync, groupName, shortTime, fullTime, dayOf, logRows, heroStatus, heroToday, trialHelp, corrSummary, caseHelp, noteKind, doneText }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.SecretaryPage = api
})(typeof window !== 'undefined' ? window : globalThis)
