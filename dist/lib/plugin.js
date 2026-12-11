'use strict'
// One window's Secretary: the wiring of ctx to lib/ (feeds, store, model, engine, the provided service, the page,
// `ccc secretary`). `start(ctx, opts)` returns the instance so tests can run two windows in one process; `opts`
// replaces the clock, `fetch` and the tag randomness (tests only).
//
// The settings (`model` in app storage: the list of model servers, its connectionId, first-run reads) and the
// instructions (`ins` in app storage for all projects, `ins` in this project's storage) are read at start, after
// every save made here, and once a minute (a save in another window): a change of the instructions gives a new basis,
// and the engine re-judges with the rows kept meanwhile. The model's part of the basis is the list's connectionId,
// kept through every edit of the list, so switching or editing servers never re-judges. The minute tick also
// re-checks the failed servers (model.js `recheck`).
//
// Autopilot sessions (sessions.js) hang off three places: a verdict's playbook pick through the actor, the feeds'
// changes (updates into an open tab) and `ctx.sessions.onChange`, plus the minute pass. Without `ctx.sessions` they
// do nothing and every pick stays "would start".

const { createSources } = require('./sources')
const { createStore } = require('./store')
const { createModel, configOf, storedOf, serversFrom, readKey, writeKey, clearKey, sigOf, legacyKeyOf, baseUrl, urlProblem, CLAUDE_MODELS, CLAUDE_EFFORTS, KEY_SECRET, MAX_SERVERS, NAME_MAX, displayName, labelOf, sendsToOf } = require('./model')
const { createEngine } = require('./engine')
const { createRunTab } = require('./runtab')
const { createLedger } = require('./ledger')
const { readPolicy, writePolicy, PLAYBOOK } = require('./policy')
const { createSessions } = require('./sessions')
const { DEFAULT_FOLDER, folderOf, listPlaybooks } = require('./autopilot/playbooks')
const { createActor } = require('./actor')
const { createHistory } = require('./history')
const { createCorrections } = require('./corrections')
const { createProvider, SERVICE: PLACEMENT } = require('./provider')
const { DAILY_ITEMS } = require('./ledger')
const { DEFAULT_TEXT, MAX_BYTES, merge, validate, restGroupOf } = require('./instructions')
const { schemaOf, checkAnswer } = require('./answer')
const { systemOf, userOf, freshTags, zone } = require('./prompt')
const cli = require('./cli')
const { createLookups } = require('./lookups')
const { createWatch } = require('./watch')
const { createCases } = require('./cases')
const { createEval } = require('./eval')
const { createImprove } = require('./improve')
const { jiraKeysOf } = require('./engine')
const { namedEntry, groupNames, actionLabel } = require('./names')
const { isObj, own, realClock, why, withTimeout } = require('./util')

const fsp = require('node:fs/promises')
const os = require('node:os')

const ANNOTATE = 'inbox-annotate'
const FEED = 'inbox-feed'
const ARMED_KEY = 'armed'
const ARMED_LIVES = 3
const MAX_KEY = 4096
const REFRESH_MS = 60000
const JIRA = 'jira'
const CASE_CONTENT_MS = 15000
const RELATED_MAX = 5

function start(ctx, opts = {}) {
  const clock = opts.clock || realClock
  const log = ctx.log || { info() {}, warn() {}, error() {} }
  const disposers = []
  const projectStorage = ctx.storage && typeof ctx.storage.get === 'function' ? ctx.storage : null
  const store = createStore(ctx.appStorage, projectStorage, { clock, log })

  let cfg = configOf(undefined)
  let texts = { global: DEFAULT_TEXT, project: '' }
  let effective = merge(DEFAULT_TEXT, '')

  const modelDeps = {
    exec: (argv, o) => ctx.exec(argv, o),
    fetch: opts.fetch || ((...a) => globalThis.fetch(...a)),
    secrets: ctx.secrets,
    clock,
    log,
    dataDir: ctx.dataDir,
  }
  const model = createModel(() => cfg, {
    ...modelDeps,
    // The stored settings, read at each request: a save in another window takes effect before this one's refresh.
    fresh: () => store.getModel(),
    changed: () => void refresh(),
    // A failed server is checked again at its time, not at the next minute tick.
    timers: true,
  })

  // The model's part of every verdict's basis: one id for the whole list of servers (Oleg, 2026-12-11: "it could use
  // connection ID instead"), so a failover, a return to the first server or an edit of the list never re-judges. A
  // config migrated from 0.1.2 has 0.1.2's model key as its id, so its verdicts stay valid.
  const modelKey = () => cfg.connectionId
  /** What the servers are: an edit (not of a name) wakes the engine with its model state reset, as a basis change did. */
  const serversSig = () => JSON.stringify(cfg.servers.map((e) => [e.id, sigOf(e)]))

  let sources = null
  const ledger = createLedger(ctx.appStorage, { clock, log })
  // Filled below: the engine, the actor and the provider call each other through these late bindings.
  let engine = null
  let provider = null
  let corrections = null
  const notify = (text) => (typeof ctx.notify === 'function' ? ctx.notify(text, { title: 'Secretary' }) : undefined)
  const sessions = createSessions({
    sessions: ctx.sessions,
    appStorage: ctx.appStorage,
    storage: projectStorage,
    settings: () => ctx.settings,
    readPolicy: () => readPolicy(ctx.appStorage),
    sources: () => sources,
    appendLog: (entries) => store.appendLog(entries),
    // A row whose notes changed in the sessions part (another window runs its item's session).
    onRow: (key) => provider && provider.show(key),
    // The `autopilot` service (v1, as Autopilot provides it): one event, `started`, for a plugin that tells the person.
    started: (data) => ctx.services.emit('autopilot', 'started', data),
    notify,
    clock,
    log,
    projectDir: ctx.projectDir || '',
    fs: opts.fs,
    home: opts.home,
    randomBytes: opts.randomBytes,
    // Defined below; asked only once a session is about to open.
    readRule: () => readRule(),
  })
  // The run-tab refusal reads the sessions part's memory first (right from before a tab's open(), and when a save
  // failed), then the stored records.
  /**
   * "Already read items always go to Rest": a schema switch (app scope; `ctx.settings` is replaced on a save, so read
   * fresh). It applies where a row is shown (provider.js) and at the actor's gate (gates.js), never where an item is
   * judged: the model still judges read items, the verdicts and the cache are as without it, and so are the basis and
   * the saved corrections' re-check. `readRule()`: the Rest group's id while the switch is on and the instructions in
   * force have a group named Rest (restGroupOf), else null (off, or nothing to place in: it does nothing).
   */
  const readRest = () => !!(ctx.settings && ctx.settings.app && ctx.settings.app.readToRest === true)
  const readRule = () => (readRest() && engine ? restGroupOf(engine.effective()) : null)
  /** For status and the page: on, the Rest group's id and its name as written (null while there is none). */
  const readRestView = () => {
    const e = engine ? engine.effective() : null
    const rest = readRule()
    return { on: readRest(), rest, name: rest ? ((e.groups || []).find((g) => g.id === rest) || {}).name || rest : null }
  }
  const isRunTab = createRunTab(projectStorage, (tabId) => sessions.runTabOf(tabId))
  const actor = createActor({
    store,
    ledger,
    // This project's tag (as the engine's): which project acted, beside the basis it decided under.
    projectTag: require('./util').h(ctx.projectDir || '').slice(0, 8),
    sources: () => sources,
    effective: () => engine.effective(),
    baselineOf: (pid) => engine.baselineOf(pid),
    readPolicy: () => readPolicy(ctx.appStorage),
    readRule,
    notify,
    sessions,
    clock,
    log,
  })
  /**
   * A used service's provider and handle, resolved on every call (a pick or a reload changes them), or null: not
   * declared in this app, nobody provides it, or the call threw. Lookups then say "unavailable".
   */
  const usedService = (name) => {
    try {
      if (typeof ctx.services.provider !== 'function' || typeof ctx.services.use !== 'function') return null
      const pluginId = ctx.services.provider(name)
      if (typeof pluginId !== 'string' || !pluginId) return null
      return { pluginId, handle: ctx.services.use(name) }
    } catch {
      return null
    }
  }
  /** Other items in this window's feeds naming `key` (not the item itself), for a lookup's "Other items naming it". */
  const related = (key, source, id) => {
    const out = []
    for (const k of engine.keys()) {
      if (out.length >= RELATED_MAX) break
      const i = k.indexOf('\u0000')
      const e = engine.entry(k.slice(0, i), k.slice(i + 1))
      if (!e || (e.it.source === source && e.it.id === id) || !jiraKeysOf(e.it.item).includes(key)) continue
      out.push({ label: e.it.label, title: e.it.item.title, time: e.it.time, group: e.verdict ? e.verdict.group : null })
    }
    return out
  }
  // Calendar days and earlier parts stay off in v1 (their trial did not pay): only Jira issues are looked up.
  const lookups = createLookups({
    jira: () => usedService(JIRA),
    sources: () => sources,
    related,
    calendar: () => null,
    flags: { calendar: false, earlier: false },
    clock,
    log,
  })
  const history = createHistory({ store, ledger, memory: (source, id) => (provider ? provider.memoryOf(source, id) : null) })
  engine = createEngine({
    emit: (event, data) => ctx.services.emit(ANNOTATE, event, data),
    sources: () => sources,
    store,
    model,
    decide: (a) => actor.decide(a),
    preview: (it, v) => actor.preview(it, v),
    history,
    onShow: (key) => provider && provider.show(key),
    onClear: (list) => provider && provider.clear(list),
    onReadFlip: (it) => store.noteRead(it.source, it.id, it.rev),
    instructions: async () => effective,
    modelKey,
    firstRun: () => cfg.firstRun,
    projectDir: ctx.projectDir || '',
    lookups,
    clock,
    log,
    rand: opts.rand,
  })
  // No Inbox, no work: the watch asks Jira nothing until Inbox collected this window's annotations.
  const watch = createWatch({ engine, jira: () => (engine.status().collected ? usedService(JIRA) : null), lookups, clock, log })

  // ---- saved corrections: Wrong? saves a case; a Save re-checks them (once, when nothing else waits) ----

  const cases = createCases({
    dir: ctx.dataDir,
    content: async (pluginId, id) => {
      const handle = sources ? sources.handle(pluginId) : null
      if (!handle || typeof handle.content !== 'function') return null
      return withTimeout(handle.content(id), CASE_CONTENT_MS, `${pluginId} content`, clock)
    },
    clock,
    log,
  })
  const evalStorage = projectStorage || ctx.appStorage
  const evals = createEval({
    cases,
    model,
    effective: () => effective,
    tag: () => evalTag(),
    // Nothing due to be judged and the model is not known to be down. After a Save its state reads "unknown"
    // until the next request (the live queue may be empty: corrected rows are not re-judged), so "ready" would wait
    // for ever. An item waiting out its retry is not due: one answer that never validates held a run for ~36 minutes.
    idle: () => {
      const s = engine.status()
      return s.due === 0 && s.model.state !== 'down' && s.model.state !== 'misconfigured'
    },
    storage: evalStorage,
    clock,
    log,
  })
  const improve = createImprove({ sessions: ctx.sessions, cases, storage: evalStorage, clock, log })
  /**
   * Wrong?'s case, saved in the background; with "Improve with Claude" ticked, a Claude tab opens on it, focused: it
   * reads the outsider's case and may save, so the person is put in front of it.
   */
  const savedCases = {
    add: async (seed) => {
      const id = await cases.add(seed)
      if (id && seed.improve) await improve.open(id, { focus: true })
      return id
    },
  }

  /** The header chip: the model's state first, then the day's limit, then what the actions are doing. */
  function statusText() {
    const s = engine.status()
    const p = actor.policy()
    if (s.model.state === 'down') return 'model down'
    if (s.model.state === 'misconfigured') return 'model not set up'
    if (actor.paused()) return 'paused for today'
    if (!p || !p.ok) return 'settings unreadable: nothing runs'
    if (p.trial) return `trial · ${s.today.would} would-do today`
    return `on · ${s.today.did} acted today`
  }

  corrections = createCorrections({ store, engine, actor, ledger, cases: savedCases, clock, log })
  provider = createProvider({ engine, ledger, actor, corrections, readRule, emit: (event, data) => ctx.services.emit(PLACEMENT, event, data), status: () => ({ text: statusText() }), log })

  /** The policy and the undo records again (another window's change); re-place what moved. */
  async function refreshActing() {
    actor.setPolicy(await readPolicy(ctx.appStorage))
    const watched = new Set(engine.keys())
    const changed = await ledger.refresh((source, id) => watched.has(`${source}\u0000${id}`))
    for (const c of changed) provider.show(`${c.source}\u0000${c.id}`)
    provider.refreshAll()
  }

  /**
   * What a re-check's result rests on: the servers and the instructions in force (a result under others is stale). Not
   * the connectionId: the saved corrections measure the models, so an edit of the list re-checks them, as a model change
   * did in 0.1.2. One server: 0.1.2's model key, so a migrated, unedited list keeps 0.1.2's tag (not stale). Two or
   * more: each server's whole base URL and model (sigOf), so two servers on one origin, swapped, are another tag.
   */
  const evalModels = () => (cfg.servers.length === 1 ? legacyKeyOf(cfg.servers[0]) : JSON.stringify(cfg.servers.map(sigOf)))
  const evalTag = () => require('./util').h(`${evalModels()}\u0000${effective.text}\u0000${effective.ok}`).slice(0, 16)

  /**
   * Read the settings and both texts again; tell the engine when what a verdict rests on changed. `o.savedFrom`: the
   * eval tag before this window's own Save (the page's, or `ccc`'s here), whose re-check this window starts.
   */
  // One refresh at a time: a minute's tick (or the model's `changed`) that read the old state before a Save's own
  // refresh would otherwise finish after it, see a change with no Save of its own and cancel that Save's re-check.
  let refreshing = Promise.resolve()
  function refresh(o = {}) {
    const p = refreshing.catch(() => {}).then(() => refreshNow(o))
    refreshing = p
    return p
  }
  async function refreshNow(o = {}) {
    const before = `${modelKey()}\u0000${effective.text}\u0000${effective.ok}`
    const serversBefore = serversSig()
    const tagBefore = evalTag()
    const firstRunBefore = cfg.firstRun
    try {
      cfg = configOf(await store.getModel())
    } catch (e) {
      // Not the defaults: a failed read would otherwise switch this window to Claude for a minute.
      log.warn(`settings: model: ${why(e)}`)
    }
    try {
      const g = await store.getIns('global')
      const p = projectStorage ? await store.getIns('project') : null
      texts = { global: g ? g.text : DEFAULT_TEXT, project: p ? p.text : '' }
      effective = merge(texts.global, texts.project)
      if (!effective.ok) log.warn(`instructions: cannot be read (${effective.errors.length} problems); nothing is judged`)
    } catch (e) {
      log.warn(`settings: ${why(e)}`)
    }
    const after = `${modelKey()}\u0000${effective.text}\u0000${effective.ok}`
    // A servers edit alone keeps the basis: rebasis then only resets the engine's model state (a server fixed on the page
    // is asked at once, not after the old one's backoff) and wakes it.
    if (after !== before || serversSig() !== serversBefore) await engine.rebasis()
    // The saved corrections are re-checked once after a Save, in the window that saved: with Claude these are real
    // turns, and every open project window re-checking every change spent them many times over. Other windows show
    // their last result as stale (its tag is not today's) with Re-check beside it. Compared with the tag from before
    // the write, so a minute's refresh that read the new text first does not swallow the Save's re-check.
    if (o.savedFrom !== undefined && o.savedFrom !== evalTag() && cases.count() > 0) evals.start({ runs: 1, reason: 'save' })
    // Changed elsewhere: a re-check running here is for the old text or model and would be dropped at its end; stop
    // it now rather than spend its turns (a draft's run is for its own text and goes on).
    else if (evalTag() !== tagBefore && o.savedFrom === undefined) evals.cancelSaved()
    await refreshActing().catch((e) => log.warn(`acting: ${why(e)}`))
    // Which items are judged is decided per source in reconcile, so a First run reads change goes through it.
    if (cfg.firstRun !== firstRunBefore) await engine.reconcileAll()
  }

  let set = null
  try {
    set = ctx.services.useAll(FEED)
  } catch (e) {
    log.warn(`useAll(${FEED}): ${why(e)}`)
  }
  // `base`: the settings and the engine; `ready`: the feeds too. A snapshot() waits only for `base`, so a slow
  // source never holds up Inbox's collect.
  const base = (async () => {
    await refresh()
    await engine.start()
    // Inbox asks for a snapshot when it notices the provider; a sync right after the start covers a reload it missed.
    provider.sync()
  })()
  const ready = (async () => {
    await base
    store.setLive(() => engine.liveItems())
    void store.prune()
    if (set) {
      sources = createSources(set, {
        log,
        clock,
        onChange: (pluginId) => {
          // The read rule follows the feed's read state: the engine shows nothing new when only that flips (same rev), so
          // the source's rows are placed again here once it has taken the change.
          void engine
            .reconcile(pluginId)
            .then(() => {
              if (!readRule()) return
              for (const k of engine.keys()) if (k.startsWith(`${pluginId}\u0000`)) provider.show(k)
            })
            .catch(() => {})
          // An open tab hears of its item's new rev from the feed, whichever window judges it.
          sessions.onFeed(pluginId)
        },
      })
      await sources.start().catch(() => log.warn('feeds: start failed'))
    }
    if (!stopped) watch.start()
  })()

  // Armed as in bronos.fm: a collector's snapshot() sets 3 lives in the project's storage, each start without one
  // uses one; at 0 Secretary waits for a snapshot() again. A project without Inbox never reads a full item.
  let asked = false
  if (projectStorage) {
    projectStorage.get(ARMED_KEY).then(
      (v) => {
        if (asked) return
        const lives = Number.isInteger(v) ? Math.min(Math.max(v, 0), ARMED_LIVES) : 0
        if (lives === 0) return
        projectStorage.set(ARMED_KEY, lives - 1).catch((e) => log.warn(`storage: ${why(e)}`))
        log.info(`armed: starting without a snapshot() call (${lives - 1} more such starts)`)
        ready.then(() => engine.arm())
      },
      (e) => log.warn(`storage: ${why(e)}`)
    )
  }

  ctx.services.provide(PLACEMENT, {
    describe: () => provider.service.describe(),
    snapshot: async () => {
      await base
      return provider.service.snapshot()
    },
    memory: (arg) => provider.service.memory(arg),
    rowAction: async (ref, action, data) => {
      await base
      return provider.service.rowAction(ref, action, data)
    },
  })

  // No methods: the `autopilot` service is its `started` event (sessions.js), as Autopilot's is.
  ctx.services.provide('autopilot', {})

  ctx.services.provide(ANNOTATE, {
    describe: async () => ({ label: 'Secretary' }),
    features: async () => [],
    snapshot: async () => {
      if (!asked) {
        asked = true
        if (projectStorage) projectStorage.set(ARMED_KEY, ARMED_LIVES).catch((e) => log.warn(`storage: ${why(e)}`))
      }
      await base
      return engine.snapshot()
    },
  })

  // A save in another window: read again once a minute (on the plugin's clock, so tests drive it).
  let timer = null
  let stopped = false
  const tick = () => {
    timer = clock.setTimeout(() => {
      if (stopped) return
      void sessions.tick(true)
      // After the refresh, so an edited list is re-checked with its new fields.
      void refresh()
        .then(() => model.recheck())
        .catch((e) => log.warn(`model recheck: ${why(e)}`))
        .finally(() => {
          if (!stopped) tick()
        })
    }, REFRESH_MS)
  }
  tick()
  disposers.push(() => {
    stopped = true
    if (timer !== null) clock.clearTimeout(timer)
  })

  // A save of the schema settings (the read rule's switch): every row placed again now (refreshActing's refreshAll), not
  // at the next minute. No model request and no basis change.
  if (typeof ctx.onSettingsChange === 'function') {
    const off = ctx.onSettingsChange(() => {
      if (!stopped) void refresh().catch((e) => log.warn(`settings: ${why(e)}`))
    })
    disposers.push(off)
  }

  // ---- instructions, for the CLI and the page ----

  const instructions = {
    async get(level) {
      if (level === 'global') return texts.global
      if (level === 'project') return texts.project
      return effective.ok ? effective.text : `${effective.text}\n\n# Problems (nothing is judged until they are fixed)\n${effective.errors.map((e) => `- ${e}`).join('\n')}`
    },
    /** `by`: 'page' only from the settings page's handler; every other caller (`ccc`) is 'cli'. */
    async set(level, text, by = 'cli') {
      if (typeof text !== 'string') return { ok: false, errors: ['no text'] }
      if (Buffer.byteLength(text) > MAX_BYTES) return { ok: false, errors: [`over ${MAX_BYTES / 1024} KB`] }
      if (level === 'project' && !projectStorage) return { ok: false, errors: ['this window has no project storage'] }
      const empty = level === 'project' && !text.trim()
      const v = empty ? { ok: true, errors: [] } : validate(text, level, level === 'project' ? texts.global : texts.project)
      if (!v.ok) return { ok: false, errors: v.errors }
      const savedFrom = evalTag()
      const version = await store.setIns(level, empty ? '' : text, by)
      // refresh() starts the re-check of the saved corrections (lowest priority, after the live re-judge; a newer
      // Save replaces the run; never awaited: the answer is the save's).
      await refresh({ savedFrom })
      return { ok: true, version, groups: effective.groups.map((g) => g.id) }
    },
    versions: (level) => store.versions(level),
    async revert(level, n, by = 'cli') {
      const v = await store.version(level, n)
      if (!v) return { ok: false, errors: [`no version ${n}`] }
      return instructions.set(level, v.text, by)
    },
  }

  const status = async () => {
    const p = actor.policy()
    const requestsToday = await store.requestsToday().catch(() => null)
    // `provider`: the server in use (0.1.2's shape); `servers`: every one, with its warning state (no key, no text).
    const { servers, ...provider } = model.describe()
    return { now: clock.now(), requestsToday, provider, servers, firstRun: cfg.firstRun, readRest: readRestView(), trial: !p || !p.ok || p.trial, policyOk: !!(p && p.ok), chip: statusText(), engine: engine.status(), sessions: sessions.status() }
  }
  /** `why`: the engine's account plus what the gates say on the row now and what ran for this rev. */
  const explainOf = (source, id) => {
    const e = engine.explain(source, id)
    if (!e) return null
    const entry = engine.entry(source, id)
    const p = actor.policy()
    return {
      ...e,
      policy: !p || !p.ok ? 'unreadable' : p.trial ? 'trial' : 'on',
      notes: entry && entry.verdict ? actor.notesFor(entry, engine.basis()) : [],
      // Where the row is shown now, when the read rule places it (else null).
      readRule: provider.readRuled(`${source}\u0000${id}`) ? provider.placementOf(`${source}\u0000${id}`).group : null,
      done: entry ? ledger.liveFor(source, id, entry.it.rev).map((r) => r.action) : [],
    }
  }
  const policyView = () => {
    const p = actor.policy()
    const list = sources ? sources.list() : []
    return { ok: !!(p && p.ok), trial: !p || p.trial, dailyItems: DAILY_ITEMS, sources: list.map((v) => ({ pluginId: v.pluginId, label: v.desc.label, ...(p && p.ok ? p.sources[v.pluginId] || { act: true, sessions: false } : { act: false, sessions: false }) })) }
  }

  disposers.push(
    ctx.cli.register('secretary', (argv, call) =>
      cli.run(argv, call, {
        status,
        instructions,
        explain: (source, id) => explainOf(source, id),
        // Group names as the instructions write them and actions in words (the stored log keeps ids).
        readLog: async () => (await store.readLog()).map((e) => namedEntry(e, effective)),
        policy: async () => policyView(),
        isRunTab,
        stop: (runId, tabId) => sessions.stop(runId, tabId),
        evalStart,
        evalStatus,
        caseOf: (id) => {
          const c = cases.read(id)
          return c ? { c, user: evals.userText(c) } : null
        },
      })
    )
  )

  /**
   * A re-check from `ccc secretary eval`: the saved text, or a draft of one level (`draft: { level, text }`) merged
   * with the other level and checked as a Save checks it; nothing is saved.
   */
  function evalStart({ runs, draft }) {
    if (!cases.count()) return { started: false, why: 'there are no saved corrections yet (Wrong? on a row saves one)' }
    if (!draft) return evals.start({ runs, reason: 'cli' })
    if (draft.level === 'project' && !projectStorage) return { started: false, why: 'this window has no project storage' }
    const v = validate(draft.text, draft.level, draft.level === 'project' ? texts.global : texts.project)
    if (!v.ok) return { started: false, why: `the draft cannot be read: ${v.errors.join('; ')}` }
    const eff = draft.level === 'project' ? merge(texts.global, draft.text) : merge(draft.text, texts.project)
    return evals.start({ runs, reason: 'cli', effective: eff })
  }
  const evalStatus = async () => ({ cases: cases.count(), ...(await evals.status()) })

  /**
   * A Recent decisions row: `group` is the id of the group it shows in (the keep group while a filing waits), `would`
   * the action ids; `groupName` and `wouldLabels` beside them for display (the name as written, "Mark read", "File").
   */
  function recentRow(e, groupName) {
    const group = e.keep && e.group === effective.special ? e.keep : e.group
    const would = e.would || []
    return { at: e.at, title: e.title, group, groupName: groupName(group), would, wouldLabels: would.map(actionLabel), refused: (e.refused || []).map((r) => r.note), why: e.why }
  }

  /** The Saved corrections card: counts, the last result and the run in progress; never a case's text. */
  async function correctionsView() {
    const s = await evalStatus()
    // `stale`: the result is for another text or model than today's (a Save in another window): "changed since".
    const last = s.last ? { at: s.last.at, runs: s.last.runs, right: s.last.right, counted: s.last.counted, flaky: s.last.flaky.length, wrong: s.last.wrong.length, stale: !!s.stale } : null
    return {
      count: s.cases,
      last,
      running: s.running ? { runs: s.running.runs, done: s.running.done, total: s.running.total } : null,
      // Claude on the person's subscription: a re-check spends turns. One per case after a Save, three on Re-check.
      turns: (model.current() || cfg.servers[0]).type === 'claude' ? { save: evals.cost(1), recheck: evals.cost(3) } : null,
      wrong: s.last ? s.last.wrong.slice(0, 20).map((id) => caseRow(id)).filter(Boolean) : [],
    }
  }
  /** One case on the card: its title and where it came from, for Open. */
  function caseRow(id) {
    const c = cases.read(id)
    if (!c) return null
    const name = groupNames(effective)
    const not = c.expected.not || []
    return { id, title: typeof c.item.title === 'string' ? c.item.title.slice(0, 200) : '', source: c.source.label, expected: c.expected.group, expectedName: name(c.expected.group), file: c.expected.file, not, notLabels: not.map(actionLabel) }
  }
  /** Open: the case's item at its source (the feed's own Open), when the item is still in this window's feeds. */
  async function openCase(id) {
    const c = cases.read(id)
    if (!c) return { error: 'no such saved correction' }
    const handle = sources ? sources.handle(c.source.pluginId) : null
    if (!handle || !engine.entry(c.source.pluginId, c.item.id)) return { error: 'that item is not in your feeds now' }
    await withTimeout(handle.act(c.item.id, 'open'), CASE_CONTENT_MS, `${c.source.pluginId} act`, clock)
    return {}
  }

  /**
   * The Playbooks card: the files in the folder and each one's mode from the policy (Investigate when none was chosen).
   * A name the instructions cannot use (the policy's pattern) or a link is listed so the person sees why it never runs.
   * `sessionsHere` is this window's project's setting, edited in This Project's settings, shown here as a hint.
   */
  async function playbooksView() {
    const app = (ctx.settings && ctx.settings.app) || {}
    const raw = app.playbooksFolder
    const f = folderOf(raw, opts.home || os.homedir())
    const p = actor.policy()
    const list = f.folder ? await listPlaybooks(opts.fs || fsp, f.folder).catch(() => []) : []
    const here = ((ctx.settings && ctx.settings.project) || {}).sessionsHere === true
    return {
      available: sessions.available,
      folder: typeof raw === 'string' ? raw : DEFAULT_FOLDER,
      problem: f.problem,
      sessionsHere: here,
      list: list.map((r) => ({ name: r.name, link: !!r.link, invalid: !!r.invalid || !PLAYBOOK.test(r.name), mode: p && p.ok && own(p.playbooks, r.name) ? own(p.playbooks, r.name).mode : 'investigate' })),
    }
  }

  // ---- the settings page (one page, app scope) ----

  if (ctx.settingsPage && typeof ctx.settingsPage.onOpen === 'function') {
    disposers.push(ctx.settingsPage.onOpen((page) => openPage(page)))
  }

  const CHANGED_ELSEWHERE = 'the instructions were changed elsewhere since this page read them: nothing was saved'
  const KEY_NO_URL = 'the page did not say which server the key is for: reload the page and set it again'
  const KEY_CLEAR_CHANGED_ELSEWHERE = 'this server was changed in another window since the page showed it, so its key was not cleared: check its URL and clear it again'
  /** Whether the URL a page showed names the stored server: the same origin (a key's tie), else the same text. */
  const sameServer = (shown, stored) => {
    const a = baseUrl(shown)
    const b = baseUrl(stored)
    if (a && b) return new URL(a).origin === new URL(b).origin
    return !a && !b && String(shown).trim() === String(stored).trim()
  }
  const KEY_CHANGED_ELSEWHERE = 'this server was changed in another window since the page showed it, so the key was not saved: check its URL and set the key again'
  const MODEL_CHANGED_ELSEWHERE = 'the model settings were changed elsewhere since this page read them: nothing was saved'
  /**
   * The model settings' base, as the page was given them: a hash of the stored settings (as read), so a page open since
   * before another window's change cannot write that window's choice back with its next save (it spreads every field).
   */
  const configBaseOf = (stored) => require('./util').h(JSON.stringify(configOf(stored))).slice(0, 16)
  /**
   * Whether the level's newest version is no longer the one the page edited (`base`: the version number it was given).
   * A page that sends no base is not checked (an older page); one that does never overwrites a newer `ccc` set.
   */
  async function movedSince(level, b) {
    if (b === undefined) return false
    const top = ((await store.versions(level))[0] || { n: 0 }).n
    return !(Number.isInteger(b) && b === top)
  }

  // Set key and Clear key, one at a time per server in this window (each reads the stored server, then writes; two
  // interleaved could tie one's key to the server the other read). Across windows the one-value write keeps a key and
  // its origin together; the last write wins.
  const keyLocks = new Map()
  function serialKey(id, fn) {
    const p = (keyLocks.get(id) || Promise.resolve()).catch(() => {}).then(fn)
    keyLocks.set(id, p)
    p.finally(() => {
      if (keyLocks.get(id) === p) keyLocks.delete(id)
    }).catch(() => {})
    return p
  }

  // 0.1.2's one-model fields: a page that knows only those reads and writes the first server through them.
  const LEGACY_FIELDS = ['provider', 'url', 'model', 'claudeModel', 'claudeEffort']
  const legacyFields = (e) => ({ provider: e.type, url: e.url, model: e.model, claudeModel: e.claudeModel, claudeEffort: e.claudeEffort })
  /** `first` with 0.1.2's fields from the page laid over it (anything off falls back as configOf does). */
  function legacyEntry(first, c) {
    const raw = { ...first }
    for (const k of LEGACY_FIELDS) if (own(c, k) !== undefined) raw[k] = own(c, k)
    raw.type = own(c, 'provider') !== undefined ? own(c, 'provider') : first.type
    return { ...configOf({ servers: [raw] }).servers[0] }
  }
  // Test's id for a server not saved yet: no key is stored under it (minted ids are "s" and hex).
  const TEST_ID = 'test'
  /** A stored server by id, read fresh; no id is the first (a page that knows only one key). */
  async function storedServer(id) {
    const cur = configOf(await store.getModel())
    if (id === undefined) return cur.servers[0]
    return cur.servers.find((e) => e.id === id) || null
  }

  function openPage(page) {
    let closed = false
    const post = (m) => {
      if (!closed) page.post(m)
    }
    page.onClose(() => {
      closed = true
    })
    const state = async () => {
      // Nothing before the settings were first read: a hello then posted the defaults, which a Save would write back.
      await base
      // The policy as stored now: another window's save shows here at once, not at this window's next minute.
      actor.setPolicy(await readPolicy(ctx.appStorage))
      // The model settings and the texts as stored now, not this window's copy (refreshed once a minute): a page
      // showing another window's old choice writes it back with its next Save or Test.
      let config = cfg
      let configUnread = false
      let configBase = null
      try {
        const stored = await store.getModel()
        config = configOf(stored)
        configBase = configBaseOf(stored)
      } catch {
        configUnread = true
      }
      // The versions before the texts: a Save landing between the two reads then pairs the new text with the old number,
      // and this page's next Save is refused (changed elsewhere); the other order paired the old text with the new
      // number, and that Save overwrote the new text.
      const versions = { global: await store.versions('global'), project: projectStorage ? await store.versions('project') : [] }
      const shown = { ...texts }
      try {
        const g = await store.getIns('global')
        const p = projectStorage ? await store.getIns('project') : null
        shown.global = g ? g.text : DEFAULT_TEXT
        shown.project = p ? p.text : ''
      } catch {}
      // Per server: its state in this window's list and its key: whether one is set and the origin it is tied to (not
      // secret), so the page can say when it is not this server's. Never the key.
      const describe = model.describe()
      const servers = []
      for (const e of config.servers) {
        // The words from the list as stored now (as `config`); the state from this window's list, only while it runs the
        // same fields (another window's edit shows as standby until this window's refresh).
        const mine = cfg.servers.find((x) => x.id === e.id)
        const live = mine && sigOf(mine) === sigOf(e) ? describe.servers.find((x) => x.id === e.id) : null
        const row = { id: e.id, type: e.type, name: displayName(e), label: labelOf(e), sendsTo: sendsToOf(e), state: live ? live.state : 'standby', ...(live && live.failed ? { failed: live.failed } : {}) }
        let keySet = false
        let keyServer = null
        try {
          const k = await readKey(ctx.secrets, e.id)
          // A flag and the origin only, never the key.
          keySet = k !== null
          keyServer = k && typeof k.origin === 'string' ? k.origin : null
        } catch {}
        servers.push({ ...row, keySet, keyServer })
      }
      // A verdict's would and refused, and a session's start (the ledger's done list has no session).
      const isStart = (e) => e.kind === 'session' && e.step === 'start'
      const groupName = groupNames(effective)
      const recent = (await store.readLog()).filter((e) => isStart(e) || (e.would && e.would.length) || (e.refused && e.refused.length)).slice(-30).reverse()
      return {
        state: {
          policy: policyView(),
          recent: recent.map((e) => (isStart(e) ? { at: e.at, title: e.title, kind: 'session', playbook: e.playbook, note: e.note } : recentRow(e, groupName))),
          // Ids for the page's logic, with the group's name as written and each action's label beside them for display.
          done: ledger.recent(30).map((r) => ({ at: r.at, title: r.title, action: r.action, actionLabel: actionLabel(r.action), undone: r.undone !== undefined })),
          // The list as stored, plus the first server in 0.1.2's fields for a page that knows only those.
          config: { servers: config.servers, firstRun: config.firstRun, ...legacyFields(config.servers[0]) },
          // Sent back as `base` with saveModel: a save over settings changed since is refused (`changed: true`).
          configBase,
          ...(configUnread ? { configUnread: true } : {}),
          choices: { claudeModels: CLAUDE_MODELS, claudeEfforts: CLAUDE_EFFORTS },
          limits: { maxServers: MAX_SERVERS, nameMax: NAME_MAX },
          servers,
          // The first server's key, for a page that knows only one.
          keySet: servers[0].keySet,
          keyServer: servers[0].keyServer,
          describe: (({ servers: _s, ...d }) => d)(describe),
          instructions: { global: shown.global, project: shown.project, hasProject: !!projectStorage, ok: effective.ok, errors: effective.errors, groups: effective.groups.map((g) => g.id), groupNames: Object.fromEntries(effective.groups.map((g) => [g.id, g.name || g.id])), special: effective.special || null },
          versions,
          status: { ...engine.status(), readRest: readRestView() },
          playbooks: await playbooksView(),
          corrections: await correctionsView(),
        },
      }
    }
    // `echo`: what the answer is for (`req`, the asking op, and the server `id` when it names one), on a thrown error
    // too: answers come back in the order they finish, not the order asked, so the page pairs them by this.
    const reply = async (op, fn, echo = {}) => {
      try {
        post({ op, ...echo, ...(await fn()) })
      } catch (e) {
        post({ op, ...echo, error: why(e) })
      }
    }
    page.onMessage((m) => {
      if (!isObj(m)) return
      const op = own(m, 'op')
      if (op === 'hello' || op === 'state') return void reply('state', state)
      const asked = { req: op, ...(typeof own(m, 'id') === 'string' ? { id: own(m, 'id').slice(0, 40) } : {}) }
      if (op === 'saveModel') {
        return void reply('saved', async () => {
          // Over the stored settings, not this window's copy; unreadable ones are not written over.
          const stored = await store.getModel()
          // A page that sends no base is not checked (an older page); one that does never overwrites a newer save.
          const b = own(m, 'base')
          if (b !== undefined && b !== configBaseOf(stored)) return { error: MODEL_CHANGED_ELSEWHERE, changed: true, ...(await state()) }
          const cur = configOf(stored)
          const c = isObj(own(m, 'config')) ? m.config : {}
          let servers = cur.servers
          if (own(c, 'servers') !== undefined) {
            const r = serversFrom(own(c, 'servers'), cur)
            if (r.error) return { error: r.error, ...(r.index !== undefined ? { index: r.index } : {}) }
            servers = r.servers
          } else if (LEGACY_FIELDS.some((k) => own(c, k) !== undefined)) {
            // A page that knows one model: its fields edit the first server only.
            const first = legacyEntry(cur.servers[0], c)
            const bad = first.type === 'other' ? urlProblem(first.url) : null
            if (bad) return { error: bad }
            servers = [first, ...cur.servers.slice(1)]
          }
          const firstRun = ['new', 'unread3d', 'all'].includes(own(c, 'firstRun')) ? own(c, 'firstRun') : cur.firstRun
          // The connectionId is the stored one, never the page's: an edit of the list keeps every verdict.
          const next = { connectionId: cur.connectionId, servers, firstRun }
          const savedFrom = evalTag()
          await store.setModel(storedOf(next))
          // A removed server's key goes with it, once the list without it is stored.
          for (const e of cur.servers) {
            if (servers.some((x) => x.id === e.id)) continue
            await serialKey(e.id, () => clearKey(ctx.secrets, e.id)).catch((err) => log.warn(`key of a removed server: ${why(err)}`))
          }
          await refresh({ savedFrom })
          return state()
        }, asked)
      }
      if (op === 'savePolicy') {
        // The one writer of the policy: this handler, on the app-scope page. The times are stamped here, never taken
        // from the page; nextPolicy keeps only known switches. Its own op, so the model fields are not redrawn.
        return void reply('savedPolicy', async () => {
          if (page.scope !== 'app') return { error: 'refused' }
          const patch = own(m, 'patch')
          if (!isObj(patch)) return { error: 'bad request' }
          try {
            actor.setPolicy(await writePolicy(ctx.appStorage, patch, clock.now()))
          } catch (e) {
            // Unreadable settings: nothing is saved (a save from the defaults would turn Act back on); the page says so.
            if (e && e.locked) return { error: e.message }
            throw e
          }
          provider.refreshAll()
          return state()
        })
      }
      if (op === 'setKey') {
        return void reply('saved', async () => {
          const k = own(m, 'key')
          if (typeof k !== 'string' || !k.trim() || k.length > MAX_KEY) return { error: 'the key is empty or too long' }
          const r = await serialKey(await lockId(), () => setKeyNow(k))
          return r || state()
        }, asked)
      }
      if (op === 'clearKey') {
        return void reply('saved', async () => {
          const r = await serialKey(await lockId(), async () => {
            const e = await storedServer(own(m, 'id'))
            if (!e) return { error: 'no such server: save it first' }
            // `url` as for Set key: a page open since before another window changed this row must not delete the key
            // that window set for the new server.
            if (typeof own(m, 'url') !== 'string') return { error: KEY_NO_URL }
            if (!sameServer(own(m, 'url'), e.url)) return { error: KEY_CLEAR_CHANGED_ELSEWHERE, changed: true, ...(await state()) }
            await clearKey(ctx.secrets, e.id)
            return null
          })
          return r || state()
        }, asked)
      }
      /** The server a key call is for, for its lock: the id sent, or the first server's (no id: the old page). */
      async function lockId() {
        if (own(m, 'id') !== undefined) return String(own(m, 'id'))
        const first = await storedServer(undefined)
        return first ? first.id : ''
      }
      /** Set key's work, one at a time per server (serialKey): null when done, else the answer. */
      async function setKeyNow(k) {
        // The key is tied to that server's URL as saved now (read fresh, not this window's copy): it goes to that
        // server only, never to another entry's, and only to that origin.
        const e = await storedServer(own(m, 'id'))
        if (!e) return { error: 'no such server: save it first' }
        const base = baseUrl(e.url)
        if (!base) return { error: 'save the server URL first: the key is tied to it' }
        // `url`: the server's URL as the page showed it (like the marketplace's `expect`). A page open since before
        // another window changed this row to another server would otherwise tie the key typed for the old one to the
        // new one, and the next request would send it there.
        const shown = baseUrl(own(m, 'url'))
        if (!shown) return { error: KEY_NO_URL }
        if (!sameServer(shown, base)) return { error: KEY_CHANGED_ELSEWHERE, changed: true, ...(await state()) }
        // The key and its origin in one value, one write: no moment, and no race of two Set keys, pairs one server's
        // key with another's origin.
        await writeKey(ctx.secrets, e.id, k.trim(), new URL(base).origin)
        return null
      }
      if (op === 'test') {
        // One server's fields as shown, tried alone without saving them: Test must not switch every window's list, and
        // it neither fails over nor touches the live list's warning state. The key is that stored server's (by id),
        // still tied to its origin, so a typed new server is tried without it.
        const index = Number.isInteger(own(m, 'index')) ? own(m, 'index') : undefined
        const raw = isObj(own(m, 'entry')) ? m.entry : null
        const echo = { id: raw && typeof own(raw, 'id') === 'string' ? own(raw, 'id').slice(0, 40) : null, ...(index !== undefined ? { index } : {}) }
        return void reply('test', async () => {
          const cur = configOf(await store.getModel())
          let entry
          if (raw) {
            const type = own(raw, 'type')
            if (type !== 'claude' && type !== 'other') return { ...echo, error: 'pick Claude or Other' }
            const known = cur.servers.find((e) => e.id === own(raw, 'id'))
            entry = { ...configOf({ servers: [{ ...raw, id: known ? known.id : TEST_ID }] }).servers[0] }
          } else entry = legacyEntry(cur.servers[0], isObj(own(m, 'config')) ? m.config : {})
          const bad = entry.type === 'other' ? urlProblem(entry.url) : null
          if (bad) return { ...echo, error: bad }
          // Always a model of its own: the window's carries its backoff, and Test answered "down" for up to 5 minutes
          // after the server was started.
          const tried = createModel({ connectionId: 'test', servers: [entry], firstRun: cur.firstRun }, modelDeps)
          return { ...echo, ...(await test(tried)), ...(await state()) }
        }, { req: op, ...echo })
      }
      if (op === 'recheck') {
        // Re-check: three runs of every saved correction, so a change reads as one only when the runs agree.
        return void reply('recheck', async () => ({ result: evalStart({ runs: 3, draft: null }), ...(await state()) }))
      }
      if (op === 'openCase') {
        return void reply('openCase', async () => {
          const id = own(m, 'id')
          if (typeof id !== 'string') return { error: 'bad request' }
          return openCase(id)
        })
      }
      if (op === 'saveIns') {
        return void reply('savedIns', async () => {
          const level = own(m, 'level') === 'project' ? 'project' : 'global'
          if (await movedSince(level, own(m, 'base'))) return { error: CHANGED_ELSEWHERE, changed: true, ...(await state()) }
          const r = await instructions.set(level, own(m, 'text'), 'page')
          return { result: r, ...(await state()) }
        })
      }
      if (op === 'revert') {
        return void reply('savedIns', async () => {
          const level = own(m, 'level') === 'project' ? 'project' : 'global'
          if (await movedSince(level, own(m, 'base'))) return { error: CHANGED_ELSEWHERE, changed: true, ...(await state()) }
          const r = await instructions.revert(level, Number(own(m, 'n')), 'page')
          return { result: r, ...(await state()) }
        })
      }
    })
  }

  /** The page's Test: the health check, then one tiny made-up item judged with the instructions in force. */
  async function test(model) {
    const t0 = clock.now()
    const health = await model.health()
    if (health.state !== 'ready') return { test: { health: { state: health.state, reason: health.reason || '' } } }
    if (!effective.ok) return { test: { health: { state: 'ready' }, judge: { ok: false, why: 'the instructions cannot be read' } } }
    const now = clock.now()
    const sent = { groups: effective.groups.map((g) => g.id), special: effective.special, keys: [], actions: [], round: 1 }
    const user = userOf({
      now,
      tz: zone(),
      tags: freshTags(),
      source: { label: 'Test', kind: 'mail' },
      item: { id: 'test', rev: '1', title: 'Lunch on Friday?', time: now - 600000, mentionsMe: false, read: false, from: { name: 'Sample Sender', address: 'sender@example.com' }, to: 'direct', labels: [], actions: [] },
      parts: [{ from: 'Sample Sender', time: now - 600000, text: 'Hi, are you free for lunch on Friday at noon?' }],
      offer: [],
    })
    const r = await model.judge({ system: systemOf(effective.text), user: user.text, schema: schemaOf(sent) })
    const ms = clock.now() - t0
    if (!r.ok) return { test: { health: { state: 'ready' }, judge: { ok: false, why: r.kind }, ms } }
    const c = checkAnswer(r.json, sent)
    return { test: { health: { state: 'ready' }, judge: c.ok ? { ok: true, group: c.answer.group, summary: c.answer.summary } : { ok: false, why: `answer: ${c.why}` }, ms } }
  }

  return {
    engine,
    ledger,
    actor,
    provider,
    store,
    model,
    instructions,
    ready,
    refresh,
    status,
    /** What the saved corrections' last result rests on (tests: a change of it reads the result as stale). */
    evalTag: () => evalTag(),
    get sources() {
      return sources
    },
    sessions,
    lookups,
    watch,
    cases,
    evals,
    improve,
    /** Resolves once this window's session claims are released (deactivate returns it: main gives it 5 s). */
    dispose() {
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      engine.dispose()
      model.dispose()
      watch.dispose()
      evals.cancel()
      if (sources) sources.dispose()
      return sessions.dispose()
    },
  }
}

module.exports = { start, ANNOTATE, FEED, ARMED_LIVES, KEY_SECRET }
