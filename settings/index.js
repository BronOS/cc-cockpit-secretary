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
  // Set by the model's Save click, taken by its reply: only that `saved` refills the model fields (logic.js refillModel).
  let ownSave = false
  // What the last `saved` answers (Save, Set key, Clear key all answer `saved`), for the line beside Save.
  let modelAsk = null
  // Whether the last Test tried fields that differ from the saved ones (Test does not save them).
  let testOnScreen = false
  const SAVED_TEXT = { save: 'Saved.', setKey: 'Key set.', clearKey: 'Key cleared.' }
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

  function showProvider() {
    const p = radio('provider')
    $('claude').hidden = $('helpClaude').hidden = p !== 'claude'
    $('other').hidden = $('helpOther').hidden = p !== 'other'
    showSendsTo()
  }

  // Where item text goes, for the provider and URL as they are on screen now (logic.js sendsToText).
  // The key's badge ("Set for 127.0.0.1:8000") and, when the key will not be sent to the URL on screen, why (logic.js keyLine).
  function showKey() {
    if (!state) return
    const k = P.keyLine({ keySet: state.keySet, keyServer: state.keyServer, selected: radio('provider'), url: $('url').value, savedUrl: state.config && state.config.url })
    $('keyState').textContent = k.badge
    $('keyState').className = `cc-badge ${k.tone}`
    $('keyNote').textContent = k.note
  }
  function showSendsTo() {
    if (!state) return
    $('sendsTo').textContent = P.sendsToText({ selected: radio('provider'), url: $('url').value })
    // The key's note depends on the same provider and URL.
    showKey()
  }

  // The fields are filled from the backend only on the first state and after a model save: the 10 s poll and every
  // other reply refresh the status lines alone, so nothing the person is typing is overwritten.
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
  function fillModel(c) {
    for (const el of document.querySelectorAll('input[name="provider"]')) el.checked = el.value === c.provider
    options($('claudeModel'), state.choices.claudeModels, c.claudeModel)
    options($('claudeEffort'), state.choices.claudeEfforts, c.claudeEffort)
    $('url').value = c.url
    $('model').value = c.model
    $('firstRun').value = c.firstRun
    showProvider()
  }

  // The key's badge, the Trial card (the mode as stored, so a refused save snaps it back; the status and Today lines,
  // logic.js heroStatus / heroToday) and where items go: every state.
  function renderStatus() {
    $('configNote').hidden = !state.configUnread
    // Clear only when there is a key to clear (a disabled Clear read as broken).
    $('clearKey').hidden = !state.keySet
    showSendsTo()
    const trial = !!state.policy.trial
    $('trial').checked = trial
    $('hero').classList.toggle('live', !trial)
    $('trialHelp').textContent = P.trialHelp(trial)
    const h = P.heroStatus(state.status, state.describe)
    $('heroStatus').textContent = h.text
    $('heroDot').className = `state-dot ${h.dot}`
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

  function config() {
    return { provider: radio('provider'), claudeModel: $('claudeModel').value, claudeEffort: $('claudeEffort').value, url: $('url').value.trim(), model: $('model').value.trim(), firstRun: $('firstRun').value }
  }

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    // An error goes beside the control that asked (logic.js errorTarget) and stays until that control's next answer;
    // the 10 s poll clears only the top box, which holds the poll's own failures.
    const target = m.op === 'savedPolicy' ? policyTarget : P.errorTarget(m.op)
    const box = ['error', 'trialResult', 'policyResult', 'pbResult'].includes(target)
    // A Save refused because the text changed elsewhere says so in its banner, not as a bare error line.
    // A Save refused because it changed elsewhere says so in its note or banner, not as a bare error line.
    if (m.error && target !== 'testResult' && !(m.changed && (m.op === 'savedIns' || m.op === 'saved'))) say(target, box ? String(m.error) : `Failed: ${String(m.error)}`, true)
    else if (!m.error && (box || target === 'modelResult')) say(target, '')
    // A switch the backend refused shows what the person clicked: the next state must draw the stored value again.
    if (m.op === 'savedPolicy' && m.error) {
      built.sources = built.playbooks = null
      if (state) renderStatus()
    }
    if (m.op === 'saved' && m.error) {
      ownSave = false
      modelAsk = null
      // Refused for settings saved in another window: keep the person's values to put back, before the refill below.
      if (m.changed && m.state) modelMine = config()
    }
    if (m.state) {
      const first = !state
      state = m.state
      if (first) {
        $('loading').hidden = true
        $('main').hidden = false
      }
      if (m.op === 'saved' && m.error && m.changed) {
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
        if (modelAsk) say('modelResult', SAVED_TEXT[modelAsk])
        ownSave = false
        modelAsk = null
      }
      if (first) renderIns()
      // A save answers through its own branch below; any other state may carry text saved elsewhere.
      else if (m.op !== 'savedIns') syncIns()
      renderStatus()
      renderPolicy()
      renderCorrections()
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
      const text = P.testText(m, state && state.instructions && state.instructions.groupNames)
      say('testResult', testOnScreen && !m.error ? `Tested with the values on screen (not saved). ${text}` : text, !!m.error || !(m.test && m.test.health && m.test.health.state === 'ready'))
      $('test').disabled = false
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

  for (const el of document.querySelectorAll('input[name="provider"]')) el.addEventListener('change', showProvider)
  $('url').addEventListener('input', showSendsTo)
  // "Saved." describes the fields as saved: an edit after it takes it away.
  for (const id of ['url', 'model', 'claudeModel', 'claudeEffort', 'firstRun']) $(id).addEventListener('input', () => say('modelResult', ''))
  for (const el of document.querySelectorAll('input[name="provider"]')) el.addEventListener('change', () => say('modelResult', ''))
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
    ownSave = true
    modelAsk = 'save'
    send({ op: 'saveModel', config: config(), base: modelSeen })
  })
  $('test').addEventListener('click', () => {
    $('test').disabled = true
    testOnScreen = P.testUnsaved(config(), state && state.config)
    say('testResult', 'Testing…')
    send({ op: 'test', config: config() })
  })
  $('setKey').addEventListener('click', () => {
    const k = $('key').value
    $('key').value = ''
    if (k.trim()) {
      modelAsk = 'setKey'
      send({ op: 'setKey', key: k })
    }
  })
  $('clearKey').addEventListener('click', () => {
    modelAsk = 'clearKey'
    send({ op: 'clearKey' })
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
