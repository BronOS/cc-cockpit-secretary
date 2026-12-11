# Secretary for cc-cockpit

`bronos.secretary`: a model reads each item of your Inbox (mail, chat, Jira: any plugin that offers an `inbox-feed`
v2) and sorts it by **your own instructions**, written in plain words: which group, a one-line summary, why, and what to
do. It provides `inbox-placement` v1: Inbox shows the groups of your instructions and places each row there, with the
summary, the reason, notes, **Wrong?** and **Undo**. It also provides `inbox-annotate` v1 (labels such as `sec:now`,
`sec:pending`) for Inbox rules.

## What Secretary may do

Settings › Secretary, "What Secretary may do":

- **Trial mode** (on at first): nothing is acted on; each row says what would have been done ("would mark read",
  "would file").
- With Trial mode off, Secretary **marks read** and **files** what your instructions ask, on each source whose **Act on
  its items** is on. Only news: an item's first verdict, for items that arrived after the source was first seen here
  and judged after the switch. A re-judge (after an instructions edit) only re-places. Nothing in the first group gets a
  source action. Filing moves the row to the filed group; the source's own state stays as it is.
- Every action is checked again just before it runs (same version of the item, still offered), runs once across all
  windows, and has **Undo** in Inbox for 14 days (Undo of a filing puts the row back where it belongs and remembers
  that as your correction).
- Daily safety limits: 100 items acted on and 20 Autopilot sessions. At 100, automatic actions pause for the day; at 20,
  no more sessions start that day. Each limit gives one notice.
- If those settings cannot be read, nothing is acted on.

`ccc secretary policy` prints them (read only), `ccc secretary log` lists every decision.

## Autopilot sessions

When your instructions' `# Autopilot` list names a playbook and the model picks it for an item, Secretary can open a
Claude tab (a session) for that item, as the Autopilot plugin did and with the same fixed frame. The item is fenced as
untrusted data, the playbook follows as your own words, and `ccc secretary stop <run>` ends the run.

- **Playbooks**: `playbooks/<name>.md` and an optional `base.md` in the **Playbooks folder** (plugin settings; default
  `~/.config/cc-cockpit-autopilot`, so Autopilot's folder works as it is).
  - Front matter: `model` (haiku, sonnet or opus; fable is never started unattended), `effort`, `perDay` (default
    10) and `cooldownMinutes` (default 30).
  - A playbook that is too big or a link starts nothing, and neither does a `base.md` that cannot be used.
- **A session starts only when all of these hold**:
  - Trial mode is off.
  - The source's **Start Autopilot sessions** is on.
  - **Start Autopilot sessions here** is on in this project (This Project › Secretary).
  - The playbook has a mode on the page's Playbooks card. **Investigate** reads and reports; **Act** may also do what
    the playbook lists under `## Allowed actions`. A playbook with no mode starts nothing.
  - The item is news, and you did not answer it last.
  - The limits allow it: 20 sessions a day across all projects, the playbook's perDay and cooldown, and 10 an hour.
- **One tab per item across all windows.** A second window logs "running in another window". Each window runs at most
  **Sessions running at once** (default 3); more wait in a queue of 50.
- **Every start is told with a notice.**
- **When the item changes**, the tab gets the new version once Claude waits for input, at most 5 times. Typing in the
  tab stops that for good, and so does the session's `ccc secretary stop <run>`, which works only from its own tab.
- **A session tab cannot change the instructions**: `instructions set` and `revert` are refused there.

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
why <source:id>                          how one item was judged, what ran, what the gates say
log [n]                                  the last decisions
policy [--json]                          what Secretary may do (read only)
stop <run>                               from an Autopilot session's own tab: send it nothing more
```

## Development

Plain JavaScript, no build: `dist/host.js` and `dist/lib/*.js` run as they are. `npm test` runs the `node:test` suites;
the fakes stand for the model server, the claude CLI, the feeds and the stores (`test/helpers.js`). The recorded answers
in `test/fixtures/` come from the real claude CLI (haiku, low) and a local Qwen server.
