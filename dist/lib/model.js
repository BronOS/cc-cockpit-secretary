'use strict'
// The model adapter: an ordered list of servers ("connections", 1 to 5, set on Secretary's page), tried from the top;
// Secretary uses the first that works. Each entry is Claude or Other and answers the same three calls; the engine never
// knows which one runs. The per-entry rules below are 0.1.2's single provider's, unchanged; the list is at the end.
//
// - Claude: the person's own `claude -p` on their subscription, locked down as cockpit's guest Ask is: no tools,
//   no hooks, MCP servers, plugins or CLAUDE.md (`--restricted --safe-mode --strict-mcp-config --tools ""`),
//   `--permission-prompts none` (nothing can answer a prompt), no session written per item
//   (`--no-session-persistence`), the answer as JSON to our schema (`--json-schema`). argv only; the user message
//   (the item) goes on stdin, never in argv. Model and effort only from closed lists (each becomes an argument). Every
//   flag used must be listed by `claude --help`, or nothing is spawned and the state is misconfigured: an older
//   Claude Code that ignored `--safe-mode` would run the person's hooks on mail text. The help text is kept as
//   cockpit's Ask keeps it, and read again every 10 minutes and after any run that exits non-zero (a departure from
//   "read before each spawn", which would double the processes per item). The cwd is an empty folder of our own.
//   An answer: `structured_output`, else `result` (text, parsed by answer.js). `is_error` or a subtype other than
//   `success` is an invalid answer, and two in a row mean the CLI is down (a plan limit, signed out): backoff.
// - Other: any OpenAI-compatible server. The URL includes its version path (`http://127.0.0.1:8000/v1`); code adds
//   `/chat/completions` and `/models`, and cuts a pasted `/chat/completions` back. `redirect: 'error'` (a server
//   must not send the item on to another host), the API key as a Bearer token when set, answers read up to 1 MiB.
//   Sampling by model name: a Qwen gets the measured profile (thinking off), any other only a temperature, since
//   OpenAI-style servers refuse parameters they do not know. `response_format: json_schema` is sent until a server
//   answers 400 or 422 to it; then the request is sent again without it once, and that (URL, model) is remembered
//   for this window's life (a new window pays one refused request again).
// - Health: Claude: `--help` lists every flag; Other: `GET /models` answers. Down backs off 2 s, doubling to 5 min;
//   only an answer from `judge` ends the doubling: a health check passes while the CLI is signed out or at a plan
//   limit (`--help` still runs) or while a server lists its models but fails every chat, and resetting there would
//   spawn a run every 2 s for as long as that lasts.
// - A `ctx.exec` past its `timeoutMs` resolves with `code: null` (the app kills the process group): a timeout.
// - `describe().sendsTo`: where item text goes (null for a loopback server), for the page's one plain line.
// - Keys: each Other entry has its own API key secret, tied to that entry's origin (see KEY_SECRET below): one entry's
//   key never goes to another entry's server, even one on the same origin.
//
// The list (createModel):
// - Any failure of an entry (unreachable, timeout, a refused key, any 4xx, 5xx, missing claude flags, Claude reporting
//   an error) sends the request on to the next entry at once, and the entry gets a warning state: kind, plain-words
//   reason and since. An unusable answer (not JSON, off the schema) is the item's, not the server's: returned as
//   0.1.2 returned it, no failover. A failed entry is skipped for new requests until a re-check passes, so a dead first
//   server costs one failure, not one per item.
// - Re-checks (`recheck()`, on a timer 60 s after the failure and on the plugin's minute tick): each failed entry's
//   health check (as above); when it passes the entry is used again, so an earlier entry that works again is gone
//   back to. A check that ends after a usable answer from the entry is dropped. A health check passes
//   while Claude is signed out or a server lists its models but fails every chat, so each time an entry that passed
//   one fails a real request again the interval doubles, to 10 minutes; only a usable answer from it resets it.
// - All entries failed before a request: each is tried in order, under its own backoff, as 0.1.2's one model was. A
//   failure is returned with 0.1.2's kinds and codes, so the engine and eval treat it as before (an outage keeps the
//   last result); an outage on any server the request tried wins over another server's 4xx (isOutage). Before each
//   next server the live list is read again: a server removed or changed meanwhile is never tried. A one-entry list
//   behaves exactly as 0.1.2's single model.
// - The verdict cache rests on `connectionId` (plugin.js modelKey), one for the whole list: switching between entries
//   or editing them never re-judges.
// Nothing here logs item text, an answer or a key: only fixed words and numbers.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { h, isObj, own, realClock, why } = require('./util')

const CLAUDE_MODELS = Object.freeze(['haiku', 'sonnet', 'opus'])
const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high'])
const DEFAULT_URL = 'http://127.0.0.1:8000/v1'
const DEFAULTS = Object.freeze({ provider: 'other', claudeModel: 'haiku', claudeEffort: 'low', url: DEFAULT_URL, model: '', firstRun: 'new' })
const FIRST_RUNS = Object.freeze(['new', 'unread3d', 'all'])
const MAX_SERVERS = 5
const NAME_MAX = 40
// The one entry a 0.1.2 config becomes. Until a key is set for it, its key is read from 0.1.2's two secrets
// (keyNames), so nothing moves at the migration and a downgrade still finds the key.
const MIGRATED_ID = 's0'
const ID_RE = /^[a-z][a-z0-9]{0,23}$/
// Room for any 0.1.2 model key (an origin from a URL of up to 2000 characters and a model name of up to 200): a migrated
// connectionId must read back as it was written, or a later Save would store another one and re-judge everything.
const CONNECTION_ID_MAX = 2400
const RECHECK_MS = 60000
const RECHECK_MAX_MS = 10 * 60000
const CLAUDE_BIN = 'claude'
// The fixed part of every Claude run, in order (the argv of the probe this plugin was built against).
const CLAUDE_FIXED = Object.freeze(['-p', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', '', '--permission-prompts', 'none', '--no-session-persistence', '--output-format', 'json'])
// Every flag a run uses; `claude --help` must list each one.
const CLAUDE_FLAGS = Object.freeze(['-p', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', '--permission-prompts', '--no-session-persistence', '--output-format', '--json-schema', '--system-prompt', '--model', '--effort'])
const HELP_MS = 10 * 60000
const HELP_TIMEOUT_MS = 15000
const CLAUDE_TIMEOUT_MS = 90000
const OTHER_TIMEOUT_MS = 60000
const HEALTH_TIMEOUT_MS = 5000
const MAX_ANSWER_BYTES = 1024 * 1024
const MAX_TOKENS = 800
const BACKOFF = Object.freeze({ first: 2000, max: 5 * 60000 })
const QWEN = Object.freeze({ temperature: 0.2, top_p: 0.8, top_k: 20, presence_penalty: 1.5, reasoning_effort: 'none' })
const PLAIN = Object.freeze({ temperature: 0.2 })

/** The base URL to add `/chat/completions` and `/models` to, or null when it is not an http(s) URL. */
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

/**
 * Why a URL is not saved, or null: a user name, password, query or fragment would keep a credential in the stored
 * settings and post it back to the page (the key belongs in the keychain field), and anything not http(s) is no server.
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

/** Whether a host name is this machine: 127.0.0.0/8, ::1, localhost. */
function isLoopback(host) {
  const x = String(host).toLowerCase().replace(/^\[|\]$/g, '')
  if (x === 'localhost' || x === '::1' || x === '0:0:0:0:0:0:0:1') return true
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(x)
  return !!m && m.slice(1).every((n) => Number(n) <= 255)
}

/** Whether `flag` appears in `help` as a word of its own (as cockpit's Ask checks it). */
function hasFlag(help, flag) {
  let i = help.indexOf(flag)
  while (i !== -1) {
    const before = i === 0 ? ' ' : help[i - 1]
    const after = i + flag.length >= help.length ? ' ' : help[i + flag.length]
    if (' \t\n,'.includes(before) && ' \t\n\r,='.includes(after)) return true
    i = help.indexOf(flag, i + 1)
  }
  return false
}

const missingFlags = (help, flags) => flags.filter((f) => !hasFlag(help, f))

/** The sampling profile for a model name. */
const samplingOf = (model) => (/qwen/i.test(String(model)) ? { ...QWEN } : { ...PLAIN })

const KEY_SECRET = 'apiKey'
// The origin (scheme, host, port) the key was entered for, written beside it by the page's handler only. The key is
// attached only to requests to that origin: a URL changed to another server, or another window still on the old one,
// never sends it elsewhere. A key stored before this rule has no origin and is not sent until it is entered again.
const KEY_ORIGIN = 'apiKeyOrigin'

/**
 * An entry's key secret: one value, `serverKey:<id>`, holding the key and the origin it is tied to as JSON
 * (`{ key, origin }`), written in one call: two secrets written apart could, with two Set keys racing, end as one's
 * key beside the other's origin. The entry migrated from 0.1.2 also has 0.1.2's two secrets (`legacy`), read only
 * while its own value is absent and deleted when a key is set or cleared for it.
 */
const KEY_VALUE = 'serverKey'
const keyNames = (id) => ({ value: `${KEY_VALUE}:${id}`, ...(id === MIGRATED_ID ? { legacy: { key: KEY_SECRET, origin: KEY_ORIGIN } } : {}) })

/**
 * The key stored for entry `id`: null (none), or `{ key, origin }` with either null when it cannot be used (a value
 * not ours, 0.1.2's key with no origin, or 0.1.2's pair changing while it was read: `changing`). Throws when the
 * store cannot be read.
 */
async function readKey(secrets, id) {
  if (!secrets) return null
  const n = keyNames(id)
  const raw = await secrets.get(n.value)
  if (typeof raw === 'string' && raw) {
    let v = null
    try {
      v = JSON.parse(raw)
    } catch {}
    const key = isObj(v) && typeof own(v, 'key') === 'string' && own(v, 'key') ? own(v, 'key') : null
    const origin = isObj(v) && typeof own(v, 'origin') === 'string' && own(v, 'origin') ? own(v, 'origin') : null
    return { key, origin }
  }
  if (!n.legacy) return null
  const key = await secrets.get(n.legacy.key)
  if (typeof key !== 'string' || !key) return null
  const origin = await secrets.get(n.legacy.origin)
  // 0.1.2's key read again after its origin: a write between the two reads would pair one with the other.
  if ((await secrets.get(n.legacy.key)) !== key) return { key: null, origin: null, changing: true }
  return { key, origin: typeof origin === 'string' && origin ? origin : null }
}

/** Store `key` for entry `id`, tied to `origin`, in one write; the migrated entry's 0.1.2 pair goes after it. */
async function writeKey(secrets, id, key, origin) {
  const n = keyNames(id)
  await secrets.set(n.value, JSON.stringify({ key, origin }))
  if (n.legacy) {
    await secrets.delete(n.legacy.key)
    await secrets.delete(n.legacy.origin).catch(() => {})
  }
}

/** Delete entry `id`'s key (and the migrated entry's 0.1.2 pair). */
async function clearKey(secrets, id) {
  const n = keyNames(id)
  await secrets.delete(n.value)
  if (n.legacy) {
    await secrets.delete(n.legacy.key)
    await secrets.delete(n.legacy.origin).catch(() => {})
  }
}

const str = (v, max) => typeof v === 'string' && v.length <= max

/** One entry, checked; anything off falls back to the default (as 0.1.2's single config did). */
function entryOf(raw, id) {
  const e = { id, type: DEFAULTS.provider, name: '', url: DEFAULTS.url, model: DEFAULTS.model, claudeModel: DEFAULTS.claudeModel, claudeEffort: DEFAULTS.claudeEffort }
  if (!isObj(raw)) return e
  const type = own(raw, 'type') !== undefined ? own(raw, 'type') : own(raw, 'provider')
  if (type === 'claude' || type === 'other') e.type = type
  if (str(own(raw, 'name'), 400) && own(raw, 'name').trim().length <= NAME_MAX) e.name = own(raw, 'name').trim()
  if (CLAUDE_MODELS.includes(own(raw, 'claudeModel'))) e.claudeModel = own(raw, 'claudeModel')
  if (CLAUDE_EFFORTS.includes(own(raw, 'claudeEffort'))) e.claudeEffort = own(raw, 'claudeEffort')
  if (str(own(raw, 'url'), 2000)) e.url = own(raw, 'url').trim()
  if (str(own(raw, 'model'), 200)) e.model = own(raw, 'model').trim()
  return e
}

/**
 * 0.1.2's model key for a single config: what its verdicts' basis was made from. A migrated config's connectionId is
 * this string verbatim, so the basis `h(text, connectionId, PROMPT_VERSION)` is byte-identical and nothing re-judges.
 */
function legacyKeyOf(e) {
  if (e.type === 'claude') return `claude:${e.claudeModel}:${e.claudeEffort}`
  const base = baseUrl(e.url)
  return `other:${base ? new URL(base).origin : '-'}:${e.model}`
}

/**
 * The `model` record as stored, checked: `{ connectionId, servers, firstRun }`. A 0.1.2 record (no `servers`) is read as
 * a one-entry list, `s0`, with 0.1.2's model key as its connectionId: a pure mapping, written back only by a Save
 * (each window has its own host, and all of them read it at once). No record at all reads the same way.
 */
function configOf(raw) {
  const firstRun = isObj(raw) && FIRST_RUNS.includes(own(raw, 'firstRun')) ? own(raw, 'firstRun') : DEFAULTS.firstRun
  const list = isObj(raw) ? own(raw, 'servers') : undefined
  if (Array.isArray(list)) {
    const servers = []
    for (const r of list) {
      if (servers.length >= MAX_SERVERS) break
      const id = own(r, 'id')
      if (typeof id !== 'string' || !ID_RE.test(id) || servers.some((x) => x.id === id)) continue
      servers.push(entryOf(r, id))
    }
    if (servers.length) {
      const cid = own(raw, 'connectionId')
      // Any text 0.1.2's model key could be (a model name may hold a newline): it is only ever hashed.
      const connectionId = typeof cid === 'string' && cid.length > 0 && cid.length <= CONNECTION_ID_MAX ? cid : legacyKeyOf(servers[0])
      return { connectionId, servers, firstRun }
    }
  }
  const e = entryOf(raw, MIGRATED_ID)
  if (!isObj(raw) || own(raw, 'provider') === undefined) e.type = DEFAULTS.provider
  return { connectionId: legacyKeyOf(e), servers: [e], firstRun }
}

/**
 * The record to store for a config: version 2 plus a mirror of the first entry in 0.1.2's fields, so a downgrade
 * reads the first server (0.1.2's Save rebuilds the record from those fields and drops the list).
 */
function storedOf(c) {
  const f = c.servers[0]
  return { v: 2, connectionId: c.connectionId, servers: c.servers.map((e) => ({ ...e })), firstRun: c.firstRun, provider: f.type, url: f.url, model: f.model, claudeModel: f.claudeModel, claudeEffort: f.claudeEffort }
}

/** A fresh entry id (a secret name part: `apiKey:<id>`). */
const mintId = () => `s${crypto.randomBytes(5).toString('hex')}`

/**
 * The list a Save sends, checked against the stored one: `{ servers }` or `{ error, index? }`. A known id keeps its
 * entry (its key, its warning state unless edited); any other id is ignored and a new one minted, so a page cannot
 * name another entry's secrets. Every Other entry's URL is checked as 0.1.2 checked its one URL.
 */
function serversFrom(list, stored, mint = mintId) {
  if (!Array.isArray(list) || list.length === 0) return { error: 'add at least one server' }
  if (list.length > MAX_SERVERS) return { error: `at most ${MAX_SERVERS} servers` }
  const known = new Set(stored.servers.map((e) => e.id))
  const used = new Set()
  const out = []
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    const at = (error) => ({ error: `Server ${i + 1}: ${error}`, index: i })
    if (!isObj(r)) return at('not a server')
    const type = own(r, 'type')
    if (type !== 'claude' && type !== 'other') return at('pick Claude or Other')
    const name = own(r, 'name')
    if (name !== undefined && typeof name !== 'string') return at('the name is not text')
    if (typeof name === 'string' && name.trim().length > NAME_MAX) return at(`the name is longer than ${NAME_MAX} characters`)
    if (type === 'other') {
      const bad = urlProblem(own(r, 'url'))
      if (bad) return at(bad)
      const m = own(r, 'model')
      if (m !== undefined && !str(m, 200)) return at('the model name is longer than 200 characters')
    }
    let id = own(r, 'id')
    if (typeof id !== 'string' || !known.has(id) || used.has(id)) {
      do id = mint()
      while (known.has(id) || used.has(id))
    }
    used.add(id)
    out.push(entryOf(r, id))
  }
  return { servers: out }
}

/** What makes an entry another judge to talk to: an edit of these starts its warning state over (a name does not). */
const sigOf = (e) => JSON.stringify(e.type === 'claude' ? ['claude', e.claudeModel, e.claudeEffort] : ['other', baseUrl(e.url), e.model])

/** The entry's name as shown: the person's, else "Claude", else the server's host and port. */
function displayName(e) {
  if (e.name) return e.name
  if (e.type === 'claude') return 'Claude'
  const base = baseUrl(e.url)
  return base ? new URL(base).host : 'Other server'
}

/** Where item text goes for an entry: Anthropic, the server's host, or null for a server on this computer. */
function sendsToOf(e) {
  if (e.type === 'claude') return 'Anthropic'
  const base = baseUrl(e.url)
  if (!base) return null
  const u = new URL(base)
  return isLoopback(u.hostname) ? null : u.host
}

/** The model an entry runs, in words: "sonnet, low", the model name, or "no model set". */
const labelOf = (e) => (e.type === 'claude' ? `${e.claudeModel}, ${e.claudeEffort}` : e.model ? e.model.slice(0, 60) : 'no model set')

/**
 * One entry: 0.1.2's single model, for this entry's fields. `deps`: `exec(argv, { stdin, cwd, timeoutMs })`
 * (ctx.exec), `fetch`, `secrets` (ctx.secrets: this entry's key, readKey), `clock`, `log`, `dataDir` (the
 * empty cwd for claude is made under it). An edit of the entry makes a new connection (the list's `slot`): no
 * backoff is carried from the old fields.
 */
function createConnection(c, deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  let help = null // { text, at, bin } | null
  let helpStale = false
  let isErrors = 0
  let downUntil = 0
  let downStreak = 0
  let downReason = ''
  const noSchema = new Map() // h(url, model) -> true: that server refused response_format
  const contextTokens = new Map() // h(url, model) -> the context the server reports

  function markDown(reason) {
    downReason = reason
    downUntil = clock.now() + Math.min(BACKOFF.max, BACKOFF.first * 2 ** downStreak)
    downStreak++
  }
  // A passing health check ends the wait but not the doubling; a usable answer from judge ends both.
  const markUp = () => {
    downUntil = 0
    downReason = ''
  }
  // Usable answers so far: a health check that started before one and failed after it is old news (a slow /models
  // answer), and must not put a server that just answered back into backoff.
  let answers = 0
  const answered = () => {
    markUp()
    downStreak = 0
    answers++
  }

  function cwd() {
    const dir = path.join(deps.dataDir || '.', 'claude-cwd')
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {}
    return dir
  }

  async function helpText() {
    const t = clock.now()
    if (help && !helpStale && t - help.at < HELP_MS) return help.text
    try {
      const r = await deps.exec([CLAUDE_BIN, '--help'], { cwd: cwd(), timeoutMs: HELP_TIMEOUT_MS })
      if (!r || r.code !== 0 || typeof r.stdout !== 'string') {
        help = null
        return null
      }
      help = { text: r.stdout.slice(0, 200000), at: t }
      helpStale = false
      return help.text
    } catch (e) {
      log.warn(`model: claude --help failed (${e && e.timeout ? 'timeout' : 'not runnable'})`)
      help = null
      return null
    }
  }

  async function claudeCheck() {
    const text = await helpText()
    if (text === null) return { state: 'down', kind: 'unreachable', reason: 'claude could not be run' }
    const missing = missingFlags(text, CLAUDE_FLAGS)
    if (missing.length) return { state: 'misconfigured', kind: 'setup', reason: `this claude lacks ${missing.join(' ')}; update Claude Code` }
    return { state: 'ready' }
  }

  async function claudeJudge(c, req) {
    const check = await claudeCheck()
    if (check.state === 'misconfigured') return { ok: false, kind: 'refused', reason: check.reason }
    if (check.state !== 'ready') {
      markDown(check.reason)
      return { ok: false, kind: 'down' }
    }
    const argv = [CLAUDE_BIN, ...CLAUDE_FIXED, '--json-schema', JSON.stringify(req.schema), '--system-prompt', req.system, '--model', c.claudeModel, '--effort', c.claudeEffort]
    const t0 = clock.now()
    let r
    try {
      r = await deps.exec(argv, { stdin: req.user, cwd: cwd(), timeoutMs: req.timeoutMs || CLAUDE_TIMEOUT_MS })
    } catch (e) {
      helpStale = true
      if (e && (e.timeout || /timed? ?out/i.test(why(e)))) return { ok: false, kind: 'timeout' }
      markDown('claude could not be run')
      return { ok: false, kind: 'down' }
    }
    const ms = clock.now() - t0
    if (!r || r.code !== 0) helpStale = true
    if (r && r.code === null) return { ok: false, kind: 'timeout' }
    let out = null
    try {
      out = JSON.parse(String((r && r.stdout) || '').trim())
    } catch {}
    if (!isObj(out)) {
      isErrors++
      if (isErrors >= 2) {
        markDown('claude answered nothing usable twice')
        return { ok: false, kind: 'down' }
      }
      return { ok: false, kind: 'invalid', code: r ? r.code : undefined }
    }
    if (own(out, 'is_error') === true || own(out, 'subtype') !== 'success') {
      isErrors++
      if (isErrors >= 2) {
        markDown('claude reported an error twice (a plan limit or signed out?)')
        return { ok: false, kind: 'down' }
      }
      // Claude said it could not answer (a plan limit, signed out): not this request's answer, so a re-check keeps its
      // last result (`unavailable`); the live queue reads it as any invalid answer.
      return { ok: false, kind: 'invalid', unavailable: true }
    }
    isErrors = 0
    answered()
    if (own(out, 'structured_output') !== undefined) return { ok: true, json: own(out, 'structured_output'), ms }
    if (typeof own(out, 'result') === 'string') return { ok: true, json: own(out, 'result'), ms }
    return { ok: false, kind: 'invalid' }
  }

  /** Read a response body up to MAX_ANSWER_BYTES; null when it is longer. */
  async function bodyOf(res) {
    if (!res.body || typeof res.body.getReader !== 'function') {
      const t = await res.text()
      return Buffer.byteLength(t) > MAX_ANSWER_BYTES ? null : t
    }
    const reader = res.body.getReader()
    const chunks = []
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.byteLength
      if (n > MAX_ANSWER_BYTES) {
        try {
          await reader.cancel()
        } catch {}
        return null
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async function request(url, init, timeoutMs) {
    const ac = new AbortController()
    let timedOut = false
    const t = clock.setTimeout(() => {
      timedOut = true
      ac.abort()
    }, timeoutMs)
    try {
      const res = await deps.fetch(url, { ...init, redirect: 'error', signal: ac.signal })
      const text = await bodyOf(res)
      return { status: res.status, text }
    } catch (e) {
      return { error: timedOut ? 'timeout' : 'network' }
    } finally {
      clock.clearTimeout(t)
    }
  }

  /**
   * The headers for a request to `base`: `{ headers }`, or `{ problem }` (fixed words) when a key is set but may not
   * go there: set for another origin (or before keys were tied to one). Plain http to another machine is sent: the
   * page warns about it, the person decides (Oleg, 2026-12-11: "we can only warn, but can not refuse it"; a model on
   * his own VM over plain http).
   */
  async function headers(json, base) {
    const out = json ? { 'content-type': 'application/json' } : {}
    let stored
    try {
      stored = await readKey(deps.secrets, c.id)
    } catch {
      return { problem: 'the API key could not be read' }
    }
    if (!stored) return { headers: out }
    if (stored.changing) return { problem: 'the API key changed while it was read: try again' }
    const { key, origin } = stored
    if (!key) return { problem: 'the API key was entered for another server: enter it again for this one' }
    let u
    try {
      u = new URL(base)
    } catch {
      return { problem: 'the URL is not an http(s) address' }
    }
    if (typeof origin !== 'string' || origin !== u.origin) return { problem: 'the API key was entered for another server: enter it again for this one' }
    out.authorization = `Bearer ${key}`
    return { headers: out }
  }

  async function otherJudge(c, req) {
    const base = baseUrl(c.url)
    if (!base) return { ok: false, kind: 'refused', reason: 'the URL is not an http(s) address' }
    if (!c.model) return { ok: false, kind: 'refused', reason: 'no model name set' }
    const mk = h(base, c.model)
    const t0 = clock.now()
    for (let attempt = 0; attempt < 2; attempt++) {
      // Before each send (the schema retry is a second one): the key is read, then the server checked still in the
      // list as it was (a server removed by a Save while a slow Keychain read was out is never sent the item), then
      // the key read again and that read sent, with nothing awaited between it and the fetch: a Clear or Set key that
      // finished while the check was out is the one sent, never the key it replaced.
      const first = await headers(true, base)
      if (first.problem) return { ok: false, kind: 'refused', reason: first.problem }
      if (typeof deps.alive === 'function' && !(await deps.alive())) return { ok: false, kind: 'down', gone: true }
      const hd = await headers(true, base)
      if (hd.problem) return { ok: false, kind: 'refused', reason: hd.problem }
      const withSchema = !noSchema.has(mk)
      const body = {
        model: c.model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
        max_tokens: MAX_TOKENS,
        stream: false,
        ...samplingOf(c.model),
        ...(withSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'verdict', strict: true, schema: req.schema } } } : {}),
      }
      const r = await request(`${base}/chat/completions`, { method: 'POST', headers: hd.headers, body: JSON.stringify(body) }, req.timeoutMs || OTHER_TIMEOUT_MS)
      if (r.error === 'timeout') return { ok: false, kind: 'timeout' }
      if (r.error) {
        markDown('the server could not be reached')
        return { ok: false, kind: 'down' }
      }
      if ((r.status === 400 || r.status === 422) && withSchema && attempt === 0) {
        noSchema.set(mk, true)
        log.info(`model: the server refused response_format (${r.status}); sending without it`)
        continue
      }
      if (r.status === 429 || r.status >= 500) {
        markDown(`the server answered ${r.status}`)
        return { ok: false, kind: 'down', code: r.status }
      }
      if (r.status !== 200) return { ok: false, kind: 'http', code: r.status }
      if (r.text === null) return { ok: false, kind: 'invalid' }
      let j = null
      try {
        j = JSON.parse(r.text)
      } catch {}
      const choice = isObj(j) && Array.isArray(own(j, 'choices')) ? j.choices[0] : null
      const msg = isObj(choice) ? own(choice, 'message') : null
      const content = isObj(msg) ? own(msg, 'content') : null
      if (!isObj(choice) || own(choice, 'finish_reason') !== 'stop' || typeof content !== 'string') return { ok: false, kind: 'invalid' }
      answered()
      return { ok: true, json: content, ms: clock.now() - t0 }
    }
    return { ok: false, kind: 'invalid' }
  }

  // `kind` on a health answer that is not ready: the list's warning words (unreachable, server, auth, setup).
  return {
    /** The budget in tokens for one request: 32K, less when the server reports a smaller context. */
    budgetTokens() {
      if (c.type !== 'other') return 32000
      const ctxT = contextTokens.get(h(baseUrl(c.url), c.model))
      return ctxT ? Math.max(4000, Math.min(32000, ctxT - 2000)) : 32000
    },
    async health() {
      const t = clock.now()
      // `backoff`: no check was made (the list keeps its re-check time).
      if (t < downUntil) return { state: 'down', kind: 'unreachable', reason: downReason, retryAt: downUntil, backoff: true }
      const n0 = answers
      // A failure seen after an answer that came while the check ran changes nothing here.
      const down = (reason) => {
        if (answers === n0) markDown(reason)
        return reason
      }
      if (c.type === 'claude') {
        const check = await claudeCheck()
        if (check.state === 'down') down(check.reason)
        else if (check.state === 'ready') markUp()
        return { ...check, ms: clock.now() - t }
      }
      const base = baseUrl(c.url)
      if (!base) return { state: 'misconfigured', kind: 'setup', reason: 'the URL is not an http(s) address' }
      if (!c.model) return { state: 'misconfigured', kind: 'setup', reason: 'no model name set' }
      const hd = await headers(false, base)
      if (hd.problem) return { state: 'misconfigured', kind: 'setup', reason: hd.problem }
      const r = await request(`${base}/models`, { method: 'GET', headers: hd.headers }, HEALTH_TIMEOUT_MS)
      if (r.error || r.status >= 500 || r.status === 429 || r.status === 404) {
        const reason = down(r.error ? `the server could not be reached${r.error === 'timeout' ? ' (timed out)' : ''}` : `the server answered ${r.status}`)
        return { state: 'down', kind: r.error ? 'unreachable' : r.status === 404 ? 'http' : 'server', reason, retryAt: downUntil }
      }
      if (r.status === 401 || r.status === 403) return { state: 'misconfigured', kind: 'auth', reason: `the server refused the API key (${r.status})` }
      if (r.status !== 200) return { state: 'misconfigured', kind: 'http', reason: `the server answered ${r.status}` }
      // The context the server reports for this model, when it does (Splash: `context_length`).
      try {
        const j = JSON.parse(r.text || '')
        const list = isObj(j) && Array.isArray(own(j, 'data')) ? j.data : []
        const m = list.find((x) => isObj(x) && own(x, 'id') === c.model)
        const n = m && (own(m, 'context_length') || own(m, 'max_model_len'))
        if (Number.isInteger(n) && n > 0) contextTokens.set(h(base, c.model), n)
      } catch {}
      markUp()
      return { state: 'ready', ms: clock.now() - t }
    },
    async judge(req) {
      // `backoff`: nothing was sent (the list keeps its re-check time).
      if (clock.now() < downUntil) return { ok: false, kind: 'down', backoff: true }
      return c.type === 'claude' ? claudeJudge(c, req) : otherJudge(c, req)
    },
    /** Usable answers so far (the list drops a re-check that started before one). */
    answers: () => answers,
    /** For status: whether the entry is in its backoff now, and why (fixed words). */
    state: () => ({ downUntil, downReason, helpAt: help ? help.at : null }),
  }
}

/**
 * The warning state for a failed request, or null when the failure is the item's (an unusable answer): no failover.
 * Fixed words only, never a server's text.
 */
function failureOf(r, conn) {
  if (r.kind === 'timeout') return { kind: 'timeout', reason: 'did not answer in time' }
  if (r.kind === 'down') {
    if (typeof r.code === 'number') return { kind: 'server', reason: `the server answered ${r.code}` }
    return { kind: 'unreachable', reason: conn.state().downReason || 'could not be reached' }
  }
  if (r.kind === 'refused') return { kind: 'setup', reason: r.reason || 'not set up' }
  if (r.kind === 'http') {
    if (r.code === 401 || r.code === 403) return { kind: 'auth', reason: `the server refused the API key (${r.code})` }
    return { kind: 'http', reason: `the server refused the request (${r.code})` }
  }
  if (r.kind === 'invalid' && r.unavailable === true) return { kind: 'unavailable', reason: 'Claude reported an error (a plan limit or signed out?)' }
  return null
}

/**
 * Whether a failure means the model was not there (eval.js's outage: down, a timeout, not set up, a 5xx, Claude saying
 * it cannot answer now), not an answer about this item. A request with an outage on any server it tried is an outage,
 * whatever a later server said: a 503 from the first and a 400 from the second is not the item's fault.
 */
const isOutage = (r) => r.kind === 'down' || r.kind === 'timeout' || r.kind === 'refused' || r.unavailable === true || (r.kind === 'http' && typeof r.code === 'number' && r.code >= 500)

/**
 * The list. `cfg()`: the `model` record now (read fresh: the page changes it). `deps`: a connection's (above), plus
 * `fresh()` (the stored record, read before each request and before each next server tried: another window's Save
 * takes effect before this one's refresh), `changed()` (called when it differs) and `timers` (true: a failed entry's
 * re-check runs on the clock at its time, besides the plugin's minute tick; Test's throwaway list has none). `dispose()`
 * clears those timers.
 */
function createModel(cfg, deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const conf = () => configOf(typeof cfg === 'function' ? cfg() : cfg)
  // id -> { sig, conn, failed: { kind, reason, since } | null, checkAt, streak, cleared, checking, timer }
  const slots = new Map()
  let disposed = false
  const unarm = (s) => {
    if (s.timer != null) clock.clearTimeout(s.timer)
    s.timer = null
  }

  /** The entries now, each with its slot; an edited entry gets a new connection and starts over. */
  function entries() {
    const c = conf()
    const ids = new Set(c.servers.map((e) => e.id))
    for (const [id, s] of [...slots]) {
      if (ids.has(id)) continue
      unarm(s)
      slots.delete(id)
    }
    return c.servers.map((e) => {
      const sig = sigOf(e)
      let s = slots.get(e.id)
      if (!s || s.sig !== sig) {
        if (s) unarm(s)
        // `alive`: the connection asks before a second send of one request (the schema retry).
        s = { sig, conn: createConnection(e, { ...deps, alive: () => stillHere(e) }), failed: null, checkAt: 0, streak: 0, cleared: false, checking: false, timer: null }
        slots.set(e.id, s)
      }
      return { e, s }
    })
  }

  const interval = (s) => Math.min(RECHECK_MAX_MS, RECHECK_MS * 2 ** s.streak)
  /**
   * `f` failed the entry. `since` stays the first failure's. A real request failing right after a passing health check
   * cleared the entry (`cleared`) is a flap: the re-check interval doubles.
   */
  function markFailed(s, f, fromHealth = false) {
    const now = clock.now()
    if (!fromHealth && s.cleared) s.streak++
    s.cleared = false
    s.failed = { kind: f.kind, reason: f.reason, since: s.failed ? s.failed.since : now }
    // From the failure: the re-check comes at its time, not at the minute tick after it.
    s.checkAt = now + interval(s)
    arm(s)
  }
  function arm(s) {
    unarm(s)
    if (deps.timers !== true || disposed) return
    s.timer = clock.setTimeout(() => {
      s.timer = null
      recheck().catch(() => {})
    }, Math.max(0, s.checkAt - clock.now()))
  }
  /**
   * An attempt the connection's own backoff refused (nothing was sent): not a new failure of a failed entry, so its
   * re-check time stays (resetting it on each refused request starved the re-check while every entry was failed).
   * Returns true when it was handled so.
   */
  function refusedByBackoff(s, r) {
    if (!r.backoff || !s.failed) return false
    if (typeof r.retryAt === 'number' && r.retryAt > s.checkAt) {
      s.checkAt = r.retryAt
      arm(s)
    }
    return true
  }
  function healthPassed(s) {
    unarm(s)
    if (!s.failed) return
    s.failed = null
    s.cleared = true
  }
  function answered(s) {
    unarm(s)
    s.failed = null
    s.cleared = false
    s.streak = 0
  }

  /**
   * Whether `e` may still be sent items: this window's list (a refresh meanwhile) and the stored one (another window's
   * Save) still hold it with the same fields. Asked before each next server of a request, so a server removed or
   * changed while the request waited on another is never tried.
   */
  async function stillHere(e) {
    if (!conf().servers.some((x) => x.id === e.id && sigOf(x) === sigOf(e))) return false
    if (typeof deps.fresh !== 'function') return true
    try {
      return configOf(await deps.fresh()).servers.some((x) => x.id === e.id && sigOf(x) === sigOf(e))
    } catch {
      return false
    }
  }

  /**
   * The background re-check (on each failed entry's timer and the plugin's minute tick): each failed entry whose time
   * came, by its health check; one that passes is used again from the next request. Never a request with an item. A
   * result older than the entry's last success (a slow /models answer arriving after a chat worked) is dropped.
   */
  async function recheck() {
    for (const x of entries()) {
      const s = x.s
      if (!s.failed || s.checking || clock.now() < s.checkAt) continue
      s.checking = true
      const n0 = s.conn.answers()
      let r
      try {
        r = await s.conn.health()
      } catch {
        r = { state: 'down', kind: 'unreachable', reason: 'health check failed' }
      } finally {
        s.checking = false
      }
      // An edit meanwhile replaced the slot: this answer is for the old fields.
      if (slots.get(x.e.id) !== s || disposed) continue
      // The entry answered a request while this check ran: the check's failure is old news.
      if (s.conn.answers() !== n0) continue
      if (r.state === 'ready') healthPassed(s)
      else if (!refusedByBackoff(s, r)) markFailed(s, { kind: r.kind || 'unreachable', reason: r.reason || r.state }, true)
    }
  }

  /**
   * Whether every entry still stands as stored (another window may have saved since `cfg`): an entry whose server or
   * model changed there, or that was removed, must not be sent items. Not a warning state: the window refreshes.
   */
  async function stale(list) {
    if (typeof deps.fresh !== 'function') return false
    let f
    try {
      f = configOf(await deps.fresh())
    } catch {
      return true
    }
    return list.some(({ e }) => !f.servers.some((x) => x.id === e.id && sigOf(x) === sigOf(e)))
  }
  const changed = () => {
    if (typeof deps.changed === 'function') deps.changed()
  }

  function serverState({ e, s }, inUse) {
    const st = s.failed ? 'failed' : inUse && inUse.e.id === e.id ? 'inUse' : 'standby'
    return { id: e.id, type: e.type, name: displayName(e), label: labelOf(e), sendsTo: sendsToOf(e), state: st, ...(s.failed ? { failed: { ...s.failed, checkAt: s.checkAt } } : {}) }
  }

  /** The entry in use (the first not failed; the first when all failed) as 0.1.2 described its one model, plus every entry. */
  function describe() {
    const list = entries()
    const inUse = list.find((x) => !x.s.failed) || null
    const top = (inUse || list[0]).e
    const label = top.type === 'claude' ? `Claude (${top.claudeModel}, ${top.claudeEffort})` : top.model ? top.model.slice(0, 60) : 'no model set'
    return { provider: top.type, label, sendsTo: sendsToOf(top), name: displayName(top), inUse: inUse ? inUse.e.id : null, servers: list.map((x) => serverState(x, inUse)) }
  }

  return {
    describe,
    /** Per entry: id, type, name, label, sendsTo, state (inUse, standby, failed) and the failure. */
    servers: () => describe().servers,
    /** The entry new requests go to now, or null when every entry failed. */
    current() {
      const x = entries().find((y) => !y.s.failed)
      return x ? { ...x.e } : null
    },
    /** The smallest budget of the entries: the prompt is built before it is known which entry answers. */
    budgetTokens() {
      return Math.min(...entries().map(({ s }) => s.conn.budgetTokens()))
    },
    /**
     * The engine asks this while it does not count the model ready (at the start, after every entry failed): each
     * entry in order, failed ones included (under their own backoff), ready at the first that passes. A one-entry
     * list answers exactly as its entry does.
     */
    async health() {
      const list = entries()
      if (await stale(list)) {
        changed()
        return { state: 'down', reason: 'the settings changed in another window', retryAt: clock.now() + 1000 }
      }
      const bad = []
      for (const x of list) {
        let r
        try {
          r = await x.s.conn.health()
        } catch {
          r = { state: 'down', kind: 'unreachable', reason: 'health check failed', retryAt: clock.now() + 2000 }
        }
        if (r.state === 'ready') {
          healthPassed(x.s)
          return { ...r, server: x.e.id }
        }
        if (!refusedByBackoff(x.s, r)) markFailed(x.s, { kind: r.kind || (r.state === 'down' ? 'unreachable' : 'setup'), reason: r.reason || r.state }, true)
        bad.push({ x, r })
      }
      if (bad.length === 1) return bad[0].r
      const reason = bad.map(({ x, r }) => `${displayName(x.e)}: ${r.reason || r.state}`).join('; ')
      const downs = bad.filter(({ r }) => r.state === 'down')
      if (downs.length) return { state: 'down', reason, retryAt: Math.min(...downs.map(({ r }) => r.retryAt || clock.now() + 2000)) }
      return { state: 'misconfigured', reason }
    },
    /**
     * One request: the entries not failed, in order; a server failure moves on to the next at once. When every entry
     * had failed before the request, they are all tried in order (all down: as 0.1.2's single model, under each one's
     * backoff); an entry failing now is not tried again in the same request (the next one tries it). The answer carries
     * `server`, the entry's id; a failure is returned in 0.1.2's kinds: the last outage when any server tried had one
     * (isOutage), else the last failure.
     */
    async judge(req) {
      const list = entries()
      if (await stale(list)) {
        changed()
        return { ok: false, kind: 'down' }
      }
      const tried = new Set()
      let last = null
      let outage = null
      for (const pass of [0, 1]) {
        if (pass === 1 && tried.size > 0) break
        for (let i = 0; i < list.length; i++) {
          const { e, s } = list[i]
          if (tried.has(e.id) || (pass === 0 && s.failed)) continue
          if (tried.size > 0 && !(await stillHere(e))) {
            changed()
            continue
          }
          tried.add(e.id)
          const r = await s.conn.judge(req)
          if (r.ok) {
            answered(s)
            return { ...r, server: e.id }
          }
          // Removed or changed while its first send was out: not a failure of the server; the window refreshes.
          if (r.gone) {
            changed()
            last = last || r
            continue
          }
          const f = failureOf(r, s.conn)
          // An unusable answer is the item's for the engine (retried as such). After an outage on a server tried
          // before, it carries `outage: true`, so eval does not count the case as wrong when the first server was down.
          if (!f) return outage ? { ...r, outage: true } : r
          if (!refusedByBackoff(s, r)) {
            markFailed(s, f)
            if (list.length > 1) log.info(`model: server ${i + 1} failed (${f.kind})`)
          }
          last = r
          if (isOutage(r)) outage = r
        }
      }
      return outage || last || { ok: false, kind: 'down' }
    },
    recheck,
    dispose() {
      disposed = true
      for (const s of slots.values()) unarm(s)
    },
    /** For status: the first entry's backoff (a one-entry list: 0.1.2's). */
    state: () => {
      const list = entries()
      return list[0].s.conn.state()
    },
  }
}

module.exports = { KEY_SECRET, KEY_ORIGIN, keyNames, readKey, writeKey, clearKey, urlProblem, createModel, createConnection, configOf, storedOf, serversFrom, legacyKeyOf, sigOf, displayName, sendsToOf, labelOf, failureOf, isOutage, MAX_SERVERS, NAME_MAX, MIGRATED_ID, RECHECK_MS, RECHECK_MAX_MS, baseUrl, isLoopback, hasFlag, missingFlags, samplingOf, CLAUDE_MODELS, CLAUDE_EFFORTS, CLAUDE_FIXED, CLAUDE_FLAGS, DEFAULTS, DEFAULT_URL, HELP_MS, BACKOFF, MAX_ANSWER_BYTES, QWEN }
