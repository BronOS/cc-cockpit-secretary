'use strict'
// Secretary's settings page: talks to dist/lib/plugin.js's page handler over ccPanel. The backend owns every write
// (the model settings, the key, the instructions); this page only shows what it gets and sends what the person did.
// Values are set with textContent and .value only.

;(function () {
  const $ = (id) => document.getElementById(id)
  let state = null
  let level = 'global'
  let drafts = { global: null, project: null }
  // The saved text last put in the box per level, and the levels whose saved text changed elsewhere (Claude, another
  // window) while the person was editing them here (logic.js insSync).
  const shown = { global: null, project: null }
  const stale = { global: false, project: false }
  // Per level: the version number of the saved text the person was last shown (in the box, or in the changed-elsewhere
  // banner), sent as `base` with Save and Revert so the host refuses one that would overwrite a newer version unseen
  // (`changed: true`); and whether the last Save or Revert was refused for that.
  const seen = { global: 0, project: 0 }
  const refused = { global: false, project: false }
  const topOf = (lvl) => ((state.versions && state.versions[lvl]) || [])[0] || null
  const topN = (lvl) => (topOf(lvl) ? topOf(lvl).n : 0)
  // The level each Save or Revert in flight was sent for, oldest first: its reply applies to that level, not to the
  // one shown when it comes back (the person may have switched meanwhile). Replies come in the order sent.
  const insAsks = []
  const LEVEL_NAME = { global: 'All projects', project: 'This project' }
  // Set from the reply's own ask: only the answer to Save model refills the model fields (logic.js refillModel).
  let ownSave = false
  // What each `saved` in flight answers, oldest first: Save model, or a server's Set key or Clear key (all three answer
  // `saved`). A key's answer goes on that server's own line, found from the row that asked, not from the reply.
  const savedAsks = []
  // The one Test in flight: the row that asked and whether it tried fields that differ from the saved ones. Held as the
  // row itself: the reply echoes no id for a server not saved yet, and its index is stale once the list is reordered.
  let testing = null
  const KEY_TEXT = { setKey: 'Key set.', clearKey: 'Key cleared.' }
  // Which card sent the last savePolicy (the Trial switch, a source's switch, a playbook's mode): its error shows there.
  let policyTarget = 'policyResult'
  const P = window.SecretaryPage

  const send = (m) => ccPanel.post(m)
  // A result line's text; `err` colours it as a failure.
  const say = (id, text, err = false) => {
    $(id).textContent = text
    $(id).classList.toggle('err', err)
  }
  const radio = (name) => (document.querySelector(`input[name="${name}"]:checked`) || {}).value

  function options(select, values, current) {
    select.textContent = ''
    for (const v of values) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = v
      if (v === current) o.selected = true
      select.appendChild(o)
    }
  }

  // The model fields: filled from the stored settings on the first state, after the page's own Save, after a refused
  // Save, and on a poll when nobody edited them (logic.js refillModel, modelSync). `modelSeen` is the stored version
  // they were filled from (sent as Save's base), `modelShown` what they held then, `modelMine` the person's values a
  // refused Save kept (shown again by Put back my values), `modelRestored` whether they are back.
  let modelSeen = null
  let modelShown = null
  let modelMine = null
  let modelRestored = false
  function renderModel() {
    fillModel(state.config)
    modelSeen = state.configBase
    modelShown = JSON.stringify(config())
  }
  function showModelStale() {
    $('modelStale').hidden = !modelMine
    if (!modelMine) return
    $('modelStaleText').textContent = P.modelStaleText(modelRestored)
    $('restoreModel').hidden = modelRestored
  }

  // ---- The servers (the Model card's list). The list is built only by fillModel (the refills above); everything a
  // state changes (badges, warnings, the key's badge, the top line) is written into the rows in place by renderServers,
  // matched by the host's id, so the 10 s poll never takes focus off a field or closes the entry the person opened.
  // A row's own words (name, summary, where items go) follow its fields as typed (refreshEntry).
  const list = () => $('servers')
  const entries = () => [...list().querySelectorAll(':scope > .entry')]
  const part = (li, name) => li.querySelector(`[data-part="${name}"]`)
  let rowSeq = 0
  const maxServers = () => (state && state.limits && state.limits.maxServers) || 5
  // A row's saved twin and its state, by the host's id (a new row has neither): never by position, so an unsaved move
  // keeps each server's key and warning on its own row.
  const savedOf = (li) => (li.dataset.id && state && state.config && Array.isArray(state.config.servers) ? state.config.servers.find((e) => e.id === li.dataset.id) : null) || null
  // The stored list the rows were last drawn from (fillModel): what Set key and Clear key act on (logic.js drawnTwin).
  let drawnServers = []
  const stateOf = (li) => (li.dataset.id && state && Array.isArray(state.servers) ? state.servers.find((e) => e.id === li.dataset.id) : null) || null

  function fields(li) {
    const f = {
      type: li.dataset.type,
      name: part(li, 'name').value.trim(),
      url: part(li, 'url').value.trim(),
      model: part(li, 'model').value.trim(),
      claudeModel: part(li, 'claudeModel').value,
      claudeEffort: part(li, 'claudeEffort').value,
    }
    // Only an id the host gave: a new row goes without one and the host mints it.
    return li.dataset.id ? { id: li.dataset.id, ...f } : f
  }
  const nameOf = (li) => fields(li).name || P.defaultName(fields(li))

  function buildEntry(e) {
    const li = $('entryTpl').content.firstElementChild.cloneNode(true)
    const key = `srv${++rowSeq}`
    li.dataset.key = key
    if (typeof e.id === 'string' && e.id) li.dataset.id = e.id
    li.dataset.type = e.type === 'claude' ? 'claude' : 'other'
    // Per-row ids, so each label, description and group names its own row's control.
    for (const n of li.querySelectorAll('[data-part]')) n.id = `${key}-${n.dataset.part}`
    for (const n of li.querySelectorAll('[data-for]')) n.htmlFor = `${key}-${n.dataset.for}`
    for (const n of li.querySelectorAll('[data-describedby]')) n.setAttribute('aria-describedby', n.dataset.describedby.split(' ').map((x) => `${key}-${x}`).join(' '))
    const seg = li.querySelector('.seg')
    seg.setAttribute('aria-labelledby', `${key}-lType`)
    for (const r of seg.querySelectorAll('input')) {
      r.name = `${key}-type`
      r.checked = r.value === li.dataset.type
    }
    const body = li.querySelector('.entry-body')
    body.id = `${key}-body`
    li.querySelector('.entry-toggle').setAttribute('aria-controls', body.id)
    part(li, 'name').value = e.name || ''
    part(li, 'url').value = e.url || ''
    part(li, 'model').value = e.model || ''
    options(part(li, 'claudeModel'), state.choices.claudeModels, e.claudeModel)
    options(part(li, 'claudeEffort'), state.choices.claudeEfforts, e.claudeEffort)
    // A row built while a Test runs (a refill) waits for it like the others.
    li.querySelector('.test').disabled = !!testing
    refreshEntry(li)
    return li
  }

  // A row's words from its fields as typed: its name (or the default name the host would show), the closed entry's
  // summary, where its items go, and the names on its move buttons.
  function refreshEntry(li) {
    const f = fields(li)
    const name = f.name || P.defaultName(f)
    li.querySelector('.entry-name').textContent = name
    li.querySelector('.entry-sum').textContent = P.entrySummary(f)
    li.querySelector('.sends-to').textContent = P.sendsToText({ selected: f.type, url: f.url })
    const base = f.type === 'other' ? P.baseUrl(f.url) : null
    part(li, 'name').placeholder = f.type === 'claude' ? 'Claude' : base ? new URL(base).host : 'Such as omarchy VM'
    for (const [cls, label] of [['up', `Move ${name} up`], ['down', `Move ${name} down`], ['remove', `Remove ${name}`]]) {
      const b = li.querySelector(`.moves .${cls}`)
      b.title = label
      b.setAttribute('aria-label', label)
    }
    showEntryKey(li)
  }

  // A row's key: its own state's keySet and keyServer and its saved twin's URL (logic.js keyLine), red when the server
  // refused it. A row not saved yet has no key to set: the host ties a key to a saved server.
  function showEntryKey(li) {
    const sv = stateOf(li)
    const saved = savedOf(li)
    const f = fields(li)
    const k = P.keyLine({ keySet: !!(sv && sv.keySet), keyServer: sv ? sv.keyServer : null, selected: f.type, url: f.url, savedUrl: saved ? saved.url : '', refused: !!(sv && sv.state === 'failed' && sv.failed && sv.failed.kind === 'auth') })
    const badge = li.querySelector('.key-state')
    badge.textContent = k.badge
    badge.className = `cc-badge ${k.tone} key-state`
    const note = saved ? k.note : 'Save model first: a key is tied to a saved server.'
    if (part(li, 'keyNote').textContent !== note) part(li, 'keyNote').textContent = note
    part(li, 'key').hidden = li.querySelector('.set-key').hidden = !saved
    // Clear only when there is a key to clear (a disabled Clear read as broken).
    li.querySelector('.clear-key').hidden = !(sv && sv.keySet)
  }

  function setOpen(li, open) {
    li.querySelector('.entry-toggle').setAttribute('aria-expanded', String(open))
    li.querySelector('.entry-body').hidden = !open
  }
  // One entry open at a time (Oleg's call): opening one closes the others.
  function openOnly(li) {
    for (const x of entries()) setOpen(x, x === li)
  }

  // Positions, the ends' unavailable moves and, for one server, the card without list chrome: from the list as it
  // stands on screen.
  function renumber() {
    const es = entries()
    es.forEach((li, i) => {
      li.querySelector('.pos').textContent = String(i + 1)
      li.querySelector('.up').setAttribute('aria-disabled', String(i === 0))
      li.querySelector('.down').setAttribute('aria-disabled', String(i === es.length - 1))
    })
    const single = es.length === 1
    list().classList.toggle('single', single)
    // One server is not a list: its fields are the card's own rows.
    if (single) list().setAttribute('role', 'none')
    else list().removeAttribute('role')
    // One server is always open (its fields are the card's rows); with more, the person may close them all.
    if (single) setOpen(es[0], true)
    $('keptHelp').hidden = single
    $('modelDesc').textContent = single
      ? 'Which model reads your items. Add a fallback server and Secretary uses it when this one does not work.'
      : 'Which model reads your items. Secretary tries these servers from the top and uses the first one that works.'
    const full = es.length >= maxServers()
    $('add').hidden = full
    $('addFull').hidden = !full
    $('addFull').textContent = `${maxServers()} servers is the most Secretary takes.`
    // An Undo that would go past the most is not offered until a server is removed.
    for (const b of list().querySelectorAll('.removed button')) b.hidden = full
    showNow()
  }

  function fillModel(c) {
    // The entry open before a refill stays open (by the host's id); the first one otherwise.
    const open = entries().find((li) => li.querySelector('.entry-toggle').getAttribute('aria-expanded') === 'true')
    const openId = open ? open.dataset.id : null
    const servers = Array.isArray(c.servers) && c.servers.length ? c.servers : [{ type: 'other', url: '', model: '', claudeModel: state.choices.claudeModels[0], claudeEffort: state.choices.claudeEfforts[0] }]
    list().replaceChildren(...servers.map(buildEntry))
    drawnServers = state.config && Array.isArray(state.config.servers) ? state.config.servers.map((e) => ({ id: e.id, url: e.url })) : []
    const es = entries()
    openOnly(es.find((li) => openId && li.dataset.id === openId) || es[0])
    $('firstRun').value = c.firstRun
    renumber()
    renderServers()
  }

  // Each state: every row's badge, warning and key line, and the top line, matched by the host's id. Text is written
  // only when it changed: the warnings and the top line are status regions, and the poll would read them again.
  function renderServers() {
    const servers = Array.isArray(state.servers) ? state.servers : []
    const inUse = servers.find((x) => x.state === 'inUse') || null
    const inUseAt = inUse ? servers.indexOf(inUse) : -1
    const now = Date.now()
    for (const li of entries()) {
      const sv = stateOf(li)
      const saved = savedOf(li)
      const base = saved && saved.type === 'other' ? P.baseUrl(saved.url) : null
      const host = base ? new URL(base) : null
      const b = P.serverBadge(sv)
      li.dataset.status = !b ? '' : sv.state === 'inUse' ? 'inuse' : 'warn'
      const st = li.querySelector('.state')
      const was = st.firstElementChild
      if (!b) st.textContent = ''
      else if (!was || was.textContent !== b.text || !was.classList.contains(b.tone)) st.replaceChildren(el('span', `cc-badge ${b.tone}`, b.text))
      const text = P.serverWarn(sv, { now, host: host ? host.host : null, loopback: !!host && P.isLoopback(host.hostname), inUse: inUse ? inUse.name : null, above: inUseAt >= 0 && servers.indexOf(sv) < inUseAt })
      const w = li.querySelector('.entry-warn')
      if (li.querySelector('.warn-text').textContent !== text) li.querySelector('.warn-text').textContent = text
      w.hidden = !text
      showEntryKey(li)
    }
    showNow()
  }

  // The top line over the list: which saved server is in use and what is wrong with the others (logic.js modelNow).
  // Not with one server on screen: its own warning says it, and the Trial card says whether the model works.
  let nowShown = ''
  function showNow() {
    if (!state) return
    const single = entries().length <= 1
    $('now').hidden = single
    if (single) return
    const n = P.modelNow({ servers: state.servers, status: state.status, now: Date.now() })
    const key = JSON.stringify(n)
    if (key === nowShown) return
    nowShown = key
    $('nowDot').className = `state-dot ${n.dot}`
    $('nowWho').textContent = n.who
    $('nowWhy').textContent = n.why
    $('now').classList.toggle('down', n.dot === 'down')
  }

  // Move the existing row (focus and typed values stay; moveBefore keeps the focus where the browser has it), animated
  // where the browser can and never with reduced motion, then say it once on the page's one status line.
  const place = (node, before) => (typeof list().moveBefore === 'function' ? list().moveBefore(node, before) : list().insertBefore(node, before))
  function reorder(update) {
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    let t = null
    if (!still && typeof list().startViewTransition === 'function') t = list().startViewTransition(update)
    else if (!still && typeof document.startViewTransition === 'function') t = document.startViewTransition(update)
    else update()
    // A quick second press skips the running transition (wanted: the update still runs); its promises then reject,
    // which is not an error.
    if (t) for (const done of [t.ready, t.finished]) if (done && typeof done.catch === 'function') done.catch(() => {})
  }
  function move(li, dir, btn) {
    // Everything read inside the update: with motion a view transition runs it later, and a second press before then
    // must move from where the first one left the row (read outside, both presses made the same move).
    reorder(() => {
      const es = entries()
      const i = es.indexOf(li)
      const j = i + dir
      if (i < 0 || j < 0 || j >= es.length) return
      if (dir < 0) place(li, es[j])
      else place(es[j], li)
      renumber()
      if (document.activeElement !== btn) btn.focus()
      $('announce').textContent = P.moveText(nameOf(li), j + 1, es.length)
      say('modelResult', 'The new order is used once you save the model.')
    })
  }
  // Remove: the row goes and an Undo takes its place, until the next Save or refill.
  function remove(li) {
    const name = nameOf(li)
    const row = el('li', 'removed')
    const undo = el('button', 'cc-ghost', 'Undo')
    undo.type = 'button'
    undo.setAttribute('aria-label', `Undo: put ${name} back`)
    row.append(el('span', '', `Removed ${name}.`), undo)
    list().insertBefore(row, li)
    li.remove()
    undo.addEventListener('click', () => {
      list().insertBefore(li, row)
      row.remove()
      // Back closed when another entry is open: one at a time.
      if (entries().some((x) => x !== li && x.querySelector('.entry-toggle').getAttribute('aria-expanded') === 'true')) setOpen(li, false)
      renumber()
      refreshEntry(li)
      if (entries().length === 1) li.querySelector('.seg input:checked').focus()
      else li.querySelector('.entry-toggle').focus()
      $('announce').textContent = `${name} is back.`
    })
    renumber()
    undo.focus()
    $('announce').textContent = `Removed ${name}. Undo is where it was.`
    say('modelResult', 'The change is used once you save the model.')
  }
  function addServer() {
    if (entries().length >= maxServers()) return
    const li = buildEntry({ type: 'other', url: '', model: '', name: '', claudeModel: state.choices.claudeModels[0], claudeEffort: state.choices.claudeEfforts[0] })
    list().append(li)
    renumber()
    openOnly(li)
    renderServers()
    part(li, 'url').focus()
    $('announce').textContent = `Server ${entries().length} added at the end.`
    say('modelResult', '')
  }
  // A server's own result line (Test, Set key, Clear key).
  const sayEntry = (li, text, err = false) => {
    const r = li.querySelector('.entry-result')
    r.textContent = text
    r.classList.toggle('err', err)
  }
  function testEntry(li) {
    if (testing) return
    const f = fields(li)
    testing = { li, id: typeof f.id === 'string' && f.id ? f.id.slice(0, 40) : null, unsaved: P.entryUnsaved(f, state && state.config && state.config.servers) }
    for (const b of list().querySelectorAll('.test')) b.disabled = true
    sayEntry(li, 'Testing…')
    send({ op: 'test', entry: f, index: entries().indexOf(li) })
  }

  // The servers' states, the Trial card (the mode as stored, so a refused save snaps it back; the status and Today lines,
  // logic.js heroStatus / heroToday) and where items go: every state.
  function renderStatus() {
    $('configNote').hidden = !state.configUnread
    renderServers()
    const trial = !!state.policy.trial
    $('trial').checked = trial
    $('hero').classList.toggle('live', !trial)
    $('trialHelp').textContent = P.trialHelp(trial)
    const h = P.heroStatus(state.status, state.describe)
    $('heroStatus').textContent = h.text
    $('heroDot').className = `state-dot ${h.dot}`
    // The read rule's warning, written only when it changes: rewriting a live region on every poll repeats it.
    const rw = P.restWarning(state.status)
    if ($('restWarnText').textContent !== rw) $('restWarnText').textContent = rw
    $('restWarn').hidden = !rw
    const t = P.heroToday(state.status)
    $('heroToday').textContent = t.text
    $('heroWaiting').hidden = !t.waiting
  }

  // The saved instructions changed elsewhere: an untouched level shows the new text, an edited one keeps the person's
  // text and says Save would replace the other version (with Load the saved text to take it instead).
  function syncIns() {
    const ins = state.instructions
    let redraw = false
    for (const lvl of ['global', 'project']) {
      const saved = lvl === 'project' ? ins.project : ins.global
      const mine = lvl === level ? $('text').value : drafts[lvl]
      // logic.js syncLevel: the banner or the box shows the newer text, so the next Save's base is its version.
      const r = P.syncLevel({ shown: shown[lvl], seen: seen[lvl], stale: stale[lvl], refused: refused[lvl], draft: drafts[lvl] }, { saved, top: topN(lvl), mine })
      shown[lvl] = r.shown
      seen[lvl] = r.seen
      stale[lvl] = r.stale
      refused[lvl] = r.refused
      drafts[lvl] = r.draft
      if (r.what === 'redraw' && lvl === level) redraw = true
    }
    if (redraw) renderIns()
    else showStale()
  }

  // The changed-elsewhere banner of the level shown: who changed it, and the saved text (the box keeps the person's).
  function showStale() {
    $('insStale').hidden = !stale[level]
    if (!stale[level]) return
    const top = topOf(level)
    $('insStaleText').textContent = P.staleText(top && top.by, refused[level])
    $('insTheirs').textContent = level === 'project' ? state.instructions.project : state.instructions.global
  }

  function renderIns() {
    const ins = state.instructions
    const projectRadio = document.querySelector('input[name="level"][value="project"]')
    projectRadio.disabled = !ins.hasProject
    $('scopeHelp').textContent = level === 'project'
      ? 'Added to the text for all projects, in this project only; its # Groups list, when it has one, replaces the global one.'
      : ins.hasProject ? 'Used in every project.' : 'Used in every project. This window has no project of its own.'
    const saved = level === 'project' ? ins.project : ins.global
    if (drafts[level] !== null) $('text').value = drafts[level]
    else {
      $('text').value = saved
      shown[level] = saved
      seen[level] = topN(level)
    }
    showStale()
    const list = $('insErrors')
    list.textContent = ''
    for (const e of ins.ok ? [] : ins.errors) {
      const li = document.createElement('li')
      li.textContent = e
      list.appendChild(li)
    }
    const vs = state.versions[level] || []
    const sel = $('versions')
    sel.textContent = ''
    for (const v of vs) {
      const o = document.createElement('option')
      o.value = String(v.n)
      const t = P.versionText(v, Date.now())
      o.textContent = t.text
      o.title = t.title
      sel.appendChild(o)
    }
    // No saved version yet: say so, not an empty picker beside a disabled Revert (QA S6).
    sel.hidden = $('revert').hidden = vs.length === 0
    $('noVersions').hidden = vs.length > 0
  }

  // Builds a list only when its data changed (logic.js dataKey): each reply and the 10 s poll call the renderers, and
  // rebuilding every time took the keyboard focus off a switch and closed an open dropdown. When a list must be built
  // again, focus goes back to the element with the same data-focus key. `built[name] = null` forces the next build.
  const built = {}
  function rebuild(name, data, build) {
    const key = P.dataKey(data)
    if (built[name] === key) return
    built[name] = key
    const a = document.activeElement
    const f = a && a.dataset ? a.dataset.focus : undefined
    build()
    if (f) {
      const n = document.querySelector(`[data-focus="${CSS.escape(f)}"]`)
      if (n) n.focus({ preventScroll: true })
    }
  }

  // An element with a class and text (text only, never markup).
  const el = (tag, cls, text) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }


  // Drawn from every state, each list built again only when its data changed (rebuild above).
  function renderPolicy() {
    const p = state.policy
    $('policyError').textContent = p.ok ? '' : "Secretary's settings cannot be read: nothing is acted on, and a change here is not saved. Reload the page and try again."
    rebuild('sources', p.sources, () => renderSources(p))
    $('limits').textContent = `"Act on its items" lets Secretary mark its items read when your instructions ask. Daily limits: ${p.dailyItems || 100} items acted on and 20 Autopilot sessions; at a limit, that kind of action pauses until tomorrow.`
    renderPlaybooks()
    // The day is in the key: at midnight "09:02" becomes "Yest 09:02" with no new data.
    rebuild('log', [state.recent, state.done, state.instructions.groupNames, state.instructions.special, P.dayOf(Date.now()), logAll], renderLog)
  }

  // One row per source in columns: its name, then a switch for acting on its items and one for starting sessions.
  // Each switch is a checkbox with role=switch and a name that says its source ("Act on Jira items").
  function renderSources(p) {
    const box = $('sources')
    box.textContent = ''
    if (!p.sources.length) {
      box.appendChild(el('li', 'empty', 'No plugin feeds your Inbox in this window yet.'))
      return
    }
    const head = el('li', 'cc-settings-item grid-head')
    head.setAttribute('aria-hidden', 'true')
    head.append(el('span', '', 'Source'), el('span', '', 'Act on its items'), el('span', '', 'Start Autopilot sessions'))
    box.appendChild(head)
    for (const s of p.sources) {
      const row = el('li', 'cc-settings-item')
      const cell = (key, on, label, patch) => {
        const l = el('label', 'cell')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.setAttribute('role', 'switch')
        cb.checked = on
        cb.dataset.focus = `${key}:${s.pluginId}`
        cb.addEventListener('change', () => policy('policyResult', { sources: { [s.pluginId]: patch(cb.checked) } }))
        l.append(cb, el('span', 'cell-label', label))
        return l
      }
      row.append(
        el('span', 'src', s.label),
        cell('act', s.act, `Act on ${s.label} items`, (v) => ({ act: v })),
        cell('ses', s.sessions, `Start sessions from ${s.label}`, (v) => ({ sessions: v })),
      )
      box.appendChild(row)
    }
  }

  // Recent decisions, one list newest first (logic.js logRows): a short time with the whole date on hover, the title
  // (cut, whole on hover) and the reason, the group as written, what it did or would do in a colour per kind. The
  // first LOG_FIRST rows, then "Show N more" (the host sends at most 30 of each kind; it has no paging).
  const LOG_FIRST = 12
  let logAll = false
  function renderLog() {
    const list = $('log')
    list.textContent = ''
    const rows = P.logRows(state.recent, state.done, state.instructions)
    if (!rows.length) list.appendChild(el('li', 'empty', 'Nothing yet. Decisions show here as items arrive.'))
    const now = Date.now()
    const shown = logAll ? rows : rows.slice(0, LOG_FIRST)
    shown.forEach((r, i) => {
      const row = document.createElement('li')
      if (i === LOG_FIRST) row.dataset.firstMore = ''
      const time = el('time', '', P.shortTime(r.at, now))
      time.dateTime = new Date(r.at).toISOString()
      time.title = P.fullTime(r.at)
      const two = el('span', 'two')
      const t = el('span', 't', r.title)
      t.title = r.title
      two.appendChild(t)
      if (r.why) {
        const why = el('span', 'why', r.why)
        why.title = r.why
        two.appendChild(why)
      }
      const acts = el('span', 'acts')
      for (const a of r.acts) acts.appendChild(el('span', `act ${a.kind}`, a.text))
      const tags = el('span', 'tags')
      tags.append(el('span', 'grp', r.group), acts)
      row.append(time, two, tags)
      list.appendChild(row)
    })
    const rest = rows.length - shown.length
    $('logMore').hidden = rest <= 0
    $('showMore').textContent = `Show ${rest} more`
  }

  // A mode per playbook, into the policy through the same handler as the switches; Investigate until the person picks
  // Act. A link or a name the instructions cannot use is listed with why it never runs.
  function renderPlaybooks() {
    const pb = state.playbooks || { available: false, list: [], folder: '' }
    const desc = $('pbDesc')
    desc.textContent = ''
    if (pb.folder) {
      const code = document.createElement('code')
      code.textContent = pb.folder
      desc.append('What an Autopilot session may do: each is playbooks/<name>.md in the Playbooks folder at the top of this page, ', code, '.')
    } else desc.textContent = 'What an Autopilot session may do. Set the Playbooks folder at the top of this page to use them.'
    const notes = []
    if (pb.problem) notes.push(pb.problem)
    if (!pb.available) notes.push('This cc-cockpit cannot open sessions for Secretary: a playbook pick only says "would start".')
    else if (!pb.sessionsHere) notes.push('Sessions are off in this project. Turn on "Start Autopilot sessions here" in Settings › This Project › Secretary.')
    const box = $('pbNotice')
    box.textContent = ''
    for (const n of notes) box.appendChild(el('div', '', n))
    box.hidden = !notes.length
    rebuild('playbooks', pb.list, () => renderPlaybookList(pb))
  }

  function renderPlaybookList(pb) {
    const box = $('playbooks')
    box.textContent = ''
    if (!pb.list.length) {
      box.appendChild(el('li', 'empty', 'No playbooks in the folder. Add playbooks/<name>.md files there, then name them under # Autopilot.'))
      return
    }
    for (const r of pb.list) {
      const row = el('li', 'cc-settings-item')
      const name = el('span', 'pb')
      const code = document.createElement('code')
      code.textContent = r.name
      name.appendChild(code)
      if (r.link || r.invalid) {
        name.appendChild(el('span', 'cc-settings-help warn', r.link ? 'Never read: it is a link.' : 'Never runs: a name may use only a-z, 0-9 and -, start with a letter and be at most 40 long.'))
        row.append(name, el('span', '', ''))
        box.appendChild(row)
        continue
      }
      // Investigate | Act as native radios (arrow keys move the pick), saved on change.
      const seg = el('span', 'seg')
      seg.setAttribute('role', 'radiogroup')
      seg.setAttribute('aria-label', `${r.name} mode`)
      for (const [value, label] of [['investigate', 'Investigate'], ['act', 'Act']]) {
        const l = document.createElement('label')
        const input = document.createElement('input')
        input.type = 'radio'
        input.name = `pb:${r.name}`
        input.value = value
        input.checked = (r.mode || 'investigate') === value
        // The value is in the focus key: a rebuild puts the focus back on this radio, not the group's first.
        input.dataset.focus = `pb:${r.name}:${value}`
        input.addEventListener('change', () => { if (input.checked) policy('pbResult', { playbooks: { [r.name]: { mode: value } } }) })
        l.append(input, label)
        seg.appendChild(l)
      }
      row.append(name, seg)
      box.appendChild(row)
    }
  }

  // The Saved corrections card: the head line (logic.js corrSummary), what a Save and a Re-check spend with Claude, and
  // each case the last re-check got wrong with Open. Open and Re-check send a case id or nothing. A title is text.
  function renderCorrections() {
    const c = state.corrections
    $('corrSection').hidden = !c
    if (!c) return
    $('corrLast').textContent = P.corrSummary(c, (at) => P.shortTime(at, Date.now()))
    $('recheck').disabled = !c.count || !!c.running
    // A result from before a change elsewhere: Re-check is the thing to do, so it is the primary button then.
    $('recheck').classList.toggle('cc-primary', !!(c.last && c.last.stale) && !c.running)
    // With Claude every replay is a turn on the person's subscription: say what a Save and a Re-check spend.
    $('turns').hidden = !c.turns || !c.count
    if (c.turns) $('turns').textContent = `With Claude, a Save of the instructions re-checks the saved corrections: ${c.turns.save} turns; Re-check: ${c.turns.recheck} turns.`
    rebuild('corrections', c.wrong, () => renderWrongCases(c.wrong))
  }

  function renderWrongCases(wrong) {
    const list = $('corrWrong')
    list.textContent = ''
    const special = state.instructions && state.instructions.special
    for (const r of wrong) {
      const row = el('li', 'cc-settings-item')
      const two = el('span', 'two')
      const t = el('span', 't', r.title)
      t.title = r.title
      two.append(t, el('span', 'cc-settings-help', P.caseHelp(r, special)))
      const open = el('button', '', 'Open')
      open.type = 'button'
      open.dataset.focus = `open:${r.id}`
      open.setAttribute('aria-label', `Open: ${r.title}`)
      open.addEventListener('click', () => send({ op: 'openCase', id: r.id }))
      row.append(two, open)
      list.appendChild(row)
    }
  }

  // A policy change: the same savePolicy message as before; `target` is where its error will show.
  function policy(target, patch) {
    policyTarget = target
    send({ op: 'savePolicy', patch })
  }

  // The whole list as on screen, in its order (removed rows are not in it), and First run: what Save model sends.
  function config() {
    return { servers: entries().map(fields), firstRun: $('firstRun').value }
  }

  // The row a key's ask came from, wherever it is now (found by id once the list was redrawn).
  const rowOf = (ask) => (ask.li && ask.li.isConnected ? ask.li : entries().find((x) => x.dataset.id === ask.id)) || null

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    // An error goes beside the control that asked (logic.js errorTarget) and stays until that control's next answer;
    // the 10 s poll clears only the top box, which holds the poll's own failures.
    const target = m.op === 'savedPolicy' ? policyTarget : P.errorTarget(m.op)
    const box = ['error', 'trialResult', 'policyResult', 'pbResult'].includes(target)
    // A `saved` answers one ask in flight, named by the host's echo (logic.js takeAnswer): Save model, or one server's
    // Set key or Clear key. Only Save model's answer refills the fields (a key's would throw away a URL typed but not
    // saved yet).
    const ask = m.op === 'saved' ? P.takeAnswer(savedAsks, m) : null
    const keyAsk = ask && ask.what !== 'save' ? ask : null
    if (ask) ownSave = ask.what === 'save'
    // A Save refused because it changed elsewhere says so in its note or banner, not as a bare error line. A Test's and
    // a key's answer go on that server's own line (below).
    if (m.error && target !== null && !keyAsk && !(m.changed && (m.op === 'savedIns' || m.op === 'saved'))) say(target, box ? String(m.error) : `Failed: ${String(m.error)}`, true)
    else if (!m.error && target !== null && !keyAsk && (box || target === 'modelResult')) say(target, '')
    // A switch the backend refused shows what the person clicked: the next state must draw the stored value again.
    if (m.op === 'savedPolicy' && m.error) {
      built.sources = built.playbooks = null
      if (state) renderStatus()
    }
    if (m.op === 'saved' && m.error) {
      ownSave = false
      // Refused for settings saved in another window: keep the person's values to put back, before the refill below.
      if (!keyAsk && m.changed && m.state) modelMine = config()
      // A server's field the host refused (`index`, in the order sent): open that server so its fields are in sight.
      const bad = !keyAsk && Number.isInteger(m.index) ? entries()[m.index] : null
      if (bad) {
        openOnly(bad)
        bad.scrollIntoView({ block: 'nearest' })
      }
    }
    if (m.state) {
      const first = !state
      state = m.state
      if (first) {
        $('loading').hidden = true
        $('main').hidden = false
      }
      if (m.op === 'saved' && m.error && m.changed && !keyAsk) {
        modelRestored = false
        renderModel()
        // Beside Save too: the note sits at the top of the card, out of sight from the button at its foot.
        say('modelResult', 'Not saved: changed in another window (see the top of Model).', true)
      } else if (P.refillModel({ first, op: m.op, ownSave })) {
        if (m.op === 'saved') modelMine = null
        renderModel()
      } else if (P.modelSync({ base: state.configBase, seen: modelSeen, edited: JSON.stringify(config()) !== modelShown }) === 'redraw') renderModel()
      showModelStale()
      if (m.op === 'saved' && !m.error) {
        if (keyAsk) {
          const li = rowOf(keyAsk)
          if (li) sayEntry(li, KEY_TEXT[keyAsk.what])
        } else say('modelResult', P.savedServersText((state.servers || []).map((x) => x.name)))
        ownSave = false
      }
      if (first) renderIns()
      // A save answers through its own branch below; any other state may carry text saved elsewhere.
      else if (m.op !== 'savedIns') syncIns()
      renderStatus()
      renderPolicy()
      renderCorrections()
    }
    // A key's refusal on its own server's row, found by id after the state above: a refusal for a row another window
    // changed (`changed: true`) carries the state, which may have redrawn the list.
    if (keyAsk && m.error) {
      const li = rowOf(keyAsk)
      if (li) sayEntry(li, `Failed: ${String(m.error)}`, true)
      else say('modelResult', `Failed: ${String(m.error)}`, true)
    }
    if (m.op === 'recheck' && m.result) say('corrResult', m.result.started ? 'Started.' : `Not started: ${m.result.why}`, !m.result.started)
    if (m.op === 'openCase' && !m.error) say('corrResult', '')
    // The level this savedIns answers (insAsks); `away` when the person has switched to the other level since.
    const lvl = m.op === 'savedIns' ? (insAsks.length ? insAsks.shift() : level) : level
    const away = lvl !== level ? ` (${LEVEL_NAME[lvl]})` : ''
    if (m.op === 'savedIns' && m.error && !m.changed && away) say('insResult', `Failed${away}: ${String(m.error)}`, true)
    if (m.op === 'savedIns' && m.changed && m.state) {
      // Refused: newer text was saved elsewhere. The person's text stays in the box; the banner shows the saved one,
      // and the next Save (with that version as base) replaces it.
      refused[lvl] = true
      syncIns()
      if (away) say('insResult', `Not saved${away}: it was changed elsewhere. Switch back to see it.`, true)
      else if (!stale[lvl]) say('insResult', 'Not saved: it was changed elsewhere, and the box now shows the saved text.', true)
      else say('insResult', '')
    }
    if (m.op === 'test') {
      // Every reply re-enables Test, an error's too; the result goes on the row that asked (the host echoes its id, a
      // thrown error's too), wherever it is now.
      const t = testing && (m.id === undefined || (m.id || null) === testing.id) ? testing : null
      testing = null
      for (const b of list().querySelectorAll('.test')) b.disabled = false
      if (t && t.li.isConnected) {
        const text = P.testText(m, state && state.instructions && state.instructions.groupNames)
        sayEntry(t.li, t.unsaved && !m.error ? `Tested with the values on screen (not saved). ${text}` : text, !!m.error || !(m.test && m.test.health && m.test.health.state === 'ready'))
      }
    }
    if (m.op === 'savedIns' && m.result) {
      if (m.result.ok) {
        drafts[lvl] = null
        stale[lvl] = refused[lvl] = false
        const names = (m.state || state).instructions.groupNames
        say('insResult', `Saved as version ${m.result.version}${away}. Groups in force: ${m.result.groups.map((g) => P.groupName(g, names)).join(', ')}.`)
        if (away) {
          // The other level's box is not on screen: it shows the saved text when the person switches back.
          shown[lvl] = lvl === 'project' ? state.instructions.project : state.instructions.global
          seen[lvl] = topN(lvl)
        } else renderIns()
      } else if (away) {
        say('insResult', `Not saved${away}: ${m.result.errors.join('; ')}`, true)
      } else {
        const list = $('insErrors')
        list.textContent = ''
        for (const e of m.result.errors) {
          const li = document.createElement('li')
          li.textContent = e
          list.appendChild(li)
        }
        say('insResult', 'Not saved.', true)
      }
    }
  })

  // The servers' controls, one listener for the whole list (rows come and go). An edit takes "Saved." away: it
  // describes the fields as saved.
  list().addEventListener('click', (e) => {
    const li = e.target.closest('.entry')
    const b = e.target.closest('button')
    if (!li || !b) return
    if (b.classList.contains('entry-toggle')) {
      if (b.getAttribute('aria-expanded') === 'true') setOpen(li, false)
      else openOnly(li)
    } else if (b.classList.contains('up') && b.getAttribute('aria-disabled') !== 'true') move(li, -1, b)
    else if (b.classList.contains('down') && b.getAttribute('aria-disabled') !== 'true') move(li, 1, b)
    else if (b.classList.contains('remove') && entries().length > 1) remove(li)
    else if (b.classList.contains('test')) testEntry(li)
    else if (b.classList.contains('set-key')) {
      const k = part(li, 'key').value
      if (!k.trim()) return
      // The saved URL as the row was drawn goes with the key (logic.js keyTarget, drawnTwin); a row with no saved
      // server to tie it to says so instead.
      const t = P.keyTarget(fields(li), P.drawnTwin(drawnServers, li.dataset.id))
      if (t.why) return void sayEntry(li, t.why, true)
      part(li, 'key').value = ''
      savedAsks.push({ what: 'setKey', li, id: li.dataset.id })
      send({ op: 'setKey', id: li.dataset.id, key: k, url: t.url })
    } else if (b.classList.contains('clear-key') && li.dataset.id) {
      // The saved URL as drawn goes with Clear too: the host refuses it when another window has since pointed this row
      // at another server (whose new key this page never showed).
      const t = P.clearTarget(P.drawnTwin(drawnServers, li.dataset.id))
      if (t.why) return void sayEntry(li, t.why, true)
      savedAsks.push({ what: 'clearKey', li, id: li.dataset.id })
      send({ op: 'clearKey', id: li.dataset.id, url: t.url })
    }
  })
  const edited = (e) => {
    const li = e.target.closest('.entry')
    if (!li || e.target.dataset.part === 'key') return
    if (e.target.type === 'radio' && e.target.checked) li.dataset.type = e.target.value
    refreshEntry(li)
    say('modelResult', '')
  }
  list().addEventListener('input', edited)
  list().addEventListener('change', edited)
  $('add').addEventListener('click', addServer)
  $('firstRun').addEventListener('input', () => say('modelResult', ''))
  for (const el of document.querySelectorAll('input[name="level"]')) {
    el.addEventListener('change', () => {
      drafts[level] = $('text').value
      level = radio('level')
      say('insResult', '')
      renderIns()
    })
  }
  // Put the values of a refused Save back in the fields (not saved: Save model then replaces the other window's).
  $('restoreModel').addEventListener('click', () => {
    if (!modelMine) return
    fillModel(modelMine)
    modelRestored = true
    showModelStale()
    $('save').focus()
  })
  $('trial').addEventListener('change', () => policy('trialResult', { trial: $('trial').checked }))
  $('save').addEventListener('click', () => {
    savedAsks.push({ what: 'save' })
    send({ op: 'saveModel', config: config(), base: modelSeen })
  })
  $('recheck').addEventListener('click', () => send({ op: 'recheck' }))
  // Show the rest of the log, and put the keyboard on the first row it adds (the button is gone then).
  $('showMore').addEventListener('click', () => {
    logAll = true
    renderPolicy()
    const first = $('log').querySelector('[data-first-more]')
    if (first) {
      first.tabIndex = -1
      first.focus()
    }
  })
  $('loadSaved').addEventListener('click', () => {
    drafts[level] = null
    stale[level] = refused[level] = false
    say('insResult', '')
    renderIns()
  })
  $('saveIns').addEventListener('click', () => {
    insAsks.push(level)
    send({ op: 'saveIns', level, text: $('text').value, base: seen[level] })
  })
  $('revert').addEventListener('click', () => {
    const n = Number($('versions').value)
    if (n) {
      insAsks.push(level)
      send({ op: 'revert', level, n, base: seen[level] })
    }
  })
  setInterval(() => send({ op: 'state' }), 10000)
  send({ op: 'hello' })
})()
