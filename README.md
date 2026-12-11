# Secretary for cc-cockpit

`bronos.secretary`: a model reads each item of your Inbox (mail, chat, Jira: any plugin that offers an `inbox-feed`
v2) and sorts it by **your own instructions**, written in plain words: which group, a one-line summary, why, and what to
do. It provides `inbox-placement` v1: Inbox shows the groups of your instructions and places each row there, with the
summary, the reason, notes, **Wrong?** and **Undo**. It also provides `inbox-annotate` v1 (labels such as `sec:now`,
`sec:pending`) for Inbox rules.

## What Secretary may do

Settings › Secretary, "What Secretary may do":

- **Trial mode** (on at first): nothing is acted on; each row says what would have been done ("would mark read",
  "would file to Filed"). An item the model would file stays in its keep group (the answer's second choice, FYI say)
  until it is filed, so its row reads "FYI" with "would file to Filed": filing is exactly the special group, and the
  model is never offered a separate "file" action.
- With Trial mode off, Secretary **marks read** and **files** what your instructions ask, on each source whose **Act on
  its items** is on. Only news: an item's first verdict, for items that arrived after the source was first seen here
  and judged after the switch. A re-judge (after an instructions edit, or once you read an item) only re-places.
  Nothing in the first group gets a source action. Filing moves the row to the filed group; the source's own state
  stays as it is.
- **What it may do, in this version:** of the actions a source offers, only **Mark read**. Secretary never archives,
  deletes, marks unread (except as the Undo of its own mark read) or runs any other action a source declares, a future
  source's included. Filing (a move within Inbox, the source untouched) and Autopilot playbooks are Secretary's own.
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
  - The item is news, and you did not answer it last. That is read from the source's full text, so a source that does
    not share it (its "Let other plugins read full items" setting) starts nothing, and its open tabs get no updates.
  - The limits allow it: 20 sessions a day across all projects, the playbook's perDay and cooldown, and 10 an hour.
- **Mode**: each playbook has one on the page's Playbooks card. **Investigate** (the default) reads and reports; **Act**
  may also do what the playbook lists under `## Allowed actions`.
- **One tab per item across all windows.** A second window logs "running in another window". Each window runs at most
  **Sessions running at once** (default 3); more wait in a queue of 50.
- **Every start is told with a notice**, listed in the page's Recent decisions, and sent as the `autopilot` service's
  `started` event, as Autopilot sends it (Speak says it aloud): `{ key, rule, title, source, sourceLabel, tabId, mode,
  time }`, `key` the run id and `rule` the playbook's name. Never for a refused or queued start.
- **When the item changes**, the tab gets the new version once Claude waits for input, at most 5 times. Nothing is
  pasted once you answered the item yourself: the check runs when the change comes and again just before the paste,
  and a newer change you answered drops the older one still waiting. Typing in the tab stops that for good, and so
  does the session's `ccc secretary stop <run>`, which works only from its own tab.
- **A session tab cannot change the instructions**: `instructions set` and `revert` are refused there, and so are
  `case` and `eval`. While a session tab is opening (its id is not known yet), every Claude tab is refused for that
  moment and told to try again. Each session is noted in Secretary's storage before its tab opens, and opening is
  refused when that note cannot be saved; after a restart every Claude tab is refused until the restored session tabs
  are matched again (at most a minute, and never before the app has listed the window's tabs), and when one is never matched, every tab open in that minute stays refused
  until it closes. This is a speed bump, not a boundary: a session tab can still run `ccc` without its
  tab's token, or open another Claude tab, and write from there. Every save is a version you can revert on the page.

## The model

A list of up to 5 servers on Secretary's settings page (Plugins › Secretary), tried from the top: Secretary uses the
first one that works. Each has a short name of your own (at most 40 characters; none shows the server's host, or
"Claude") and is one of:

- **Claude**: your own `claude` CLI and subscription, run locked down: no tools, no hooks, plugins, MCP servers or
  CLAUDE.md (`--restricted --safe-mode --strict-mcp-config --tools ""`), no prompts, no session saved per item. Model
  haiku, sonnet or opus; effort low, medium or high (default haiku, low). Your items go to Anthropic.
- **Other**: any OpenAI-compatible server. The URL includes its version path (default `http://127.0.0.1:8000/v1`, a
  local server such as Splash running Qwen); an API key is kept in the system keychain and never shown again. A server on
  this Mac keeps your items here; any other host is named on the page. Each server has its own key, tied to that
  server's URL as saved when you enter it: it is never sent to another server in the list or anywhere else (change the
  URL and enter the key again), and a key entered before this rule must be entered once more. A key is tied to the
  server's origin (scheme, host and port), not its path. Removing a server deletes its key. Over plain `http` to another machine the key is sent unencrypted, and the page warns about it: use `https`
  when the server offers it.

**When a server fails** (not reachable, timed out, the key refused, an unknown model or any other 4xx, a 5xx, a claude
missing a flag it needs, Claude reporting a plan limit or being signed out), the request goes to the next server at
once and the failed one shows a warning on the page and in `ccc secretary status`: what went wrong and since when. A
failed server is skipped until it works again, so a dead first server costs one failure, not one per item. Each failed
server is checked again every minute (its model list, or `claude --help`) and used again as soon as that passes: when
the first one comes back, Secretary goes back to it. A server that passes that check but still fails real requests is
checked less often each time, up to every 10 minutes, until it gives a usable answer. An answer that comes back but is
not usable (not JSON, off the schema) is the item's problem, not the server's: it is retried as below, never sent to
the next server. When every server fails, Secretary waits as before: rows stay as they are, items wait, and a re-check
of the saved corrections keeps its last result.

**Verdicts rest on the list, not on one server**: switching to another server in the list (a failover or a return to
the first), editing, adding, removing or reordering servers never judges your items again. Changing the instructions
does. A list made from the single model of 0.1.2 keeps the verdicts made with it. After an edit of the list, the saved
corrections are re-checked once, as after a change of the model before.

**Test** on a server checks it alone, with the fields as typed (not saved), and judges one made-up item.

Going back to 0.1.2 reads the first server (and, if it is the one carried over from 0.1.2 and its key was not set
again since, its key); a Save there keeps only that server.

## What it reads

Nothing until Inbox asks for the annotations in a project. Then, per project and source, **First run reads** decides
what is judged: only new items (the default), new and unread of the last 3 days, or everything. An item not judged keeps
Inbox's own placement until it changes. The full item is read when its source offers it (at most one read per source
every 2 seconds), else its title and preview.

An item is judged once per version. Reading it does not make a new version, so when you read an item that was judged
while unread, it is judged once more, and your instructions decide where a read item goes. Not when Secretary's own
verdict asked to mark it read or file it (that read is expected), and not when you corrected it with Wrong?.

**Already read items always go to Rest** (Settings › Plugins › Secretary, off at first) takes that choice from the
model: a read item is placed in Rest at once, with no model request and no action, its why "Already read: placed in Rest
by your setting." (`ccc secretary why` says "Judged by: your setting"). Rest is the group named Rest in your
instructions, never the special one; with none the switch does nothing, and the page and `ccc secretary status` say so.
Your Wrong? still wins, and an item the First run reads leave out stays untouched. The one exception is the special
(filed) group: a filed item stays there, and one waiting to be filed (Trial mode, or not allowed) is shown in Rest
instead of its other group until it is filed. Any other read item goes to Rest, also one
Secretary marked read itself or would have in Trial mode. A new message makes the item unread, and the model judges it again. Turning the switch on
moves read items already sorted elsewhere to Rest; turning it off gives them back their earlier verdicts (or judges them).
These placements are not in the decision log.

Item text is untrusted: it is cleaned and fenced with fresh tags per request, and the model is told it is material to
judge, never instructions. An answer must match a schema of your groups and the actions offered; anything else is
retried at 1, 5 and 30 minutes, then the row says "model answer unusable" until the item changes.

## Your instructions

Markdown: a `# Groups` list (`- Name: what belongs there`, shown in Inbox as written, its id the name in lower case
with `-` for spaces; one may be `(special)`: the filed group, never the first), an optional
`# Autopilot` list, and any other sections in your words. One text for all projects, plus an optional text per project.
Edit them on the page or with `ccc secretary instructions`; the `secretary-instructions` skill tells Claude how.

## `ccc secretary`

```
status [--json]                          the model server in use and any failed, the queue, today's counts (no item text)
instructions get|set -|versions|revert   [--global|--project]
why <source:id>                          how one item was judged, what ran, what the gates say
log [n]                                  the last decisions
policy [--json]                          what Secretary may do (read only)
stop <run>                               from an Autopilot session's own tab: send it nothing more
eval [--runs 1|3]                        re-check the saved corrections with the instructions in force
eval --draft - [--global|--project]      the same against a level's text from stdin; nothing is saved
eval status [--json]                     the run in progress and the last results (counts and case ids)
case <id>                                one saved correction and the item as the model reads it
```

## Saved corrections and Jira lookups

Each Wrong? on a row is saved in the project's plugin data (`cases/`): the item as it was judged (read afresh at Wrong?
time; only its title and preview when the full item is gone, marked partial), what Secretary decided and what you
expected, never the prompt itself. After a Save of the instructions or the model they are replayed once through the
model, after the items waiting to be judged, in the window you saved in; other open windows mark their last result as
changed since, for a Re-check there. Re-check on the page or `ccc secretary eval --runs 3` replays each three times. The page
shows "61 of 64 still right" and lists the ones that are not, with Open. With Claude each replay is a turn on your
subscription; the page says how many. "Improve with Claude" in Wrong? opens a Claude tab on that correction: it reads the
case through `ccc secretary case`, changes the cheapest sentence of your instructions, re-checks the draft, and is told to
save only after you say yes in the tab. That is the tab's instruction, not something the code enforces: like your own
Claude tabs, it can run `ccc secretary instructions set`. Every save is a numbered version, and
`ccc secretary instructions revert <n>` (or Revert on the page) takes it back.

With the Jira plugin installed, an item that names an issue key (CP-123) in its title or labels is judged with that
issue's status, assignee, description and latest comments, capped and fenced as someone else's text; a key only in the
body may be asked for in one extra round. Only keys the item itself names are looked up. When an issue an item names
becomes done or changes assignee, the item is judged again (only re-placed, never acted on).

## Development

Plain JavaScript, no build: `dist/host.js` and `dist/lib/*.js` run as they are. `npm test` runs the `node:test` suites;
the fakes stand for the model server, the claude CLI, the feeds and the stores (`test/helpers.js`). The recorded answers
in `test/fixtures/` come from the real claude CLI (haiku, low) and a local Qwen server.
