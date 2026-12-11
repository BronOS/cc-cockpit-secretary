'use strict'
// Re-checking the saved corrections: replay each case through the model with today's instructions and compare.
//
// - No side effects: a replay calls `model.judge` and nothing else: no verdict written, no action, no log entry,
//   no claim, no counter of the live engine.
// - One run at a time. A Save of the instructions or the model starts `--runs 1` at the lowest priority, in the
//   window that saved only: each case waits until the live queue is empty (a Save also re-judges every row), and a
//   newer Save cancels it and starts over. Another window's change cancels a run of the saved text here and marks the
//   last result stale (`tag`). `--runs 3` only from Re-check or `ccc secretary eval`, which replaces nothing that runs.
// - A result is written only when every call reached the model (an answer that does not validate counts, as the
//   case's own "without a usable answer"); else the last result stays.
// - `start` answers at once (a `ccc` call has 30 s); `status` reads the progress and the last result.
// - Results carry ids and counts only. A case whose expected group is not in today's groups is skipped (not counted);
//   a `partial` case (title and preview only) is replayed and counted like any other, and listed.
// - "61 of 64 still right": right of counted, where right means every run passed. A case that passed some runs and
//   failed others is `flaky` (counted, not right). A change from the last result counts only between two runs of 3
//   that were not flaky, so one noisy answer never reads as a regression.

const { schemaOf, checkAnswer } = require('./answer')
const { offerOf } = require('./offer')
const { CHARS_PER_TOKEN, systemOf, userOf, freshTags } = require('./prompt')
const { contentOf } = require('./content')
const { meets } = require('./cases')
const { realClock, why } = require('./util')

const LAST_KEY = 'evalLast'
/** Model failure kinds where the model was not reached (an outage keeps the last result). */
const OUTAGE = new Set(['down', 'timeout', 'refused'])
// The newest result of 3 runs: what "changed" compares with. A Save's 1-run result replaces evalLast, never this.
const LAST3_KEY = 'evalLast3'
const DRAFT_KEY = 'evalDraft' // a run against a draft text (Improve with Claude): never the instructions' own result
const IDLE_POLL_MS = 2000
const RUNS = new Set([1, 3])

/**
 * `deps`: `cases` (cases.js), `model` (judge, budgetTokens), `effective()` (the instructions in force), `idle()` (the
 * live queue is empty and the model ready), `storage` (ctx.storage: the last result), `clock`, `log`, `rand`.
 */
function createEval(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { info() {}, warn() {} }
  let current = null // { token, runs, reason, done, total, startedAt }
  let latest = null // the newest job's promise, kept after it ends (wait)
  let seq = 0

  const sleep = (ms) => new Promise((r) => clock.setTimeout(r, ms))

  /** The user message a replay sends for case `c` under `eff` (also what `ccc secretary case` shows). */
  function userFor(c, eff) {
    const offer = offerOf(c.item, eff)
    const checkedParts = c.parts ? contentOf({ rev: c.rev, parts: c.parts }, c.rev) : null
    const parts = checkedParts && checkedParts.ok ? checkedParts : null
    const user = userOf({
      now: c.now,
      tz: c.tz,
      tags: freshTags(deps.rand),
      source: { label: c.source.label, kind: c.source.kind },
      item: c.item,
      parts: parts && parts.parts.length ? parts.parts : null,
      pictures: c.pictures,
      dropped: c.dropped,
      offer,
      history: c.history,
      lookups: c.lookups,
      budgetChars: (deps.model.budgetTokens ? deps.model.budgetTokens() : 32000) * CHARS_PER_TOKEN,
    })
    return { user, offer }
  }

  async function judgeOnce(c, eff) {
    const { user, offer } = userFor(c, eff)
    const sent = { groups: eff.groups.map((g) => g.id), special: eff.special, keys: [], actions: offer.map((a) => a.id), round: 1 }
    const res = await deps.model.judge({ system: systemOf(eff.text), user: user.text, schema: schemaOf(sent) })
    // Only a model that was not reached (down, timed out, not set up, a server error, or Claude saying it cannot answer
    // now) is an outage; an answer that came back unusable (cut at the token limit, empty, not JSON, a 4xx) is the case's.
    // A server error (5xx) is the server's, like down; a 4xx is about this request, so it is the case's.
    const serverError = res.kind === 'http' && typeof res.code === 'number' && res.code >= 500
    // `outage`: the model list's mark on an unusable answer from a later server after an earlier one was down (model.js).
    if (!res.ok) return { error: res.kind, outage: OUTAGE.has(res.kind) || res.unavailable === true || serverError || res.outage === true }
    const checked = checkAnswer(res.json, sent)
    if (!checked.ok) return { error: 'unusable' }
    return meets(c, checked.answer, eff.special)
  }

  async function run(job) {
    const eff = job.effective || deps.effective()
    const tag = job.tag
    const result = { at: 0, runs: job.runs, reason: job.reason, total: 0, counted: 0, right: 0, passed: [], wrong: [], flaky: [], errors: [], skipped: [], partial: [], changed: [] }
    // Calls that failed for want of the model (down, timed out, refused), not for an answer that did not validate.
    let outages = 0
    const groups = new Set(eff && eff.ok ? eff.groups.map((g) => g.id) : [])
    const ids = deps.cases.ids()
    job.total = ids.length
    result.total = ids.length
    for (const id of ids) {
      if (job.cancelled) return null
      const c = deps.cases.read(id)
      job.done++
      if (!c || !eff || !eff.ok || !groups.has(c.expected.group)) {
        result.skipped.push(id)
        continue
      }
      if (c.partial) result.partial.push(id)
      let pass = 0
      let err = 0
      for (let i = 0; i < job.runs; i++) {
        // The lowest priority: only while nothing live waits for the model.
        while (!job.cancelled && !deps.idle()) await sleep(IDLE_POLL_MS)
        if (job.cancelled) return null
        let r
        try {
          r = await judgeOnce(c, eff)
        } catch (e) {
          r = { error: why(e), outage: true }
        }
        if (r.error) {
          err++
          if (r.outage) outages++
        } else if (r.ok) pass++
      }
      if (err === job.runs) {
        result.errors.push(id)
        continue
      }
      result.counted++
      if (pass === job.runs - err && err === 0) {
        result.right++
        result.passed.push(id)
      } else if (pass === 0) result.wrong.push(id)
      else result.flaky.push(id)
    }
    // Cancelled (a Save started over) after its last answer: nothing of it is written.
    if (job.cancelled) return null
    result.at = clock.now()
    if (job.effective) {
      result.draft = true
      await deps.storage.set(DRAFT_KEY, result)
      return result
    }
    // The instructions changed while it ran (a Save here or in another window, which starts its own run): this is
    // a result for a text no longer in force, and must not be shown as the new one's.
    // The model too: a result for another model is not this one's.
    const nowEff = deps.effective()
    if (!nowEff || nowEff.text !== eff.text || (deps.tag && deps.tag() !== tag)) return null
    if (tag !== null) result.tag = tag
    // A call the model was not there for (it went away partway) is a hole in the result, even one call of a 3-run
    // (it turns a right case flaky): the last good result stays. An answer that never validates is the case's own
    // result ("without a usable answer"), never a reason to keep an older one, or one such case would freeze it.
    if (outages > 0) {
      log.warn(`eval: ${outages} calls without the model; the last result is kept`)
      return result
    }
    const last = job.runs === 3 ? await deps.storage.get(LAST3_KEY).catch(() => undefined) : undefined
    if (last && last.runs === 3 && Array.isArray(last.passed) && Array.isArray(last.wrong) && Array.isArray(last.flaky)) {
      // Only cases counted in both runs: a new, skipped or errored case is no change (it read as a regression).
      const was = (id) => (last.wrong.includes(id) ? 'wrong' : last.flaky.includes(id) ? 'flaky' : last.passed.includes(id) ? 'right' : null)
      const now = (id) => (result.wrong.includes(id) ? 'wrong' : result.flaky.includes(id) ? 'flaky' : result.passed.includes(id) ? 'right' : null)
      for (const id of ids) {
        const a = was(id)
        const b = now(id)
        if (a && b && a !== b && a !== 'flaky' && b !== 'flaky') result.changed.push(id)
      }
    }
    await deps.storage.set(LAST_KEY, result)
    if (job.runs === 3) await deps.storage.set(LAST3_KEY, result)
    log.info(`eval: ${result.right} of ${result.counted} right (${job.runs} run${job.runs === 1 ? '' : 's'})`)
    return result
  }

  /**
   * Start a re-check. `o`: `{ runs: 1 | 3, reason: 'save' | 'recheck' | 'cli' }`. A Save cancels a Save's run in
   * progress and starts over; anything else running keeps running and this start is refused.
   */
  function start(o) {
    const runs = RUNS.has(o && o.runs) ? o.runs : 1
    const reason = o && (o.reason === 'save' || o.reason === 'recheck' || o.reason === 'cli') ? o.reason : 'cli'
    if (reason === 'save' && runs !== 1) return { started: false, why: 'a re-check after a save runs once' }
    // A draft (`o.effective`, merged by the caller from a text not saved): checked like the saved one, kept apart.
    const draft = o && o.effective ? o.effective : null
    if (draft && (!draft.ok || reason === 'save')) return { started: false, why: 'the draft cannot be read' }
    if (current) {
      // A Save cancels whatever runs (a Re-check, a `ccc` or a draft run): its result would be for the old text.
      if (reason !== 'save') return { started: false, why: 'a re-check is running' }
      current.cancelled = true
    }
    const job = { token: ++seq, runs, reason, done: 0, total: 0, startedAt: clock.now(), cancelled: false, effective: draft, tag: deps.tag ? deps.tag() : null }
    current = job
    latest = job.promise = run(job)
      .catch((e) => {
        log.warn(`eval: ${why(e)}`)
        return null
      })
      .finally(() => {
        if (current === job) current = null
      })
    return { started: true, runs }
  }

  async function status() {
    const last = await deps.storage.get(LAST_KEY).catch(() => undefined)
    const draft = await deps.storage.get(DRAFT_KEY).catch(() => undefined)
    return {
      running: current ? { runs: current.runs, reason: current.reason, draft: !!current.effective, done: current.done, total: current.total, startedAt: current.startedAt } : null,
      last: last && typeof last === 'object' ? last : null,
      draft: draft && typeof draft === 'object' ? draft : null,
      // The last result was run under another text or model than today's (a result from before tags: not known).
      stale: !!(last && typeof last === 'object' && typeof last.tag === 'string' && deps.tag && last.tag !== deps.tag()),
      cases: deps.cases.count(),
    }
  }

  /** Model calls a re-check would make (the Claude line beside Save says how many turns). */
  const cost = (runs = 1) => deps.cases.count() * runs

  /** The case's replay message under today's instructions, or null when they cannot be read. */
  const userText = (c) => {
    const eff = deps.effective()
    return eff && eff.ok ? userFor(c, eff).user.text : null
  }

  return {
    start,
    status,
    cost,
    userText,
    wait: () => latest || Promise.resolve(null),
    cancel: () => current && (current.cancelled = true),
    /** Cancel a run of the saved text (not a draft's): what it rests on changed. One under today's tag is kept. */
    cancelSaved: () => current && !current.effective && !(deps.tag && current.tag === deps.tag()) && (current.cancelled = true),
  }
}

module.exports = { createEval, LAST_KEY, LAST3_KEY, DRAFT_KEY }
