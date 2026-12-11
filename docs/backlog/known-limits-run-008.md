---
worth: soon
where: dist/lib/engine.js, store.js, eval.js, plugin.js
added: 2026-12-11
---
# Known limits accepted at release 0.1.0

From the verify rounds of run 008 (shared/verify in the run folder):
- R12: an item never judged in this project whose rev changed while the app was closed is not eligible to act on.
- R15: a ledger keeps 20 claims per item (a thread marked read at more revs leaks the rest) and some writers are get-then-set.
- The page state reads versions and text in two steps; a `ccc` set between them shows new number, old text (narrow).
- The API key and its origin are two secrets: a narrow race inside setKey.
- Trial is read once per deliver pass; the S4 'where your items go' line follows the typed URL, not the saved one.
- A first sessions list arriving before the app restores its tabs would end the restore guard early (untraced).
- The insAsks level queue assumes one reply per Save or Revert, in order.
