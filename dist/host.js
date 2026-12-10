'use strict'
// bronos.secretary for cc-cockpit: a model (Claude on the person's own subscription, or any OpenAI-compatible
// server such as a local Qwen) reads each Inbox item and sorts it by the person's own instructions, written in plain
// words: which group, a one-line summary, why, and what it would do. It provides `inbox-annotate` v1, which Inbox
// collects; Inbox knows nothing about this plugin. Trial mode: nothing is acted on in this version.
//
// Plain JavaScript, no build step: this file and lib/ run as they are, tested with `npm test`.

const { start } = require('./lib/plugin')

let current = null

exports.activate = (ctx) => {
  current = start(ctx)
}

exports.deactivate = () => {
  if (current) current.dispose()
  current = null
}
