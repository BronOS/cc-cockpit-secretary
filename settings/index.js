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
      `Would have acted on today: ${s.today.would}`,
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

  function config() {
    return { provider: radio('provider'), claudeModel: $('claudeModel').value, claudeEffort: $('claudeEffort').value, url: $('url').value.trim(), model: $('model').value.trim(), firstRun: $('firstRun').value }
  }

  ccPanel.onMessage((m) => {
    if (!m || typeof m !== 'object') return
    $('error').textContent = m.error ? String(m.error) : ''
    if (m.state) {
      const first = !state
      state = m.state
      if (first || m.op === 'saved') renderModel()
      if (first) renderIns()
      renderStatus()
    }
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
  $('save').addEventListener('click', () => send({ op: 'saveModel', config: config() }))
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
  $('saveIns').addEventListener('click', () => send({ op: 'saveIns', level, text: $('text').value }))
  $('revert').addEventListener('click', () => {
    const n = Number($('versions').value)
    if (n) send({ op: 'revert', level, n })
  })
  setInterval(() => send({ op: 'state' }), 10000)
  send({ op: 'hello' })
})()
