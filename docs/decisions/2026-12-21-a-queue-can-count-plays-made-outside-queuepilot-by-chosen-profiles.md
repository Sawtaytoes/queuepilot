# A queue can count plays made outside QueuePilot by chosen profiles

**Status:** Accepted
**Date:** 2026-12-21
**Type:** feature / product rule / durable data
**Supersedes:** —
**Superseded by:** —

Extends [Provider watch history is the default, and entries can opt out](2026-08-30-provider-watch-history-is-the-default-and-entries-can-opt-out.md)
and [A queue can clear its own watched state on a date each year](2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year.md).
Neither is changed by it.

## Decision

A curated queue that keeps its own watch history (`watch_history: queue`) may name **Plex Home
profiles whose plays made outside QueuePilot also count** toward that history:

```yaml
watch_history_profiles: [ada, Grace, Linus]
```

- **The list is inclusive.** Each named profile counts and every other profile does not.
  There is no "all profiles" value and no exclude list. An account outside the Plex Home can
  never be named, so its plays never count. The editor shows one checkbox per Plex Home
  profile under the watch-history picker, only while the queue keeps its own history.
- **Names, spelled as `requires_profile` spells one.** The owner is stored by plex.tv
  username and a managed profile by its title. The provider turns a name into an account on
  its side of the seam (Plex: the plex.tv Home-users join that `profileBinding` uses). A name
  that matches no profile counts nothing and is logged; it never falls back to the owner.
- **Sparse.** An empty list removes the key, and absent means off. Switching the queue to
  Plex history removes it too, and a queue on Plex history or a rotation pool refuses the
  key, because it has no history of its own.
- **Only plays in the current history period count.** The period began at the latest of: the
  most recent `reset_watched_on` date, the most recent `season_start` date, and the queue's
  last clear that threw progress away (a manual reset or a `restart_when_exhausted` round). A
  seasonal reset's own stamp is not used: it records the first read after the date, which can
  be weeks later, and the date itself is when the period began. An adoption stamp is not a
  clear. The period starts the second after a manual or exhausted clear, so the play that ended
  one round is not counted in the next. A queue with none of the three adopts the moment it first counted, so turning the
  setting on never sweeps in older plays.
- **A provider history row is the verdict.** Plex writes a history row only for a play it
  counted as watched, so nothing re-judges completion. The count writes
  `queueEntryHistory.markCompleted`, stamped with the time of the play, for the item under
  every entry that owns it: a movie entry, the show or season of an episode, or a collection
  that holds it. Entries on Plex history and shared-server entries are skipped.
- **Plays are settled per entry and item, up to a moment** (`queue_outside_play`). Counting a
  play settles that play's moment. Marking an item unwatched, undoing a completion, or
  starting an entry over settles everything up to now, so it sticks until somebody plays the
  item again. Playing a finished item again through QueuePilot settles it too, so the older
  play cannot complete the rewatch. A whole-queue reset forgets what the old period settled. That covers a play QueuePilot made itself: Plex keeps a history row for it too,
  and the count may not have read that row yet. The ledger's own clear functions settle, so no
  caller can forget to. A play of a title the queue does not hold settles nothing, so adding
  that title later in the period still counts it. A completion the ledger already has is not
  restamped.
- **A play counts toward every entry that owns it.** A film queued by itself and inside a
  collection marks both. So when the list names the profile the queue itself plays as, a full
  play through QueuePilot completes the item for every home-server entry that owns it, and an
  overlapping entry no longer holds a `restart_when_exhausted` round back. The TV guide's stop
  reason follows that. This narrows items 5 and 8 of
  [a lineup holds each playable item once](2026-12-21-a-lineup-holds-each-playable-item-once.md).
- **Evaluated on a read, with no timer.** It runs where the seasonal reset runs — after the
  reset and before a session start, the QueuePilot TV start, its full queue, and a guide row
  draw — and inside `finished.reconcileQueue` before its resolution. A settings save that
  changes the list reconciles at once. The `done` flags follow from the ordinary write side,
  so there is no second path that marks an entry finished. If a reset is owed but has not run,
  the count waits for it, because the reset would clear what it writes.
- **It never writes to a provider.** One bounded history read per named account
  (`/status/sessions/history/all?accountID=<id>&viewedAt>=<period start>`), reused for 60
  seconds except when a play ends or a setting is saved, read with the admin token because only the admin can read another account's
  history.

## Context

The household's seasonal queues keep their own history so last year's plays do not mark them
watched, and a reset date clears them each year. The gap: a title watched in Plex directly
during the season never reached the queue's ledger, so the queue kept offering it. The
owner had marked one film complete by hand and found several more in the same state.

> "So make it a selection of profiles inclusive for that watch history."

The owner chose which profiles count; the private project notes hold that evidence.

## Why

- **Per queue, because the answer depends on who the queue is for.** A holiday queue is for
  the whole family, so a film anyone in the family watched is done. A child's queue may want
  only that child's plays. A global setting cannot say both.
- **Inclusive, because a new profile should not count by surprise.** A guest or demo profile
  added to the Plex Home next year must not start marking queues watched.
- **The season start is a boundary, because a play made out of season belongs to no season of
  the queue.** A holiday film watched in July is not this year's holiday watching, and the
  reset date alone would count it.
- **Settled up to a moment, because the queue's own history is the owner's to correct.**
  Without it, "Mark unwatched" would be undone by the next read. Remembering the ids of
  counted history rows is not enough: a row nobody had read yet would still undo it.

## Consequences

- A household can now get both behaviours on one queue: last season's plays do not count, and
  this season's plays count wherever they happened.
- A play made in Plex in the last minute can take up to 60 seconds to count, because the
  history read is reused for that long. The end of a QueuePilot play reads it again.
- A collection entry is matched on the collection's own members, read once per collection and
  reused for 60 seconds. A lookup per played item was rejected: the item may be gone from
  Plex, and an episode does not carry its show's collections.

## Evidence

- The owner's request and the profile choice, quoted with dates, are in the private project
  notes; this public record carries only the inclusive-selection quote above.
- `server/src/outsidePlays.ts` — the count: period, ownership, settled plays, reset
  ordering. `server/src/historyPeriod.ts` — the pure period rule.
- `server/src/providers/plex.ts` `outsidePlays` / `collectionMembers` and
  `server/src/engine/select.ts` `historySince` — the bounded per-account history read.
- `server/src/historyPeriod.test.ts`, `server/src/outsidePlays.test.ts` and
  `server/src/providers/plexOutsidePlays.test.ts` — unit gates, including the new-year
  boundary, the owed-reset wait, every way of clearing an item sticking, collections, and an account outside the named
  profiles never being read.
- `e2e/set-passthrough-parity.ts` (`outside_plays`) — the loader carries the key.
- `e2e/history-profiles-ui-test.ts` — the editor boxes, sparse storage, Plex-history hiding,
  the Narrow View, a cancelled edit, and both refusals (browser, no Plex). Before/after images:
  `docs/images/history-profiles-editor-before.png`,
  `docs/images/history-profiles-editor-after.png`,
  `docs/images/history-profiles-narrow-after.png`.
