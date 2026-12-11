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

  const api = { refillModel, testText }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.SecretaryPage = api
})(typeof window !== 'undefined' ? window : globalThis)
