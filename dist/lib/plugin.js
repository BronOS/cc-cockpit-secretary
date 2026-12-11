'use strict'
// One window's Secretary: the wiring of ctx to lib/ (feeds, store, model, engine, the provided service, the page,
// `ccc secretary`). `start(ctx, opts)` returns the instance so tests can run two windows in one process; `opts`
// replaces the clock, `fetch` and the tag randomness (tests only).
//
// The settings (`model` in app storage: provider, Claude model and effort, URL, model name, first-run reads) and
// the instructions (`ins` in app storage for all projects, `ins` in this project's storage) are read at start,
// after every save made here, and once a minute (a save in another window): a change of the instructions or the
// model gives a new basis, and the engine re-judges with the rows kept meanwhile.
//
// Autopilot sessions (sessions.js) hang off three places: a verdict's playbook pick through the actor, the feeds'
// changes (updates into an open tab) and `ctx.sessions.onChange`, plus the minute pass. Without `ctx.sessions` they
// do nothing and every pick stays "would start".

const { createSources } = require('./sources')
const { createStore } = require('./store')
const { createModel, configOf, CLAUDE_MODELS, CLAUDE_EFFORTS, KEY_SECRET } = require('./model')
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
const { DEFAULT_TEXT, MAX_BYTES, merge, validate } = require('./instructions')
const { schemaOf, checkAnswer } = require('./answer')
const { systemOf, userOf, freshTags, zone } = require('./prompt')
const cli = require('./cli')
const { isObj, own, realClock, why } = require('./util')

const fsp = require('node:fs/promises')
const os = require('node:os')

const ANNOTATE = 'inbox-annotate'
const FEED = 'inbox-feed'
const ARMED_KEY = 'armed'
const ARMED_LIVES = 3
const MAX_KEY = 4096
const REFRESH_MS = 60000

function start(ctx, opts = {}) {
  const clock = opts.clock || realClock
  const log = ctx.log || { info() {}, warn() {}, error() {} }
  const disposers = []
  const projectStorage = ctx.storage && typeof ctx.storage.get === 'function' ? ctx.storage : null
  const store = createStore(ctx.appStorage, projectStorage, { clock, log })
  const isRunTab = createRunTab(projectStorage)

  let cfg = configOf(undefined)
  let texts = { global: DEFAULT_TEXT, project: '' }
  let effective = merge(DEFAULT_TEXT, '')

  const model = createModel(() => cfg, {
    exec: (argv, o) => ctx.exec(argv, o),
    fetch: opts.fetch || ((...a) => globalThis.fetch(...a)),
    secrets: ctx.secrets,
    clock,
    log,
    dataDir: ctx.dataDir,
  })

  const modelKey = () => (cfg.provider === 'claude' ? `claude:${cfg.claudeModel}:${cfg.claudeEffort}` : `other:${cfg.model}`)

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
    notify,
    clock,
    log,
    projectDir: ctx.projectDir || '',
    fs: opts.fs,
    home: opts.home,
    randomBytes: opts.randomBytes,
  })
  const actor = createActor({
    store,
    ledger,
    sources: () => sources,
    effective: () => engine.effective(),
    baselineOf: (pid) => engine.baselineOf(pid),
    readPolicy: () => readPolicy(ctx.appStorage),
    notify,
    sessions,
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
    clock,
    log,
    rand: opts.rand,
  })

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

  corrections = createCorrections({ store, engine, actor, ledger, clock, log })
  provider = createProvider({ engine, ledger, actor, corrections, emit: (event, data) => ctx.services.emit(PLACEMENT, event, data), status: () => ({ text: statusText() }), log })

  /** The policy and the undo records again (another window's change); re-place what moved. */
  async function refreshActing() {
    actor.setPolicy(await readPolicy(ctx.appStorage))
    const watched = new Set(engine.keys())
    const changed = await ledger.refresh((source, id) => watched.has(`${source}\u0000${id}`))
    for (const c of changed) provider.show(`${c.source}\u0000${c.id}`)
    provider.refreshAll()
  }

  /** Read the settings and both texts again; tell the engine when what a verdict rests on changed. */
  async function refresh() {
    const before = `${modelKey()}\u0000${effective.text}\u0000${effective.ok}`
    const firstRunBefore = cfg.firstRun
    try {
      cfg = configOf(await store.getModel())
      const g = await store.getIns('global')
      const p = projectStorage ? await store.getIns('project') : null
      texts = { global: g ? g.text : DEFAULT_TEXT, project: p ? p.text : '' }
      effective = merge(texts.global, texts.project)
      if (!effective.ok) log.warn(`instructions: cannot be read (${effective.errors.length} problems); nothing is judged`)
    } catch (e) {
      log.warn(`settings: ${why(e)}`)
    }
    const after = `${modelKey()}\u0000${effective.text}\u0000${effective.ok}`
    if (after !== before) await engine.rebasis()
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
    void store.prune()
    if (set) {
      sources = createSources(set, {
        log,
        clock,
        onChange: (pluginId) => {
          void engine.reconcile(pluginId)
          // An open tab hears of its item's new rev from the feed, whichever window judges it.
          sessions.onFeed(pluginId)
        },
      })
      await sources.start().catch(() => log.warn('feeds: start failed'))
    }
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
      void refresh().finally(() => {
        if (!stopped) tick()
      })
    }, REFRESH_MS)
  }
  tick()
  disposers.push(() => {
    stopped = true
    if (timer !== null) clock.clearTimeout(timer)
  })

  // ---- instructions, for the CLI and the page ----

  const instructions = {
    async get(level) {
      if (level === 'global') return texts.global
      if (level === 'project') return texts.project
      return effective.ok ? effective.text : `${effective.text}\n\n# Problems (nothing is judged until they are fixed)\n${effective.errors.map((e) => `- ${e}`).join('\n')}`
    },
    async set(level, text) {
      if (typeof text !== 'string') return { ok: false, errors: ['no text'] }
      if (Buffer.byteLength(text) > MAX_BYTES) return { ok: false, errors: [`over ${MAX_BYTES / 1024} KB`] }
      if (level === 'project' && !projectStorage) return { ok: false, errors: ['this window has no project storage'] }
      const empty = level === 'project' && !text.trim()
      const v = empty ? { ok: true, errors: [] } : validate(text, level, level === 'project' ? texts.global : texts.project)
      if (!v.ok) return { ok: false, errors: v.errors }
      const version = await store.setIns(level, empty ? '' : text)
      await refresh()
      return { ok: true, version, groups: effective.groups.map((g) => g.id) }
    },
    versions: (level) => store.versions(level),
    async revert(level, n) {
      const v = await store.version(level, n)
      if (!v) return { ok: false, errors: [`no version ${n}`] }
      return instructions.set(level, v.text)
    },
  }

  const status = async () => {
    const p = actor.policy()
    return { provider: model.describe(), firstRun: cfg.firstRun, trial: !p || !p.ok || p.trial, policyOk: !!(p && p.ok), chip: statusText(), engine: engine.status(), sessions: sessions.status() }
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
        readLog: () => store.readLog(),
        policy: async () => policyView(),
        isRunTab,
        stop: (runId, tabId) => sessions.stop(runId, tabId),
      })
    )
  )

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
      list: list.map((r) => ({ name: r.name, link: !!r.link, invalid: !!r.invalid || !PLAYBOOK.test(r.name), mode: p && p.ok && p.playbooks[r.name] ? p.playbooks[r.name].mode : 'investigate' })),
    }
  }

  // ---- the settings page (one page, app scope) ----

  if (ctx.settingsPage && typeof ctx.settingsPage.onOpen === 'function') {
    disposers.push(ctx.settingsPage.onOpen((page) => openPage(page)))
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
      let keySet = false
      try {
        keySet = typeof (await ctx.secrets.get(KEY_SECRET)) === 'string'
      } catch {}
      const versions = { global: await store.versions('global'), project: projectStorage ? await store.versions('project') : [] }
      const recent = (await store.readLog()).filter((e) => (e.would && e.would.length) || (e.refused && e.refused.length)).slice(-30).reverse()
      return {
        state: {
          policy: policyView(),
          recent: recent.map((e) => ({ at: e.at, title: e.title, group: e.keep && e.group === effective.special ? e.keep : e.group, would: e.would || [], refused: (e.refused || []).map((r) => r.note), why: e.why })),
          done: ledger.recent(30).map((r) => ({ at: r.at, title: r.title, action: r.action, undone: r.undone !== undefined })),
          config: cfg,
          choices: { claudeModels: CLAUDE_MODELS, claudeEfforts: CLAUDE_EFFORTS },
          keySet,
          describe: model.describe(),
          instructions: { global: texts.global, project: texts.project, hasProject: !!projectStorage, ok: effective.ok, errors: effective.errors, groups: effective.groups.map((g) => g.id) },
          versions,
          status: engine.status(),
          playbooks: await playbooksView(),
        },
      }
    }
    const reply = async (op, fn) => {
      try {
        post({ op, ...(await fn()) })
      } catch (e) {
        post({ op, error: why(e) })
      }
    }
    page.onMessage((m) => {
      if (!isObj(m)) return
      const op = own(m, 'op')
      if (op === 'hello' || op === 'state') return void reply('state', state)
      if (op === 'saveModel') {
        return void reply('saved', async () => {
          const next = configOf({ ...cfg, ...(isObj(own(m, 'config')) ? m.config : {}) })
          await store.setModel(next)
          await refresh()
          return state()
        })
      }
      if (op === 'savePolicy') {
        // The one writer of the policy: this handler, on the app-scope page. The times are stamped here, never taken
        // from the page; nextPolicy keeps only known switches. Its own op, so the model fields are not redrawn.
        return void reply('savedPolicy', async () => {
          if (page.scope !== 'app') return { error: 'refused' }
          const patch = own(m, 'patch')
          if (!isObj(patch)) return { error: 'bad request' }
          actor.setPolicy(await writePolicy(ctx.appStorage, patch, clock.now()))
          provider.refreshAll()
          return state()
        })
      }
      if (op === 'setKey') {
        return void reply('saved', async () => {
          const k = own(m, 'key')
          if (typeof k !== 'string' || !k.trim() || k.length > MAX_KEY) return { error: 'the key is empty or too long' }
          await ctx.secrets.set(KEY_SECRET, k.trim())
          return state()
        })
      }
      if (op === 'clearKey') {
        return void reply('saved', async () => {
          await ctx.secrets.delete(KEY_SECRET)
          return state()
        })
      }
      if (op === 'test') {
        // The fields as shown are saved first, so Test checks what the person sees.
        return void reply('test', async () => {
          if (isObj(own(m, 'config'))) {
            await store.setModel(configOf({ ...cfg, ...m.config }))
            await refresh()
          }
          return { ...(await test()), ...(await state()) }
        })
      }
      if (op === 'saveIns') {
        return void reply('savedIns', async () => {
          const level = own(m, 'level') === 'project' ? 'project' : 'global'
          const r = await instructions.set(level, own(m, 'text'))
          return { result: r, ...(await state()) }
        })
      }
      if (op === 'revert') {
        return void reply('savedIns', async () => {
          const level = own(m, 'level') === 'project' ? 'project' : 'global'
          const r = await instructions.revert(level, Number(own(m, 'n')))
          return { result: r, ...(await state()) }
        })
      }
    })
  }

  /** The page's Test: the health check, then one tiny made-up item judged with the instructions in force. */
  async function test() {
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
    get sources() {
      return sources
    },
    sessions,
    /** Resolves once this window's session claims are released (deactivate returns it: main gives it 5 s). */
    dispose() {
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      engine.dispose()
      if (sources) sources.dispose()
      return sessions.dispose()
    },
  }
}

module.exports = { start, ANNOTATE, FEED, ARMED_LIVES, KEY_SECRET }
