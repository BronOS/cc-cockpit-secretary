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

  const api = { refillModel }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.SecretaryPage = api
})(typeof window !== 'undefined' ? window : globalThis)
