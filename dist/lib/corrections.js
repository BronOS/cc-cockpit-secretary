'use strict'
// The person's corrections. Wrong? on a row and the Undo of a filing write a `by: 'person'` verdict for that rev:
// it holds for the rev whatever basis comes later (a new rev is judged by the model again, with the correction as a
// history line). Wrong? also undoes what the person says should not have happened (a mark read, the filing), and
// hands the case to `cases.add` (Saved corrections; a no-op until that part is built). The note and the Improve
// switch are kept for that part; the note never reaches the prompt as history.

const { realClock, why } = require('./util')
const { zone } = require('./prompt')

const PERSON_WHY = 'corrected by you'

/** `deps`: `store`, `engine`, `actor`, `ledger`, `cases` (`{ add(c) }`), `clock`, `log`. */
function createCorrections(deps) {
  const clock = deps.clock || realClock
  const log = deps.log || { warn() {} }
  const cases = deps.cases || { add: async () => {} }

  /** Write and show the person's verdict for the entry's rev: `group`, and `keep` when it is the special group. */
  async function person(entry, group, not = [], o = {}) {
    const e = deps.engine.effective()
    const old = entry.verdict || {}
    const special = e ? e.special : null
    const keep = group === special ? (o.keep || (old.keep && old.keep !== special ? old.keep : e.groups.find((g) => g.id !== special).id)) : group
    const v = { rev: entry.it.rev, basis: 'person', at: clock.now(), group, keep, score: old.score || 0, summary: old.summary || '', why: o.why || PERSON_WHY, due: old.due || '', actions: [], by: 'person', ...(not.length ? { not } : {}) }
    await deps.store.putVerdict(entry.it.source, entry.it.id, v)
    deps.engine.showPerson(entry.it.source, entry.it.id, v)
    return v
  }

  /** Undo of a filing: back to `keep`, recorded as the person's verdict. */
  const toKeep = (entry) => person(entry, (entry.verdict && entry.verdict.keep) || entry.verdict.group)

  /**
   * What a saved correction freezes, read before the person's verdict is written: the facts, what this window's judge
   * had (history, lookups, its now) or, judged elsewhere, the model verdict's now; the expectation from the press.
   */
  /**
   * The item as the judge saw it: this window's judge kept it; otherwise the item now, with what Secretary itself did
   * to it taken back (a Mark read it ran makes the item read and drops the action, and a case built on that could never
   * fail "Should not mark read").
   */
  function judgedItem(it, inp) {
    if (inp && inp.item) return inp.item
    const item = it.item
    if (!deps.ledger || !deps.ledger.live(it.source, it.id, it.rev, 'markRead')) return item
    const actions = (item.actions || []).filter((a) => a && a.id !== 'markUnread' && a.id !== 'markRead')
    return { ...item, read: false, actions: [{ id: 'markRead', label: 'Mark read' }, ...actions] }
  }

  async function seedOf(entry, group, rejects, data) {
    const it = entry.it
    const e = deps.engine.effective()
    const inp = deps.engine.inputsOf ? deps.engine.inputsOf(it.source, it.id) : null
    let mv = null
    try {
      const rec = await deps.store.getItem(it.source, it.id)
      mv = rec ? rec.verdicts.find((v) => v.by === 'model' && v.rev === it.rev) || null : null
    } catch {}
    const special = e ? e.special : null
    return {
      source: { pluginId: it.source, label: it.label, kind: it.kind, hasContent: !!it.hasContent },
      item: judgedItem(it, inp),
      rev: it.rev,
      now: inp ? inp.now : mv ? mv.at : clock.now(),
      tz: inp ? inp.tz : zone(),
      history: inp ? inp.history : [],
      lookups: inp ? inp.lookups : [],
      kept: { history: !!inp, lookups: !!inp },
      ...(inp || mv ? {} : { partial: 'no verdict of the model to compare with' }),
      expected: { group, file: special && group === special ? true : rejects.includes('file') ? false : null, not: rejects },
      got: mv ? { group: mv.group, actions: mv.actions } : null,
      note: data.note,
      improve: data.improve,
    }
  }

  /**
   * Wrong?: `data` already checked by the provider: `{ group, actions: wrongChoices ids, note, improve }`. The group
   * is the person's; "file" asks for the special group; "not:<action>" undoes that action for this rev when it ran.
   * The case is saved in the background (it reads the item afresh): the row changes at once.
   */
  async function wrong(entry, data) {
    const e = deps.engine.effective()
    let group = data.group
    // "Should be filed" wins over the group picked with it; the picked group is where it goes if the filing is
    // undone, and the row says which one lost.
    let filedOver = null
    if (data.actions.includes('file') && e.special) {
      if (group !== e.special && e.groups.some((g) => g.id === group)) filedOver = group
      group = e.special
    }
    const rejects = data.actions.filter((a) => a.startsWith('not:')).map((a) => a.slice(4))
    if (group !== e.special && entry.verdict && entry.verdict.group === e.special && !rejects.includes('file')) rejects.push('file')
    // "Should not be filed" with the special group left as picked (the form's default on a filed row): the item goes
    // to its keep group, as an Undo of the filing does; the special group would file it again.
    if (rejects.includes('file') && e.special && group === e.special) {
      const kept = entry.verdict && entry.verdict.keep
      group = kept && kept !== e.special && e.groups.some((g) => g.id === kept) ? kept : (e.groups.find((g) => !g.special) || {}).id
      filedOver = null
    }
    const seed = await seedOf(entry, group, rejects, data)
    if (rejects.length) {
      const r = await deps.actor.undo(entry, async () => {}, rejects)
      if (!r.ok && r.message && !/Nothing to undo/.test(r.message)) log.warn('wrong: an undo did not complete')
    }
    const lost = filedOver ? e.groups.find((g) => g.id === filedOver) : null
    const v = await person(entry, group, rejects, filedOver ? { keep: filedOver, why: `${PERSON_WHY}: filed, as "Should be filed" asked (not ${lost.name || filedOver})` } : {})
    // "Should be filed" files it now: the person's own filing, with its undo record (no gate: the person asked).
    if (group === e.special && !deps.ledger.live(entry.it.source, entry.it.id, entry.it.rev, 'file')) {
      await deps.ledger.record({ source: entry.it.source, id: entry.it.id, rev: entry.it.rev, action: 'file', group: e.special, why: PERSON_WHY, title: entry.it.item.title, basis: 'person' })
    }
    Promise.resolve()
      .then(() => cases.add(seed))
      .catch((err) => log.warn(`cases: ${why(err)}`))
    return v
  }

  return { person, toKeep, wrong }
}

module.exports = { createCorrections, PERSON_WHY }
