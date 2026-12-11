'use strict'
// `ccc secretary`: read the state, read and write the instructions, see why an item was placed, read the log.
// Every command answers inside the app's 30 s: nothing here waits on the model.
//
// - `status` prints counts, states and fixed words only: never a title, an item's text or an answer.
// - `why` and `log` may print titles and reasons: they are the owner's own commands (a `ccc` call always runs as
//   the owner's process).
// - `instructions set` and `revert` are refused from one of Secretary's Autopilot run tabs (runtab.js); every
//   other caller writes as the person does, with the same check as the page's Save.
// - `stop <run>` is an Autopilot session's own way to say it is done: accepted only from that run's tab (main sets
//   `call.tabId`, never the caller), with one answer for an unknown run and another tab's.

const { MAX_BYTES } = require('./instructions')
const { oneLine } = require('./util')

const HELP = `ccc secretary: the local model that reads your Inbox items and sorts them by your instructions.

  status [--json]                         the model, the queue, today's counts (no item text)
  instructions get [--global|--project]   the text in force (the global text with this project's added), or one level
  instructions set - [--global|--project] replace a level with stdin (default --global); checked first: the
                                          "# Groups" and "# Autopilot" lists must read, at most 16 KB
  instructions versions [--global|--project]   the last 20 saves
  instructions revert <n> [--global|--project] save version n again
  why <source:id>                         the verdict for one item: group, why, what it would do, the basis
  log [n]                                 the last n decisions (default 20, at most 200)
  policy [--json]                         what Secretary may do: Trial mode, each source's switches, the daily limits
                                          (read only: change it in Settings › Secretary)
  stop <run>                              from an Autopilot session's own tab: send it nothing more (its first
                                          message names the run)
  help                                    this text

With Trial mode on (the default) Secretary sorts and summarises but runs no action; each row says what it would
have done. With it off, Secretary marks read and files what your instructions ask, on the sources you allow, for new
items only, within a daily limit; Inbox's Undo takes it back.
Use the secretary-instructions skill before editing the instructions.
`

const out = (stdout, code = 0) => ({ stdout: stdout.endsWith('\n') ? stdout : `${stdout}\n`, code })
const err = (stderr, code = 1) => ({ stderr: stderr.endsWith('\n') ? stderr : `${stderr}\n`, code })

function levelOf(argv, def) {
  if (argv.includes('--project')) return argv.includes('--global') ? null : 'project'
  if (argv.includes('--global')) return 'global'
  return def
}

const time = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * `deps`: `status()`, `stop(runId, tabId)` → `{ stdout | stderr, code }`, `instructions` (`{ get(level), set(level, text) → { ok, errors, version, groups }, versions(level),
 * revert(level, n) }`), `explain(source, id)`, `readLog()`, `policy()`, `isRunTab(tabId)`.
 */
async function run(argv, call, deps) {
  const [cmd = 'status', ...rest] = argv
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return out(HELP)
  if (cmd === 'status') {
    const s = await deps.status()
    if (rest.includes('--json')) return out(JSON.stringify(s, null, 2))
    return out(statusText(s))
  }
  if (cmd === 'instructions') return instructions(rest, call, deps)
  if (cmd === 'why') {
    const ref = rest[0]
    const i = typeof ref === 'string' ? ref.indexOf(':') : -1
    if (i < 1) return err('usage: ccc secretary why <source:id> (source is the plugin id, as in ccc inbox why)')
    const e = deps.explain(ref.slice(0, i), ref.slice(i + 1))
    if (!e) return err('no such item in this window\'s feeds')
    return out(whyText(e))
  }
  if (cmd === 'policy') {
    const p = await deps.policy()
    if (rest.includes('--json')) return out(JSON.stringify(p, null, 2))
    return out(policyText(p))
  }
  if (cmd === 'stop') {
    const runId = rest[0]
    if (typeof runId !== 'string' || !runId) return err("usage: ccc secretary stop <run>, from the run's own Claude tab")
    const r = await deps.stop(runId, call && call.tabId)
    return r.code === 0 ? out(r.stdout) : err(r.stderr, r.code)
  }
  if (cmd === 'log') {
    const n = rest[0] === undefined ? 20 : Number(rest[0])
    if (!Number.isInteger(n) || n < 1 || n > 200) return err('usage: ccc secretary log [n], n from 1 to 200')
    const list = (await deps.readLog()).slice(-n)
    if (!list.length) return out('No decisions yet.')
    return out(list.map(logLine).join('\n'))
  }
  return err(`unknown command "${oneLine(cmd, 40)}"; ccc secretary help`)
}

async function instructions(argv, call, deps) {
  const [sub = 'get', ...rest] = argv
  const lv = levelOf(rest, sub === 'get' ? 'merged' : 'global')
  if (lv === null) return err('give --global or --project, not both')
  if (sub === 'get') return out(await deps.instructions.get(lv))
  if (sub === 'versions') {
    if (lv === 'merged') return err('give --global or --project')
    const list = await deps.instructions.versions(lv)
    if (!list.length) return out(`No saved versions (${lv}).`)
    return out(list.map((v) => `${v.n}  ${time(v.at)}  ${v.bytes} bytes`).join('\n'))
  }
  if (sub === 'set' || sub === 'revert') {
    if (await deps.isRunTab(call && call.tabId)) return err('refused: an Autopilot session of Secretary may not change the instructions')
    let r
    if (sub === 'set') {
      if (!rest.includes('-')) return err('usage: ccc secretary instructions set - [--global|--project] < file')
      const text = call && typeof call.stdin === 'string' ? call.stdin : ''
      if (Buffer.byteLength(text) > MAX_BYTES) return err(`refused: the text is over ${MAX_BYTES / 1024} KB`)
      r = await deps.instructions.set(lv, text)
    } else {
      const n = Number(rest.find((x) => /^\d+$/.test(x)))
      if (!Number.isInteger(n) || n < 1) return err('usage: ccc secretary instructions revert <n> [--global|--project]')
      r = await deps.instructions.revert(lv, n)
    }
    if (!r.ok) return err(`refused, nothing saved:\n${r.errors.map((e) => `  ${e}`).join('\n')}`)
    return out(`saved (${lv}, version ${r.version}); groups in force: ${r.groups.join(', ')}`)
  }
  return err('usage: ccc secretary instructions get|set|versions|revert; ccc secretary help')
}

function statusText(s) {
  const lines = []
  lines.push(`Model: ${s.provider.label} (${s.provider.provider}), ${s.engine.model.state}${s.engine.model.reason ? `: ${s.engine.model.reason}` : ''}`)
  if (s.provider.sendsTo) lines.push(`Your items are sent to ${s.provider.sendsTo}.`)
  lines.push(`Acting: ${s.chip}`)
  if (!s.policyOk) lines.push('The settings of what Secretary may do cannot be read: nothing is acted on until they are saved again.')
  else lines.push(s.trial ? 'Trial mode: on (nothing is acted on)' : 'Trial mode: off (allowed actions run; ccc secretary policy)')
  lines.push(`First run reads: ${s.firstRun}`)
  if (s.sessions) lines.push(`Autopilot sessions: ${s.sessions.running} running, ${s.sessions.queued} queued, at most ${s.sessions.maxRunning} at once here${s.sessions.sessionsHere ? '' : '; off in this project (sessionsHere)'}`)
  if (!s.engine.collected) lines.push('Waiting for Inbox: nothing is read until Inbox asks for the annotations.')
  if (s.engine.instructions) lines.push(`Instructions: ${s.engine.instructions.ok ? `groups ${s.engine.instructions.groups.join(', ')}` : 'cannot be read: nothing is judged'}`)
  lines.push(`Items: ${s.engine.items} in the feeds, ${s.engine.judged} judged, ${s.engine.pending} not judged yet, ${s.engine.failed} gave no usable answer; queue ${s.engine.queue}`)
  lines.push(`Today: ${s.engine.today.placed} placed, ${s.engine.today.did} acted on, ${s.engine.today.would} with something it would do${s.engine.medianMs !== null ? `; ${(s.engine.medianMs / 1000).toFixed(1)} s per item` : ''}`)
  const c = s.engine.counters
  lines.push(`Since start: ${c.requests} requests, ${c.cacheHits} from the cache, ${c.invalid} unusable answers, ${c.timeouts} timeouts`)
  if (s.engine.lastError) lines.push(`Last error: ${s.engine.lastError.category}${s.engine.lastError.code !== null ? ` ${s.engine.lastError.code}` : ''}`)
  return lines.join('\n')
}

function whyText(e) {
  const lines = [`Title: ${oneLine(e.item.title, 300)}`, `Rev: ${e.rev}`, `State: ${e.state}${e.queued ? ' (queued)' : ''}`]
  if (!e.eligible) lines.push('Not judged: it was in the feed before Secretary started and has not changed (First run reads).')
  const v = e.verdict
  if (v) {
    const filed = e.special && v.group === e.special
    const isFiled = filed && (e.done || []).includes('file')
    lines.push(`Group: ${v.group}${filed ? (isFiled ? ' (filed)' : ` (not filed; shown in ${v.keep})`) : ''}`, `Score: ${v.score}`, `Summary: ${v.summary}`, `Why: ${v.why}`)
    if (v.due) lines.push(`Due: ${v.due}`)
    lines.push(`Asks for: ${[...(filed ? ['file'] : []), ...v.actions].join(', ') || 'nothing'}`)
    lines.push(`Judged by: ${v.by}${v.fallback ? ' from the title and preview (the full item could not be read)' : ''}, ${time(v.at)}`)
  }
  lines.push(`Offered: ${e.offer.map((a) => a.id).join(', ') || 'nothing'}`)
  lines.push(`Done for this version: ${(e.done || []).join(', ') || 'nothing'}`)
  const pol = e.policy === 'trial' ? 'Trial mode is on, nothing runs' : e.policy === 'on' ? 'Trial mode is off' : 'the settings cannot be read, nothing runs'
  lines.push(`Gates: ${pol}${e.notes && e.notes.length ? `; the row says: ${e.notes.join('; ')}` : ''}.`)
  lines.push(`Basis: ${e.basis || 'none (the instructions cannot be read)'}`)
  return lines.join('\n')
}

/** A sessions line (sessions.js): the playbook and what happened or why not. */
const sessionLine = (e) => `${time(e.at)}  ${oneLine(e.title || e.id || '', 60)}  session ${oneLine(e.playbook, 40) || '-'}: ${oneLine(e.note || e.skip || '', 240)}`

const logLine = (e) =>
  e.kind === 'session'
    ? sessionLine(e)
    : `${time(e.at)}  ${oneLine(e.title, 60)}  → ${e.group}${e.keep && e.keep !== e.group ? ` (${e.keep})` : ''}${e.did && e.did.length ? `  did: ${e.did.join(', ')}` : ''}${e.would && e.would.length ? `  would: ${e.would.join(', ')}` : ''}${e.refused && e.refused.length ? `  refused: ${e.refused.map((r) => r.note).join(', ')}` : ''}  · ${oneLine(e.why, 160)}`

function policyText(p) {
  const lines = []
  if (!p.ok) lines.push('The settings cannot be read: nothing is acted on until they are saved again in Settings › Secretary.')
  lines.push(`Trial mode: ${p.trial ? 'on (nothing is acted on)' : 'off'}`)
  if (!p.sources.length) lines.push('Sources: none in this window yet.')
  for (const s of p.sources) lines.push(`${oneLine(s.label, 40)} (${s.pluginId}): act on its items ${s.act ? 'on' : 'off'}, start Autopilot sessions ${s.sessions ? 'on' : 'off'}`)
  lines.push(`Daily safety limits: ${p.dailyItems} automatic actions and 20 Autopilot sessions; at the first, automatic actions pause for the day, at the second no more sessions start that day.`)
  return lines.join('\n')
}

module.exports = { run, HELP, statusText, whyText, policyText, levelOf }
