'use strict'
// The model adapter: one provider, picked on Secretary's page. Both answer the same three calls; the engine never
// knows which one runs.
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
// Nothing here logs item text, an answer or a key: only fixed words and numbers.

const fs = require('node:fs')
const path = require('node:path')
const { h, isObj, own, realClock, why } = require('./util')

const CLAUDE_MODELS = Object.freeze(['haiku', 'sonnet', 'opus'])
const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high'])
const DEFAULT_URL = 'http://127.0.0.1:8000/v1'
const DEFAULTS = Object.freeze({ provider: 'other', claudeModel: 'haiku', claudeEffort: 'low', url: DEFAULT_URL, model: '', firstRun: 'new' })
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

/** The `model` record as stored by the page, checked; anything off falls back to the default. */
function configOf(raw) {
  const c = { ...DEFAULTS }
  if (!isObj(raw)) return c
  if (own(raw, 'provider') === 'claude' || own(raw, 'provider') === 'other') c.provider = own(raw, 'provider')
  if (CLAUDE_MODELS.includes(own(raw, 'claudeModel'))) c.claudeModel = own(raw, 'claudeModel')
  if (CLAUDE_EFFORTS.includes(own(raw, 'claudeEffort'))) c.claudeEffort = own(raw, 'claudeEffort')
  if (typeof own(raw, 'url') === 'string' && own(raw, 'url').length <= 2000) c.url = own(raw, 'url').trim()
  if (typeof own(raw, 'model') === 'string' && own(raw, 'model').length <= 200) c.model = own(raw, 'model').trim()
  if (['new', 'unread3d', 'all'].includes(own(raw, 'firstRun'))) c.firstRun = own(raw, 'firstRun')
  return c
}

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
 * `cfg()`: the `model` record now (read fresh: the page changes it). `deps`: `exec(argv, { stdin, cwd, timeoutMs })`
 * (ctx.exec), `fetch`, `secrets` (ctx.secrets: the API key under `apiKey`), `clock`, `log`, `dataDir` (the empty
 * cwd for claude is made under it).
 */
function createModel(cfg, deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  const conf = () => configOf(typeof cfg === 'function' ? cfg() : cfg)
  let help = null // { text, at, bin } | null
  let helpStale = false
  let isErrors = 0
  let downUntil = 0
  let downStreak = 0
  let downReason = ''
  let lastKey = ''
  const noSchema = new Map() // h(url, model) -> true: that server refused response_format
  const contextTokens = new Map() // h(url, model) -> the context the server reports

  // A provider or model change starts over: no backoff carried from the other one.
  function keyNow() {
    const c = conf()
    const k = c.provider === 'claude' ? `claude|${c.claudeModel}|${c.claudeEffort}` : `other|${baseUrl(c.url)}|${c.model}`
    if (k !== lastKey) {
      lastKey = k
      isErrors = 0
      downUntil = 0
      downStreak = 0
      downReason = ''
    }
    return c
  }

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
  const answered = () => {
    markUp()
    downStreak = 0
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
    if (text === null) return { state: 'down', reason: 'claude could not be run' }
    const missing = missingFlags(text, CLAUDE_FLAGS)
    if (missing.length) return { state: 'misconfigured', reason: `this claude lacks ${missing.join(' ')}; update Claude Code` }
    return { state: 'ready' }
  }

  async function claudeJudge(c, req) {
    const check = await claudeCheck()
    if (check.state === 'misconfigured') return { ok: false, kind: 'refused' }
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
    let key
    let origin
    try {
      key = deps.secrets ? await deps.secrets.get(KEY_SECRET) : undefined
      origin = typeof key === 'string' && key ? await deps.secrets.get(KEY_ORIGIN) : undefined
    } catch {
      return { problem: 'the API key could not be read' }
    }
    if (typeof key !== 'string' || !key) return { headers: out }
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

  /** Whether the stored settings still name this server and model (another window may have saved since `cfg`). */
  async function stillCurrent(c) {
    if (typeof deps.fresh !== 'function') return true
    try {
      const f = configOf(await deps.fresh())
      return f.provider === c.provider && baseUrl(f.url) === baseUrl(c.url) && f.model === c.model
    } catch {
      return false
    }
  }

  async function otherJudge(c, req) {
    const base = baseUrl(c.url)
    if (!base || !c.model) return { ok: false, kind: 'refused' }
    // Another window saved another server: this one's settings are up to a minute old, and items must not go there.
    if (!(await stillCurrent(c))) {
      if (typeof deps.changed === 'function') deps.changed()
      return { ok: false, kind: 'down' }
    }
    const hd = await headers(true, base)
    if (hd.problem) return { ok: false, kind: 'refused' }
    const mk = h(base, c.model)
    const t0 = clock.now()
    for (let attempt = 0; attempt < 2; attempt++) {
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

  return {
    describe() {
      const c = conf()
      if (c.provider === 'claude') return { provider: 'claude', label: `Claude (${c.claudeModel}, ${c.claudeEffort})`, sendsTo: 'Anthropic' }
      const base = baseUrl(c.url)
      let host = null
      if (base) {
        const u = new URL(base)
        host = isLoopback(u.hostname) ? null : u.host
      }
      return { provider: 'other', label: c.model ? c.model.slice(0, 60) : 'no model set', sendsTo: host }
    },
    /** The budget in tokens for one request: 32K, less when the server reports a smaller context. */
    budgetTokens() {
      const c = conf()
      if (c.provider !== 'other') return 32000
      const ctxT = contextTokens.get(h(baseUrl(c.url), c.model))
      return ctxT ? Math.max(4000, Math.min(32000, ctxT - 2000)) : 32000
    },
    async health() {
      const c = keyNow()
      const t = clock.now()
      if (t < downUntil) return { state: 'down', reason: downReason, retryAt: downUntil }
      if (c.provider === 'claude') {
        const check = await claudeCheck()
        if (check.state === 'down') markDown(check.reason)
        else if (check.state === 'ready') markUp()
        return { ...check, ms: clock.now() - t }
      }
      const base = baseUrl(c.url)
      if (!base) return { state: 'misconfigured', reason: 'the URL is not an http(s) address' }
      if (!c.model) return { state: 'misconfigured', reason: 'no model name set' }
      if (!(await stillCurrent(c))) {
        if (typeof deps.changed === 'function') deps.changed()
        return { state: 'down', reason: 'the settings changed in another window', retryAt: clock.now() + 1000 }
      }
      const hd = await headers(false, base)
      if (hd.problem) return { state: 'misconfigured', reason: hd.problem }
      const r = await request(`${base}/models`, { method: 'GET', headers: hd.headers }, HEALTH_TIMEOUT_MS)
      if (r.error || r.status >= 500 || r.status === 429 || r.status === 404) {
        markDown(r.error ? `the server could not be reached${r.error === 'timeout' ? ' (timed out)' : ''}` : `the server answered ${r.status}`)
        return { state: 'down', reason: downReason, retryAt: downUntil }
      }
      if (r.status === 401 || r.status === 403) return { state: 'misconfigured', reason: `the server refused the API key (${r.status})` }
      if (r.status !== 200) return { state: 'misconfigured', reason: `the server answered ${r.status}` }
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
      const c = keyNow()
      if (clock.now() < downUntil) return { ok: false, kind: 'down' }
      return c.provider === 'claude' ? claudeJudge(c, req) : otherJudge(c, req)
    },
    /** For status: whether the provider is in its backoff now, and why (fixed words). */
    state: () => ({ downUntil, downReason, helpAt: help ? help.at : null }),
  }
}

module.exports = { KEY_SECRET, KEY_ORIGIN, urlProblem, createModel, configOf, baseUrl, isLoopback, hasFlag, missingFlags, samplingOf, CLAUDE_MODELS, CLAUDE_EFFORTS, CLAUDE_FIXED, CLAUDE_FLAGS, DEFAULTS, DEFAULT_URL, HELP_MS, BACKOFF, MAX_ANSWER_BYTES, QWEN }
