'use strict'
// Fakes for task C's dependencies (the jira and calendar services) and a seam that hands the engine extra deps
// (lookups, ...) before the plugin's own wiring carries them. Load this file before ./helpers in a test file.

const engineMod = require('../dist/lib/engine')
const orig = engineMod.createEngine
let extra = () => ({})
engineMod.createEngine = (deps) => orig({ ...deps, ...extra(deps) })
/** `fn(deps)` returns deps to add to the next engines created (each test sets its own). */
const engineDeps = (fn) => {
  extra = fn
}

/**
 * The jira service as cc-cockpit-jira provides it (dist/lib/service.js): `issue(key, { maxAgeMs })` → facts,
 * `document(key, opts)` → `{ key, title, url, html }`, errors thrown as "jira: ...". Scripted per key; capped.
 */
function fakeJira(issues = {}) {
  const j = { pluginId: 'jira', calls: [], docOpts: [], fail: null }
  const count = (what, key) => {
    j.calls.push(`${what}:${key}`)
    if (j.calls.length > 300) throw new Error('fake jira: call cap reached (a loop?)')
  }
  j.handle = {
    issue: async (key) => {
      count('issue', key)
      if (j.fail) throw new Error(`jira: ${j.fail}`)
      const i = issues[key]
      if (!i) throw new Error('jira: no such issue (or not yours to see)')
      return { key, summary: i.summary || `Summary of ${key}`, status: i.status || 'In Progress', category: i.done ? 'done' : 'indeterminate', done: !!i.done, priority: i.priority || 'Medium', type: 'Task', assignee: i.assignee || 'Ann Lee', mine: !!i.mine, updatedAt: 1 }
    },
    document: async (key, opts) => {
      count('document', key)
      j.docOpts.push(opts)
      if (j.fail) throw new Error(`jira: ${j.fail}`)
      const i = issues[key]
      if (!i) throw new Error('jira: no such issue')
      return { key, title: `${key}: x`, url: 'https://jira.example/browse/' + key, html: i.html || `<h1>${key}</h1><p>The description of ${key}.</p>` }
    },
  }
  j.set = (key, o) => {
    issues[key] = { ...(issues[key] || {}), ...o }
  }
  return j
}

/** The calendar service's `day({ date })`. */
function fakeCalendar(byDate = {}) {
  const c = { calls: [] }
  c.handle = { day: async ({ date }) => (c.calls.push(date), { date, state: 'ok', events: byDate[date] || [], tomorrow: { count: 0 } }) }
  return c
}

module.exports = { engineDeps, fakeJira, fakeCalendar }
