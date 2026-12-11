'use strict'
// Secretary's storage. App-wide (`ctx.appStorage`: main owns it, so every window reads what any window wrote) and
// per project (`ctx.storage`). No item text in any key: keys carry `h(...)`, the first 32 hex of a sha256.
//
// App-wide:
// - `i:<h(source,id)>`: one item's verdicts `{ source, id, verdicts[≤5], firstAt {rev: ms}[≤5], failed?, self?, read,
//   jira[≤3], ax[≤20], seen }`. A verdict is `{ rev, basis, at, group, keep, score, summary, why, due, actions, by, read?, again? }`;
//   only the newest keeps its text (summary, why, due): five full verdicts of 5,000 items would pass the 16 MiB a
//   plugin may hold. Written get-then-set: two windows racing cost a re-judge, never a wrong verdict (both write an
//   answer for the same rev and basis). Checked on read against the (source, id) it was read for.
// - `s:<h(address)>` per sender: counts per group; `k:<h(jiraKey)>`: the items seen naming that key (history).
// - `cl:<h(source,id,rev,basis)>:<minute>`: the judging claim, bronos.fm's: the atomic `increment` answering 1 makes it
//   this window's for that minute and the two after; a storage failure lets the work go on (a duplicate request to
//   the model at worst).
// - `b:<h(projectDir,source)>`: when the source's first snapshot reached this project's Secretary (first-run reads).
// - `ins`, `ins:v:<n>`, `ins:n`: the global instructions, their last 20 versions, the version counter.
// - `model`: the provider settings (written only by the settings page's handler).
// Per project: `ins`, `ins:v:<n>`, `ins:n` (the project's added text), `log` (the last 200 decisions).
//
// Pruning (at start and every 200 writes of this window): claims older than 10 minutes; items not seen for 30 days,
// then the oldest past 5,000; senders and keys older than 30 days, then the oldest past 2,000 each.

const { dayOf, h, isObj, own, realClock, why } = require('./util')

/** Whole days from yyyymmdd `a` to yyyymmdd `b`. */
function daysBetween(a, b) {
  const t = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)))
  return Math.round((t(b) - t(a)) / 86400000)
}

const KEEP = Object.freeze({ items: 5000, senders: 2000, keys: 2000, verdicts: 5, revs: 5, versions: 20, log: 200, jira: 3, keyItems: 10 })
const KEEP_PROJECTS = 8
const DAY = 86400000
const LIFETIME = 30 * DAY
const PRUNE_EVERY = 200
const CLAIM_MS = 60000
const CLAIM_STALE_MIN = 10
const TEXT_FIELDS = ['summary', 'why', 'due']

const itemKey = (source, id) => `i:${h(source, id)}`
/**
 * A project's sight of one rev of an item: an atomic counter (`increment`), so two windows or a lost record write can
 * never both read "not seen". `fb:<item hash>:<rev hash>:<project>`; it goes with the item's `i:` record at prune.
 */
/** Sight keys: those of an item no window has shown for this long go, and at most this many stay. */
const FB_IDLE_MS = 3 * 86400000
const FB_MAX = 5000
/** Give-up marks kept per item (one per basis of its current rev). */
const KEEP_FAILS = 4
/** The record's `failed` field to write: absent when there is none. */
const failedField = (list) => (Array.isArray(list) && list.length ? { failed: list } : {})
const sightKey = (source, id, rev, project) => `fb:${h(source, id)}:${h(rev).slice(0, 16)}:${project}`
const senderKey = (address) => `s:${h(String(address).toLowerCase())}`
const jiraKey = (key) => `k:${h(String(key).toUpperCase())}`
const claimBase = (source, id, rev, basis) => `cl:${h(source, id, rev, basis)}:`
const baselineKey = (projectDir, source) => `b:${h(projectDir, source)}`

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** A stored verdict, checked; null when its key parts are missing. */
function verdictOf(raw) {
  if (!isObj(raw) || typeof own(raw, 'rev') !== 'string' || typeof own(raw, 'basis') !== 'string' || typeof own(raw, 'group') !== 'string') return null
  return {
    rev: own(raw, 'rev'),
    basis: own(raw, 'basis'),
    at: num(own(raw, 'at')),
    group: str(own(raw, 'group'), 32),
    keep: typeof own(raw, 'keep') === 'string' ? str(own(raw, 'keep'), 32) : null,
    score: Math.min(100, Math.max(0, Math.round(num(own(raw, 'score'))))),
    summary: str(own(raw, 'summary'), 200),
    why: str(own(raw, 'why'), 160),
    due: str(own(raw, 'due'), 80),
    actions: Array.isArray(own(raw, 'actions')) ? own(raw, 'actions').filter((a) => typeof a === 'string').slice(0, 4) : [],
    by: own(raw, 'by') === 'person' ? 'person' : 'model',
    // The person's Wrong?: what they said must not be done (action ids); history says it to the next judge.
    ...(own(raw, 'by') === 'person' && Array.isArray(own(raw, 'not'))
      ? { not: own(raw, 'not').filter((a) => typeof a === 'string' && /^[A-Za-z][A-Za-z0-9:-]{0,63}$/.test(a)).slice(0, 4) }
      : {}),
    // Judged from title and preview because the source's full item kept failing (only for a content source).
    ...(own(raw, 'fallback') === true ? { fallback: true } : {}),
    // The item's read state the model judged under (absent: a source with no read state, or written before 0.1.2).
    ...(typeof own(raw, 'read') === 'boolean' ? { read: own(raw, 'read') } : {}),
    // A re-judge's (the person read it, a Jira issue changed): never news, in any window (actor.js).
    ...(own(raw, 'again') === true ? { again: true } : {}),
    ...(typeof own(raw, 'ms') === 'number' ? { ms: own(raw, 'ms') } : {}),
  }
}

/** A stored item record checked against the (source, id) it was read for; null when it is not that item's. */
function recordOf(raw, source, id) {
  if (!isObj(raw) || own(raw, 'source') !== source || own(raw, 'id') !== id) return null
  const firstAt = {}
  const fa = own(raw, 'firstAt')
  if (isObj(fa)) for (const [rev, at] of Object.entries(fa).slice(0, KEEP.revs)) if (typeof at === 'number') firstAt[rev] = at
  const failed = own(raw, 'failed')
  // Per project (the hash of its folder): when each rev got that project's first verdict. The news gate counts per
  // project: each project places and acts by its own instructions (the ledger still runs an action once).
  const firstBy = {}
  const fb = own(raw, 'firstBy')
  if (isObj(fb)) {
    for (const [p, revs] of Object.entries(fb).slice(0, KEEP_PROJECTS)) {
      if (!/^[0-9a-f]{8}$/.test(p) || !isObj(revs)) continue
      const m = {}
      for (const [rev, at] of Object.entries(revs).slice(0, KEEP.revs)) if (typeof at === 'number') m[rev] = at
      firstBy[p] = m
    }
  }
  return {
    firstBy,
    source,
    id,
    verdicts: Array.isArray(own(raw, 'verdicts')) ? own(raw, 'verdicts').map(verdictOf).filter(Boolean).slice(0, KEEP.verdicts) : [],
    firstAt,
    // Give-up marks, one per basis (two projects or models give up on the same rev apart): a list now, one object
    // in records written before.
    failed: (Array.isArray(failed) ? failed : isObj(failed) ? [failed] : [])
      .filter((f) => isObj(f) && typeof f.rev === 'string' && typeof f.basis === 'string')
      .slice(0, KEEP_FAILS)
      .map((f) => ({ rev: f.rev, basis: f.basis, at: num(f.at) })),
    read: own(raw, 'read') === true,
    jira: Array.isArray(own(raw, 'jira')) ? own(raw, 'jira').filter((k) => typeof k === 'string').slice(0, KEEP.jira) : [],
    ax: Array.isArray(own(raw, 'ax')) ? own(raw, 'ax').filter((k) => typeof k === 'string').slice(0, 20) : [],
    readAt: readAtOf(own(raw, 'readAt')),
    seen: num(own(raw, 'seen')),
    // Sight keys era (see putVerdict): `pre` holds the revs the record listed before it, seen by every project.
    sk: own(raw, 'sk') === 1 ? 1 : 0,
    pre: Array.isArray(own(raw, 'pre')) ? own(raw, 'pre').filter((r) => typeof r === 'string').slice(0, KEEP.revs) : [],
  }
}

const readAtOf = (r) => (isObj(r) && typeof own(r, 'rev') === 'string' && typeof own(r, 'at') === 'number' ? { rev: r.rev, at: r.at } : null)

/** `app`: ctx.appStorage; `project`: ctx.storage (or null); `opts`: `clock`, `log`. */
function createStore(app, project, opts = {}) {
  const clock = opts.clock || realClock
  const log = opts.log || { warn() {} }
  let writes = 0
  let pruning = null
  const mine = new Map() // claim base -> the minute this window took it in

  const counted = () => {
    if (++writes % PRUNE_EVERY === 0) void prune()
  }

  async function getItem(source, id) {
    try {
      return recordOf(await app.get(itemKey(source, id)), source, id)
    } catch (e) {
      log.warn(`store: get: ${why(e)}`)
      return null
    }
  }

  /** The verdict for (rev, basis) in a record, or null. */
  const verdictFor = (rec, rev, basis) => (rec ? rec.verdicts.find((v) => v.rev === rev && v.basis === basis) || null : null)

  /**
   * Write `v` for (source, id). `still()`, when given, is asked right before the write: false skips it (the item
   * moved on meanwhile). `extra`: `{ read, jira, project }` (`project`: 8 hex digits of the project folder's hash).
   * Returns `{ record, first, firstAt }`: `first`, the rev had no verdict of this project before this write (the one
   * fact the news gate needs: comparing times fails when two verdicts share a millisecond); `firstAt`, when this
   * project first judged the rev. Null when skipped. A record written before projects were told apart has no
   * `firstBy`: there any verdict of the rev counts, so nothing old acts. A model verdict never replaces the person's for the same rev: Wrong? holds
   * for its rev whatever the instructions say later.
   */
  /**
   * Record that `project` saw (source, id, rev) with a verdict: on a cache take, and inside `putVerdict`. Resolves
   * the count after this sight (1: the first), or null when the store failed (a caller reads that as seen).
   */
  async function sight(source, id, rev, project) {
    if (typeof project !== 'string' || !/^[0-9a-f]{8}$/.test(project) || typeof rev !== 'string') return null
    try {
      const n = await app.increment(sightKey(source, id, rev, project))
      return typeof n === 'number' ? n : null
    } catch (e) {
      log.warn(`store: sight: ${why(e)}`)
      return null
    }
  }

  async function putVerdict(source, id, v, still, extra = {}) {
    const key = itemKey(source, id)
    const now = clock.now()
    // A record that cannot be read is not written over (its verdicts and ledger list would go) and is never news:
    // gates.js's rule, a key it cannot read is no action.
    let stored
    try {
      stored = recordOf(await app.get(key), source, id)
    } catch (e) {
      log.warn(`store: get: ${why(e)}`)
      return null
    }
    const rec = stored || { source, id, verdicts: [], firstAt: {}, failed: [], read: false, jira: [], ax: [], seen: now }
    if (still && !still()) return null
    const clean = verdictOf(v)
    if (!clean) return null
    // The person's verdict for this rev stands: the caller must not show the model's either (another window's Wrong?).
    // `extra.groups`: the caller's groups; a person's verdict in a group the caller does not have (another project's
    // Groups) does not stand there, and the model's verdict is written beside it.
    const groups = Array.isArray(extra.groups) ? extra.groups : null
    if (clean.by === 'model' && rec.verdicts.some((x) => x.rev === clean.rev && x.by === 'person' && (!groups || groups.includes(x.group)))) return { first: false, person: true }
    const project = typeof extra.project === 'string' && /^[0-9a-f]{8}$/.test(extra.project) ? extra.project : null
    const firstBy = { ...(rec.firstBy || {}) }
    const legacy = Object.keys(firstBy).length === 0 && Object.keys(rec.firstAt).length > 0
    const mine = project ? firstBy[project] || {} : null
    // First only when both say so: the record (which knows revs judged before sight keys existed) and the project's
    // atomic sight counter (which a cache take also bumps, and which a concurrent write of the record cannot lose).
    // A record written before sight keys existed (no `sk`) cannot know which projects took a rev from the cache: the revs
    // it lists then (`pre`) count as seen for every project (a version change re-judges them all on the first start
    // after); revs after that are per project again.
    const pre = rec.sk === 1 ? rec.pre || [] : stored ? Object.keys(rec.firstAt) : []
    const recordFirst = !pre.includes(clean.rev) && (project && !legacy ? mine[clean.rev] === undefined : rec.firstAt[clean.rev] === undefined)
    const seen = project ? await sight(source, id, clean.rev, project) : 1
    const first = recordFirst && seen === 1
    if (project) {
      const m = { ...mine }
      if (m[clean.rev] === undefined) m[clean.rev] = clean.at || clock.now()
      firstBy[project] = Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, KEEP.revs))
    }
    const projects = Object.entries(firstBy)
      .sort((a, b) => Math.max(0, ...Object.values(b[1])) - Math.max(0, ...Object.values(a[1])))
      .slice(0, KEEP_PROJECTS)
    const others = rec.verdicts.filter((x) => !(x.rev === clean.rev && x.basis === clean.basis))
    const verdicts = [clean, ...others].slice(0, KEEP.verdicts).map((x, i) => (i === 0 ? x : stripText(x)))
    const firstAt = { ...rec.firstAt }
    if (firstAt[clean.rev] === undefined) firstAt[clean.rev] = clean.at || now
    const revs = Object.entries(firstAt).sort((a, b) => b[1] - a[1]).slice(0, KEEP.revs)
    const out = {
      source,
      id,
      verdicts,
      firstAt: Object.fromEntries(revs),
      ...failedField(rec.failed.filter((f) => !(f.rev === clean.rev && f.basis === clean.basis))),
      read: extra.read === undefined ? rec.read : extra.read === true,
      jira: Array.isArray(extra.jira) ? extra.jira.slice(0, KEEP.jira) : rec.jira,
      ax: rec.ax,
      ...(projects.length ? { firstBy: Object.fromEntries(projects) } : {}),
      // Written since sight keys exist: `firstBy` and the counters together decide "first" (see recordFirst).
      sk: 1,
      ...(pre.length ? { pre: pre.filter((r) => revs.some(([x]) => x === r)) } : {}),
      // The read flip is history for the next verdict of another rev; that verdict's write ends it.
      ...(rec.readAt && rec.readAt.rev === clean.rev ? { readAt: rec.readAt } : {}),
      seen: now,
    }
    await app.set(key, out)
    counted()
    const record = recordOf(out, source, id)
    const firstOfRev = project && firstBy[project] ? firstBy[project][clean.rev] : record.firstAt[clean.rev]
    // A person's "Should not …" for this rev binds every project, even one where that verdict's group does not stand
    // (another project's Groups): the caller leaves those actions out.
    const not = [...new Set(rec.verdicts.filter((x) => x.by === 'person' && x.rev === clean.rev && Array.isArray(x.not)).flatMap((x) => x.not))]
    return { record, first, firstAt: firstOfRev, ...(not.length ? { not } : {}) }
  }

  /**
   * Today's judging requests across every window and project (`d:<day>:req`, pruned with the other day keys): a
   * window's own counters start at 0 and miss what another window or the run before a restart asked.
   */
  const countRequest = () => app.increment(`d:${dayOf(clock.now())}:req`)
  async function requestsToday() {
    const n = await app.get(`d:${dayOf(clock.now())}:req`)
    return typeof n === 'number' ? n : 0
  }

  /** The item went from unread to read at `rev` after a verdict judged it unread (history's "handled"). */
  async function noteRead(source, id, rev) {
    const rec = await getItem(source, id)
    if (!rec || rec.read !== false || rec.readAt || !rec.verdicts.some((v) => v.rev === rev)) return
    await app.set(itemKey(source, id), { ...rec, ...failedField(rec.failed), readAt: { rev, at: clock.now() } })
  }

  /** Note an action taken on the item (`entry`: the ledger's hash and the deciding basis), at most 20 kept. */
  async function addAx(source, id, entry) {
    const rec = await getItem(source, id)
    if (!rec) return
    const ax = [entry, ...rec.ax.filter((x) => x !== entry)].slice(0, 20)
    await app.set(itemKey(source, id), { ...rec, ...failedField(rec.failed), ax })
  }

  /** Mark (rev, basis) as given up on (answers never validated): other windows skip it until a new rev or basis. */
  async function markFailed(source, id, rev, basis) {
    const rec = (await getItem(source, id)) || { source, id, verdicts: [], firstAt: {}, failed: [], read: false, jira: [], ax: [], seen: clock.now() }
    // This rev's marks of other bases stay; an older rev's go.
    const keep = rec.failed.filter((f) => f.rev === rev && f.basis !== basis)
    await app.set(itemKey(source, id), { ...rec, failed: [{ rev, basis, at: clock.now() }, ...keep].slice(0, KEEP_FAILS), seen: clock.now() })
    counted()
  }

  /** Refresh `seen` (at most once a day per item) for an item still in a feed. */
  async function touch(source, id, rec) {
    const now = clock.now()
    if (!rec || now - rec.seen < DAY) return
    await app.set(itemKey(source, id), { ...rec, ...failedField(rec.failed), seen: now }).catch(() => {})
  }

  async function noteSender(address, group) {
    if (typeof address !== 'string' || !address) return
    const key = senderKey(address)
    try {
      const raw = await app.get(key)
      const counts = isObj(raw) && isObj(raw.counts) ? { ...raw.counts } : {}
      counts[group] = num(counts[group]) + 1
      await app.set(key, { counts: Object.fromEntries(Object.entries(counts).slice(0, 25)), at: clock.now() })
      counted()
    } catch (e) {
      log.warn(`store: sender: ${why(e)}`)
    }
  }

  async function noteJira(jkey, source, id) {
    const key = jiraKey(jkey)
    try {
      const raw = await app.get(key)
      const items = isObj(raw) && Array.isArray(raw.items) ? raw.items.filter((x) => isObj(x) && !(x.source === source && x.id === id)) : []
      await app.set(key, { items: [{ source, id, at: clock.now() }, ...items].slice(0, KEEP.keyItems) })
      counted()
    } catch (e) {
      log.warn(`store: jira key: ${why(e)}`)
    }
  }

  /** The items seen naming a Jira key (history), newest first. */
  async function jiraItems(jkey) {
    const raw = await app.get(jiraKey(jkey))
    return isObj(raw) && Array.isArray(raw.items) ? raw.items.filter((x) => isObj(x) && typeof x.source === 'string' && typeof x.id === 'string') : []
  }

  /** A sender's counts per group (history). */
  async function senderCounts(address) {
    const raw = await app.get(senderKey(address))
    return isObj(raw) && isObj(raw.counts) ? raw.counts : {}
  }

  // ---- claims (bronos.fm's) ----

  async function claim(source, id, rev, basis) {
    const base = claimBase(source, id, rev, basis)
    const minute = Math.floor(clock.now() / CLAIM_MS)
    const held = mine.get(base)
    if (held !== undefined && minute - held <= 2) return true
    try {
      // Someone took it in one of the last two minutes and it is not ours: still theirs. Read before the
      // increment, so a lost attempt leaves no key that would block a later attempt.
      for (const m of [minute - 1, minute - 2]) if ((await app.get(`${base}${m}`)) !== undefined) return false
      const n = await app.increment(`${base}${minute}`)
      if (n !== 1) return false
      mine.set(base, minute)
      return true
    } catch (e) {
      log.warn(`store: claim: ${why(e)}`)
      return true
    }
  }

  async function release(source, id, rev, basis) {
    const base = claimBase(source, id, rev, basis)
    const minute = mine.get(base)
    if (minute === undefined) return
    mine.delete(base)
    await Promise.all([app.delete(`${base}${minute}`), app.delete(`${base}${minute + 1}`)]).catch(() => {})
  }

  /**
   * Whether this project judged the item before: a verdict it wrote (its `firstBy`) or a sight of this rev (a cache
   * take). For the first-run rule after a restart; a read error throws (the caller leaves the item out).
   */
  async function judgedIn(source, id, rev, project) {
    const rec = recordOf(await app.get(itemKey(source, id)), source, id)
    if (rec && rec.firstBy && rec.firstBy[project] && Object.keys(rec.firstBy[project]).length) return true
    const n = await app.get(sightKey(source, id, rev, project))
    return typeof n === 'number' && n > 0
  }

  // ---- first-run baseline ----

  /** When the source's first snapshot reached this project's Secretary: the stored time, else `now` stored now. */
  async function baseline(projectDir, source) {
    const key = baselineKey(projectDir, source)
    try {
      const raw = await app.get(key)
      if (isObj(raw) && typeof raw.at === 'number') return raw.at
      const at = clock.now()
      await app.set(key, { at })
      return at
    } catch (e) {
      log.warn(`store: baseline: ${why(e)}`)
      return null
    }
  }

  // ---- instructions ----

  const level = (lv) => (lv === 'project' ? project : app)

  /** `{ text, at }` of a level, or null when none was saved. */
  async function getIns(lv) {
    const s = level(lv)
    if (!s) return null
    const raw = await s.get('ins')
    return isObj(raw) && typeof raw.text === 'string' ? { text: raw.text, at: num(raw.at) } : null
  }

  async function nextVersion(s) {
    if (typeof s.increment === 'function') return s.increment('ins:n')
    const n = num(await s.get('ins:n')) + 1
    await s.set('ins:n', n)
    return n
  }

  /** Store a level's text (already validated) and a version; drop versions past 20. Returns the version number. */
  /** `by`: 'page' for a save from the settings page (the person), 'cli' for any other (a Claude tab's `ccc`). */
  async function setIns(lv, text, by = 'cli') {
    const s = level(lv)
    if (!s) throw new Error('no project storage')
    const at = clock.now()
    const n = await nextVersion(s)
    await s.set(`ins:v:${n}`, { text, at, by: by === 'page' ? 'page' : 'cli' })
    await s.set('ins', { text, at, v: n })
    if (n > KEEP.versions) await retire(s, n - KEEP.versions, n).catch((e) => log.warn(`store: versions: ${why(e)}`))
    return n
  }

  const pinsOf = async (s) => {
    const raw = await s.get('ins:pinned')
    return Array.isArray(raw) ? raw.filter((p) => isObj(p) && Number.isInteger(p.n) && p.n > 0 && (p.why === 'page' || p.why === 'day')) : []
  }

  /**
   * Version `m` leaves the rolling 20 (`top` is the newest). Twenty saves from a Claude tab (an Improve tab that read an
   * outsider's case, a run tab) must not erase the person's text, so two kinds stay past the 20: the newest version
   * saved on the page, and the last version of each day (the newest 30 days). Pins live in `ins:pinned`.
   */
  async function retire(s, m, top) {
    const raw = await s.get(`ins:v:${m}`)
    let pins = await pinsOf(s)
    if (isObj(raw)) {
      const next = await s.get(`ins:v:${m + 1}`)
      if (!isObj(next) || dayOf(num(next.at)) !== dayOf(num(raw.at))) pins.push({ n: m, why: 'day' })
      if (raw.by === 'page') {
        let newerPage = false
        for (let k = m + 1; k <= top && !newerPage; k++) {
          const r = await s.get(`ins:v:${k}`)
          if (isObj(r) && r.by === 'page') newerPage = true
        }
        if (!newerPage) pins = [...pins.filter((p) => p.why !== 'page'), { n: m, why: 'page' }]
      }
    }
    const days = pins.filter((p) => p.why === 'day').sort((a, b) => b.n - a.n).slice(0, 30)
    const page = pins.filter((p) => p.why === 'page').sort((a, b) => b.n - a.n).slice(0, 1)
    const keep = [...days, ...page]
    const keepN = new Set(keep.map((p) => p.n))
    for (const p of pins) if (!keepN.has(p.n)) await s.delete(`ins:v:${p.n}`).catch(() => {})
    if (!keepN.has(m)) await s.delete(`ins:v:${m}`).catch(() => {})
    await s.set('ins:pinned', keep)
  }

  /** The kept versions of a level, newest first: `{ n, at, bytes }`. */
  /** The kept versions of a level, newest first: `{ n, at, bytes, by, kept? }` (`kept`: 'page' or 'day', past the 20). */
  async function versions(lv) {
    const s = level(lv)
    if (!s) return []
    const top = num(await s.get('ins:n'))
    const out = []
    const row = (n, raw, kept) => ({ n, at: num(raw.at), bytes: Buffer.byteLength(raw.text), by: raw.by === 'page' ? 'page' : 'cli', ...(kept ? { kept } : {}) })
    for (let n = top; n > Math.max(0, top - KEEP.versions); n--) {
      const raw = await s.get(`ins:v:${n}`)
      if (isObj(raw) && typeof raw.text === 'string') out.push(row(n, raw))
    }
    // One row per kept version; a version both page-saved and the last of its day shows as 'page'.
    const why = new Map()
    for (const p of await pinsOf(s).catch(() => [])) if (p.n <= top - KEEP.versions && why.get(p.n) !== 'page') why.set(p.n, p.why)
    for (const n of [...why.keys()].sort((a, b) => b - a)) {
      const raw = await s.get(`ins:v:${n}`)
      if (isObj(raw) && typeof raw.text === 'string') out.push(row(n, raw, why.get(n)))
    }
    return out
  }

  async function version(lv, n) {
    const s = level(lv)
    if (!s || !Number.isInteger(n) || n < 1) return null
    const raw = await s.get(`ins:v:${n}`)
    return isObj(raw) && typeof raw.text === 'string' ? { text: raw.text, at: num(raw.at) } : null
  }

  // ---- the model settings (written by the page's handler only) ----

  // A read error throws: the caller keeps what it had (never the defaults, which would mean Claude).
  const getModel = () => app.get('model')
  const setModel = (v) => app.set('model', v)

  // ---- the project's decision log ----

  // One append at a time: the engine's decisions and the sessions' lines both append, and two read-then-writes at
  // once would drop one's entries.
  let logChain = Promise.resolve()
  function appendLog(entries) {
    if (!project || !entries.length) return Promise.resolve()
    const job = logChain.then(async () => {
      const raw = await project.get('log').catch(() => undefined)
      const list = Array.isArray(raw) ? raw : []
      // A decision is logged once per (item, rev, basis): each start shows the verdicts it takes from the cache again,
      // and with the judge time kept they would come back as exact copies.
      const idOf = (e) => (isObj(e) && e.kind !== 'session' && typeof e.basis === 'string' ? JSON.stringify([e.source, e.id, e.rev, e.basis]) : null)
      const seen = new Set(list.map(idOf).filter(Boolean))
      const fresh = entries.filter((e) => {
        const k = idOf(e)
        if (!k) return true
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
      if (!fresh.length) return
      await project.set('log', [...list, ...fresh].slice(-KEEP.log))
    })
    logChain = job.catch(() => {})
    return job
  }
  const readLog = async () => {
    if (!project) return []
    const raw = await project.get('log').catch(() => undefined)
    return Array.isArray(raw) ? raw.filter(isObj) : []
  }

  // ---- pruning ----

  function prune() {
    if (pruning) return pruning
    // Not before this window knows its feeds: an empty live list would let a start prune drop what is still shown.
    let livePairs
    try {
      livePairs = liveItems()
    } catch {
      livePairs = null
    }
    if (!Array.isArray(livePairs)) return Promise.resolve()
    pruning = (async () => {
      try {
        const keys = await app.keys()
        const now = clock.now()
        const minute = Math.floor(now / CLAIM_MS)
        const groups = { i: [], s: [], k: [], fb: [] }
        // Items still in a feed of this window keep their record and ledger keys whatever their age: a re-judge of an
        // unchanged item must still find that its rev was seen and what was done. Their `seen` is refreshed here too,
        // so another window's prune (which does not know them) keeps them as well. Only their current rev's sight keys
        // matter (a re-judge is always of the current rev): older ones go, so a busy chat item does not pile them up.
        const live = new Map()
        for (const [source, id, rev] of livePairs) live.set(itemKey(source, id), { source, id, rev: typeof rev === 'string' ? h(rev).slice(0, 16) : null })
        const today = Number(dayOf(now))
        for (const k of keys) {
          // Ledger days: `d:<yyyymmdd>:…` 3 days, `u:<yyyymmdd>:…` 14 days (compared as dates, not numbers).
          if (k.startsWith('d:') || k.startsWith('u:')) {
            const d = k.slice(2, 10)
            const keepDays = k.startsWith('d:') ? 3 : 14
            if (!/^\d{8}$/.test(d) || daysBetween(d, String(today)) > keepDays) await app.delete(k).catch(() => {})
            continue
          }
          if (k.startsWith('cl:')) {
            const m = Number(k.slice(k.lastIndexOf(':') + 1))
            if (!Number.isFinite(m) || minute - m > CLAIM_STALE_MIN) await app.delete(k).catch(() => {})
          } else if (k.startsWith('fb:')) groups.fb.push(k)
          else if (k.startsWith('i:')) groups.i.push(k)
          else if (k.startsWith('s:')) groups.s.push(k)
          else if (k.startsWith('k:')) groups.k.push(k)
        }
        // An item record goes with its action ledger keys (`ax:`), which only it lists.
        const drop = async (k, v) => {
          await app.delete(k).catch(() => {})
          if (k.startsWith('i:') && isObj(v) && Array.isArray(v.ax)) for (const e of v.ax) if (typeof e === 'string') await app.delete(`ax:${e.split(':')[0]}`).catch(() => {})
        }
        const kept = new Set()
        const seenAt = new Map()
        const sweep = async (list, cap, ageOf) => {
          const dated = []
          for (const k of list) {
            if (live.has(k)) {
              kept.add(k)
              const l = live.get(k)
              const v = await app.get(k).catch(() => undefined)
              const rec = recordOf(v, l.source, l.id)
              if (rec && now - rec.seen >= DAY) await app.set(k, { ...v, seen: now }).catch(() => {})
              continue
            }
            const v = await app.get(k).catch(() => undefined)
            const at = ageOf(v)
            seenAt.set(k, at)
            if (now - at > LIFETIME) await drop(k, v)
            else dated.push([k, at, v])
          }
          dated.sort((a, b) => b[1] - a[1])
          for (const [k] of dated.slice(0, cap)) kept.add(k)
          for (const [k, , v] of dated.slice(cap)) await drop(k, v)
        }
        await sweep(groups.i, KEEP.items, (v) => (isObj(v) ? num(v.seen) : 0))
        // Sight keys, against the key list's 1 MiB: one per (item, rev, project), so they outgrow the records. A sight
        // key goes with its item's record; a live item keeps only its current rev's; an item no window has shown for
        // FB_IDLE_MS (live items' `seen` is refreshed by every window's prune) is not re-judged, so its keys go; and past
        // FB_MAX the least recently seen items' go. A window never treats a rev it took from the cache as news anyway
        // (engine), so these keys guard other windows and restarts only. A live item with no record keeps its current
        // rev's too: the read rule's placement writes a sight and no record (engine.js), and that sight is what keeps a
        // model verdict made later for the rev (the switch off, unread again) from acting on it as news.
        const fbKept = []
        for (const k of groups.fb) {
          const [, item, rev] = k.split(':')
          const ik = `i:${item}`
          const l = live.get(ik)
          const at = l ? now : seenAt.get(ik) || 0
          if ((!kept.has(ik) && !l) || (l && l.rev && rev !== l.rev) || (!l && now - at > FB_IDLE_MS)) await app.delete(k).catch(() => {})
          else fbKept.push([k, at])
        }
        if (fbKept.length > FB_MAX) {
          fbKept.sort((a, b) => b[1] - a[1])
          for (const [k] of fbKept.slice(FB_MAX)) await app.delete(k).catch(() => {})
        }
        await sweep(groups.s, KEEP.senders, (v) => (isObj(v) ? num(v.at) : 0))
        await sweep(groups.k, KEEP.keys, (v) => (isObj(v) && Array.isArray(v.items) && v.items[0] ? num(v.items[0].at) : 0))
      } catch (e) {
        log.warn(`store: prune: ${why(e)}`)
      } finally {
        pruning = null
      }
    })()
    return pruning
  }

  /**
   * The (source, id, rev) of the items in this window's feeds, for prune; null until the feeds are known (no prune
   * runs before). Set by the plugin.
   */
  let liveItems = () => null
  const setLive = (fn) => {
    if (typeof fn === 'function') liveItems = fn
  }

  return { setLive, sight, judgedIn, getItem, verdictFor, putVerdict, addAx, noteRead, jiraItems, senderCounts, markFailed, touch, noteSender, noteJira, claim, release, baseline, getIns, setIns, versions, version, getModel, setModel, appendLog, readLog, prune, countRequest, requestsToday }
}

/** A verdict without its text (only the newest one keeps it). */
function stripText(v) {
  const out = { ...v }
  for (const f of TEXT_FIELDS) delete out[f]
  return out
}

module.exports = { createStore, recordOf, verdictOf, itemKey, senderKey, jiraKey, claimBase, baselineKey, KEEP, LIFETIME, CLAIM_MS, PRUNE_EVERY, FB_MAX, FB_IDLE_MS }
