'use strict'
// The settings page's pure parts (index.js builds elements and handles input; the decisions are here, tested by
// test/page-logic.test.js under node). Loaded by the page as a classic script, so everything hangs off one global,
// `SecretaryPage`; under node the same object is module.exports.

;(function (root) {
  /**
   * Whether a reply refills the model fields (provider, model, effort, URL, model name, first run) from the saved
   * config. Only the first state and the answer to the page's own Save: Set key and Clear key also answer with
   * `op: 'saved'`, and refilling then threw away a URL or model name typed but not saved yet.
   */
  function refillModel({ first, op, ownSave }) {
    return first === true || (op === 'saved' && ownSave === true)
  }

  /**
   * The line beside Test for its reply. An error reply (`{ op: 'test', error }`, the backend's catch) has no `test`:
   * it gets its own line, and the page re-enables Test for every reply (it stayed disabled and "Testing…" before).
   */
  function testText(m) {
    if (m.error) return `Test failed: ${String(m.error)}`
    const t = m.test
    if (!t || !t.health) return 'Test failed: no answer.'
    if (t.health.state !== 'ready') return `Not ready: ${t.health.reason || t.health.state}`
    if (!t.judge) return 'Ready.'
    if (t.judge.ok) return `Works (${(t.ms / 1000).toFixed(1)} s): put a sample lunch invitation in "${t.judge.group}": ${t.judge.summary}`
    return `Reachable, but the answer was not usable (${t.judge.why}).`
  }

  /**
   * The line that says where item text goes, for the provider selected on screen (before this it followed the saved
   * config: with Claude picked and not saved yet it still said the items stay here). Claude is always Anthropic. For
   * Other the backend's `describe().sendsTo` (null for a loopback host) holds only while the saved provider is Other
   * and the URL field is still the saved one; otherwise the page cannot know until the person saves. "Computer", not
   * "Mac": the plugin runs on any platform.
   */
  function sendsToText({ selected, saved, describe, url }) {
    if (selected === 'claude') return 'Your items are sent to Anthropic.'
    if (selected !== 'other') return ''
    const current = saved && saved.provider === 'other' && typeof url === 'string' && url.trim() === saved.url
    if (!current) return 'Save to see where your items go.'
    return describe && describe.sendsTo ? `Your items are sent to ${describe.sendsTo}.` : 'Your items stay on this computer.'
  }

  /**
   * Where a reply's error is shown: beside the control that sent it, not at the top of the page (out of sight once the
   * person scrolled to the instructions). The top box keeps the errors of `hello` and the poll (op `state`). Model
   * Save, Set key and Clear key all answer `saved`, so they share the line beside Save.
   */
  const ERROR_TARGETS = Object.freeze({ state: 'error', saved: 'modelResult', savedPolicy: 'policyResult', test: 'testResult', recheck: 'corrResult', openCase: 'corrResult', savedIns: 'insResult' })
  function errorTarget(op) {
    return Object.prototype.hasOwnProperty.call(ERROR_TARGETS, op) ? ERROR_TARGETS[op] : 'error'
  }

  /**
   * A comparable key for what a list on the page was built from: the page rebuilds a list only when its key changed.
   * Every reply and the 10 s poll call the renderers, and rebuilding on each took the keyboard focus off a switch and
   * closed a dropdown under the pointer. Plain JSON: the state is JSON already, so key order is stable per sender.
   */
  function dataKey(data) {
    return JSON.stringify(data === undefined ? null : data)
  }

  /**
   * One level's instructions (all projects, this project) against a new state. `shown` is the saved text the page last
   * put in the box for that level, `edited` whether the person changed the box (or the level's kept draft) since.
   * Claude saves through `ccc secretary instructions set` (D2) and another window through its own page, so the saved
   * text can change while this page is open; the box used to keep the old text and Save wrote it back over the newer
   * version without a word.
   * - 'same': nothing changed.
   * - 'redraw': changed elsewhere and untouched here: show the new text.
   * - 'stale': changed elsewhere and edited here: keep the person's text, say Save would replace the other version.
   */
  function insSync({ saved, shown, edited }) {
    if (saved === shown) return 'same'
    return edited ? 'stale' : 'redraw'
  }

  const api = { refillModel, testText, sendsToText, errorTarget, dataKey, insSync }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.SecretaryPage = api
})(typeof window !== 'undefined' ? window : globalThis)
