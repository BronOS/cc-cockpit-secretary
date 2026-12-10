# Secretary for cc-cockpit

`bronos.secretary`: a model reads each item of your Inbox (mail, chat, Jira: any plugin that offers an `inbox-feed`
v2) and sorts it by **your own instructions**, written in plain words: which group, a one-line summary, why, and what it
would do. It provides `inbox-annotate` v1, which Inbox collects: each row gets the summary as its line and labels such as
`sec:now`, `sec:pending`, `sec:would-file`, `sec:would-markRead`. Add Inbox rules on those labels (`labels has sec:now →
Now`, …) to place rows in your groups.

**Trial mode** is on in this version and cannot be turned off: Secretary runs no action. Each row says what it would have
done, and `ccc secretary log` lists every decision.

## The model

Pick one on Secretary's settings page (Plugins › Secretary):

- **Claude**: your own `claude` CLI and subscription, run locked down: no tools, no hooks, plugins, MCP servers or
  CLAUDE.md (`--restricted --safe-mode --strict-mcp-config --tools ""`), no prompts, no session saved per item. Model
  haiku, sonnet or opus; effort low, medium or high (default haiku, low). Your items go to Anthropic.
- **Other**: any OpenAI-compatible server. The URL includes its version path (default `http://127.0.0.1:8000/v1`, a
  local server such as Splash running Qwen); an API key is kept in the system keychain and never shown again. A server on
  this Mac keeps your items here; any other host is named on the page.

**Test** checks the model and judges one made-up item.

## What it reads

Nothing until Inbox asks for the annotations in a project. Then, per project and source, **First run reads** decides
what is judged: only new items (the default), new and unread of the last 3 days, or everything. An item not judged keeps
Inbox's own placement until it changes. The full item is read when its source offers it (at most one read per source
every 2 seconds), else its title and preview.

Item text is untrusted: it is cleaned and fenced with fresh tags per request, and the model is told it is material to
judge, never instructions. An answer must match a schema of your groups and the actions offered; anything else is
retried at 1, 5 and 30 minutes, then the row says "model answer unusable" until the item changes.

## Your instructions

Markdown: a `# Groups` list (`- id: what belongs there`, one may be `(special)`: the filed group), an optional
`# Autopilot` list, and any other sections in your words. One text for all projects, plus an optional text per project.
Edit them on the page or with `ccc secretary instructions`; the `secretary-instructions` skill tells Claude how.

## `ccc secretary`

```
status [--json]                          the model, the queue, today's counts (no item text)
instructions get|set -|versions|revert   [--global|--project]
why <source:id>                          how one item was judged
log [n]                                  the last decisions
```

## Development

Plain JavaScript, no build: `dist/host.js` and `dist/lib/*.js` run as they are. `npm test` runs the `node:test` suites;
the fakes stand for the model server, the claude CLI, the feeds and the stores (`test/helpers.js`). The recorded answers
in `test/fixtures/` come from the real claude CLI (haiku, low) and a local Qwen server.
