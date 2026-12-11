---
worth: later
where: dist/lib/store.js (touch, sight), dist/lib/engine.js (judgeReadAgain, fromCache)
added: 2026-12-11
---
# Leftovers from the read re-judge (0.1.2), codex sol/high second pass

- Pre-existing (0.1.1): a cache take on a record older than a day awaits `sight`; a Wrong? saved during that await is
  overwritten by `touch`'s write of the old record (store get-then-set). The row keeps the correction until reload.
  Fix: `touch` re-reads and merges, or skips when the record changed.
- A cache take that already picked an older person verdict can replace a newer Wrong? on screen after the await.
- A window with sessions off caches a first verdict that picks a playbook; a same-basis read re-judge replaces it before
  a sessions-enabled window sees it, so that window never starts the session.
- A read re-judge that catches the item unread and picks markRead: the next read skips re-judging, though the pick
  never ran.
- After a read re-judge, a Jira re-judge while the rev is unread clears the marker; reading again re-judges once more.
