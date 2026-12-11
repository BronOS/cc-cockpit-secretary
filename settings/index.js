'use strict'
// Secretary's settings page: talks to dist/lib/plugin.js's page handler over ccPanel. The backend owns every write
// (the model settings, the key, the instructions); this page only shows what it gets and sends what the person did.
// Values are set with textContent and .value only.

;(function () {
  const $ = (id) => document.getElementById(id)
  let state = null
  let level = 'global'
  let dirty = { global: false, project: false }
  let drafts = { global: null, project: null }
  // Set by the model's Save click, taken by its reply: only that `saved` refills the model fields (logic.js refillModel).
  let ownSave = false
  const P = window.SecretaryPage

  const send = (m) => ccPanel.post(m)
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
    $('claude').hidden = p !== 'claude'
    $('other').hidden = p !== 'other'
  }

  // The fields are filled from the backend only on the first state and after a model save: the 10 s poll and every
  // other reply refresh the status lines alone, so nothing the person is typing is overwritten.
  function renderModel() {
    const c = state.config
    for (const el of document.querySelectorAll('input[name="provider"]')) el.checked = el.value === c.provider
    options($('claudeModel'), state.choices.claudeModels, c.claudeModel)
    options($('claudeEffort'), state.choices.claudeEfforts, c.claudeEffort)
    $('url').value = c.url
    $('model').value = c.model
    $('firstRun').value = c.firstRun
    showProvider()
  }

  function renderStatus() {
    $('keyState').textContent = state.keySet ? 'Set' : 'Not set'
    $('clearKey').disabled = !state.keySet
    const d = state.describe
    $('sendsTo').textContent = d.sendsTo ? `Your items are sent to ${d.sendsTo}.` : 'Your items stay on this Mac.'
    const s = state.status
    const lines = [
      `Model: ${d.label}, ${s.model.state}${s.model.reason ? `: ${s.model.reason}` : ''}`,
      `Items placed today: ${s.today.placed}`,
      `Acted on today: ${s.today.did || 0}`,
      `Would have acted on today (Trial mode or not allowed): ${s.today.would}`,
      `Time per item (median of the last 50): ${s.medianMs === null ? 'none yet' : `${(s.medianMs / 1000).toFixed(1)} s`}`,
      `Not judged yet: ${s.pending}; no usable answer: ${s.failed}; queue: ${s.queue}`,
    ]
    if (!s.collected) lines.push('Waiting for Inbox in this project: nothing is read until Inbox asks.')
    const box = $('counters')
    box.textContent = ''
    for (const l of lines) {
      const div = document.createElement('div')
      div.textContent = l
      box.appendChild(div)
    }
  }

  function renderIns() {
    const ins = state.instructions
    const projectRadio = document.querySelector('input[name="level"][value="project"]')
    projectRadio.disabled = !ins.hasProject
    const saved = level === 'project' ? ins.project : ins.global
    $('text').value = drafts[level] !== null ? drafts[level] : saved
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
      o.textContent = `Version ${v.n}, ${new Date(v.at).toLocaleString()}`
      sel.appendChild(o)
    }
    sel.disabled = $('revert').disabled = vs.length === 0
  }

  const li = (list, text) => {
    const el = document.createElement('li')
    el.textContent = text
    list.appendChild(el)
  }

  // Redrawn from every state: each switch saves at once, so nothing typed here can be lost.
  function renderPolicy() {
    const p = state.policy
    $('policyError').textContent = p.ok ? '' : 'The saved settings cannot be read: nothing is acted on. Any change here saves them again from the defaults.'
    $('trial').checked = p.trial
    const box = $('sources')
    box.textContent = ''
    if (!p.sources.length) {
      const d = document.createElement('div')
      d.className = 'note'
      d.textContent = 'No sources in this window yet.'
      box.appendChild(d)
    }
    for (const s of p.sources) {
      const row = document.createElement('div')
      row.className = 'line'
      const name = document.createElement('b')
      name.textContent = s.label
      row.appendChild(name)
      const act = document.createElement('label')
      act.className = 'line'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = s.act
      cb.addEventListener('change', () => send({ op: 'savePolicy', patch: { sources: { [s.pluginId]: { act: cb.checked } } } }))
      act.append(cb, ' Act on its items')
      const ses = document.createElement('label')
      ses.className = 'line'
      const sb = document.createElement('input')
      sb.type = 'checkbox'
      sb.checked = s.sessions
      sb.addEventListener('change', () => send({ op: 'savePolicy', patch: { sources: { [s.pluginId]: { sessions: sb.checked } } } }))
      ses.append(sb, ' Start Autopilot sessions')
      row.append(act, ses)
      box.appendChild(row)
    }
    renderPlaybooks()
    const recent = $('recent')
    recent.textContent = ''
    if (!state.recent.length) li(recent, 'Nothing would have been done yet.')
    for (const r of state.recent) {
      if (r.kind === 'session') {
        li(recent, `${new Date(r.at).toLocaleString()} · ${r.title} → Autopilot session ${r.playbook}: ${r.note}`)
        continue
      }
      const what = [...r.would.map((a) => `would ${a}`), ...r.refused].join(', ')
      li(recent, `${new Date(r.at).toLocaleString()} · ${r.title} → ${r.group}: ${what}`)
    }
    const done = $('done')
    done.textContent = ''
    if (!state.done.length) li(done, 'Nothing done yet.')
    for (const r of state.done) li(done, `${new Date(r.at).toLocaleString()} · ${r.title}: ${r.action}${r.undone ? ' (undone)' : ''}`)
  }

  // A mode per playbook, into the policy through the same handler as the switches; Investigate until the person picks
  // Act. A link or a name the instructions cannot use is listed with why it never runs.
  function renderPlaybooks() {
    const pb = state.playbooks || { available: false, list: [], folder: '' }
    const notes = [`Folder: ${pb.folder || '(none)'}, its playbooks/<name>.md (the folder is set above).`]
    if (pb.problem) notes.push(pb.problem)
    if (!pb.available) notes.push('This cc-cockpit cannot open sessions for Secretary: a playbook pick only says "would start".')
    else if (!pb.sessionsHere) notes.push('Sessions are off in this project: turn on "Start Autopilot sessions here" in Settings › This Project › Secretary.')
    notes.push('Investigate (the default) reads and reports; Act may also do what the playbook lists under "Allowed actions".')
    $('pbNote').textContent = notes.join(' ')
    const box = $('playbooks')
    box.textContent = ''
    if (!pb.list.length) {
      const d = document.createElement('div')
      d.className = 'note'
      d.textContent = 'No playbooks in the folder.'
      box.appendChild(d)
    }
    for (const r of pb.list) {
      const row = document.createElement('div')
      row.className = 'line'
      const name = document.createElement('b')
      name.textContent = r.name
      row.appendChild(name)
      if (r.link || r.invalid) {
        const why = document.createElement('span')
        why.className = 'note'
        why.textContent = r.link ? ' a link: never read' : ' this name cannot be used in "# Autopilot" (a-z, 0-9 and -, starting with a letter, at most 40)'
        row.appendChild(why)
        box.appendChild(row)
        continue
      }
      const sel = document.createElement('select')
      for (const [value, label] of [['investigate', 'Investigate'], ['act', 'Act']]) {
        const o = document.createElement('option')
        o.value = value
        o.textContent = label
        sel.appendChild(o)
      }
      sel.value = r.mode || 'investigate'
      sel.addEventListener('change', () => send({ op: 'savePolicy', patch: { playbooks: { [r.name]: { mode: sel.value } } } }))
      row.appendChild(sel)
      box.appendChild(row)
    }
  }

  // The Saved corrections card: counts and the last result from the backend; Open and Re-check send a case id or
  // nothing. A title is set as text, like the recent decisions above.
  function renderCorrections() {
    const c = state.corrections
    if (!c) return
    const parts = [`${c.count} saved`]
    if (c.running) parts.push(`re-checking: ${c.running.done} of ${c.running.total}`)
    else if (c.last) parts.push(`last re-check ${new Date(c.last.at).toLocaleString()}: ${c.last.right} of ${c.last.counted} still right${c.last.flaky ? `, ${c.last.flaky} flaky` : ''}`)
    else if (c.count) parts.push('not re-checked yet')
    $('corrLast').textContent = parts.join(' · ')
    $('recheck').disabled = !c.count || !!c.running
    // With Claude every replay is a turn on the person's subscription: say what a Save and a Re-check spend.
    $('turns').hidden = !c.turns || !c.count
    if (c.turns) $('turns').textContent = `With Claude, a Save re-checks the saved corrections: ${c.turns.save} turns; Re-check: ${c.turns.recheck} turns.`
    const list = $('corrWrong')
    list.textContent = ''
    for (const r of c.wrong) {
      const el = document.createElement('li')
      el.className = 'line'
      const t = document.createElement('span')
      t.textContent = `${r.source} · ${r.title} → expected ${r.expected}`
      const open = document.createElement('button')
      open.textContent = 'Open'
      open.addEventListener('click', () => send({ op: 'openCase', id: r.id }))
      el.append(t, open)
      list.appendChild(el)
    }
  }

  function config() {
    return { provider: radio('provider'), claudeModel: $('claudeModel').value, claudeEffort: $('claudeEffort').value, url: $('url').value.trim(), model: $('model').value.trim(), firstRun: $('firstRun').value }
  }

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    $('error').textContent = m.error ? String(m.error) : ''
    if (m.state) {
      const first = !state
      state = m.state
      if (P.refillModel({ first, op: m.op, ownSave })) renderModel()
      if (m.op === 'saved') ownSave = false
      if (first) renderIns()
      renderStatus()
      renderPolicy()
      renderCorrections()
    }
    if (m.op === 'recheck' && m.result) $('corrResult').textContent = m.result.started ? 'Started.' : `Not started: ${m.result.why}`
    if (m.op === 'openCase' && !m.error) $('corrResult').textContent = ''
    if (m.op === 'test' && m.test) {
      const t = m.test
      let text
      if (t.health.state !== 'ready') text = `Not ready: ${t.health.reason || t.health.state}`
      else if (!t.judge) text = 'Ready.'
      else if (t.judge.ok) text = `Works (${(t.ms / 1000).toFixed(1)} s): put a sample lunch invitation in "${t.judge.group}": ${t.judge.summary}`
      else text = `Reachable, but the answer was not usable (${t.judge.why}).`
      $('testResult').textContent = text
      $('test').disabled = false
    }
    if (m.op === 'savedIns' && m.result) {
      if (m.result.ok) {
        drafts[level] = null
        $('insResult').textContent = `Saved as version ${m.result.version}. Groups in force: ${m.result.groups.join(', ')}.`
        renderIns()
      } else {
        const list = $('insErrors')
        list.textContent = ''
        for (const e of m.result.errors) {
          const li = document.createElement('li')
          li.textContent = e
          list.appendChild(li)
        }
        $('insResult').textContent = 'Not saved.'
      }
    }
  })

  for (const el of document.querySelectorAll('input[name="provider"]')) el.addEventListener('change', showProvider)
  for (const el of document.querySelectorAll('input[name="level"]')) {
    el.addEventListener('change', () => {
      drafts[level] = $('text').value
      level = radio('level')
      $('insResult').textContent = ''
      renderIns()
    })
  }
  $('trial').addEventListener('change', () => send({ op: 'savePolicy', patch: { trial: $('trial').checked } }))
  $('save').addEventListener('click', () => {
    ownSave = true
    send({ op: 'saveModel', config: config() })
  })
  $('test').addEventListener('click', () => {
    $('test').disabled = true
    $('testResult').textContent = 'Testing…'
    send({ op: 'test', config: config() })
  })
  $('setKey').addEventListener('click', () => {
    const k = $('key').value
    $('key').value = ''
    if (k.trim()) send({ op: 'setKey', key: k })
  })
  $('clearKey').addEventListener('click', () => send({ op: 'clearKey' }))
  $('recheck').addEventListener('click', () => send({ op: 'recheck' }))
  $('saveIns').addEventListener('click', () => send({ op: 'saveIns', level, text: $('text').value }))
  $('revert').addEventListener('click', () => {
    const n = Number($('versions').value)
    if (n) send({ op: 'revert', level, n })
  })
  setInterval(() => send({ op: 'state' }), 10000)
  send({ op: 'hello' })
})()
