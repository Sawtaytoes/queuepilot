# A lineup holds each playable item once

- **Status:** Accepted
- **Date:** 2026-12-21
- **Type:** Correctness / playback semantics
- **Supersedes:** —
- **Superseded by:** —
- **Builds on:**
  - [A Picks entry can shuffle its playable items](2026-08-30-a-picks-entry-can-shuffle-its-playable-items.md)
  - [An entry can carry an `id`, so one file can hold two lines](2026-09-01-an-entry-can-carry-an-id-so-one-file-can-hold-two-lines.md)
  - [The full queue marks the lineup a start plays, on the entry that plays it](2026-11-28-the-full-queue-marks-the-lineup-a-start-plays.md)

## Decision

A Picks queue's lineup (`resolve.nextQueue()`) never lists the same playable item twice. Every
reader of that lineup inherits the rule: a start or scan, a refill, the full queue's Up next,
and a TV guide row.

1. **A playable item is one file on one server, played over one window.** Its identity
   (`playableIdentity()`) is the server (none for the home server), the rating key, and the
   section start and end. Two sections of one film stay two items, so a queue can still hold
   them as two lines on purpose.
2. **The entry that comes first keeps the item.** The lineup is assembled in its existing
   order: the Priority lane in rank order, then in-progress pool members, then the shuffled
   or weighted rest. Each later entry contributes only the items in its own batch that the
   lineup does not hold yet. It does not resolve past its batch, so it can contribute nothing
   this sitting.
3. **An entry that contributes nothing spends no slot.** On a queue whose Playback Length
   counts entries, the next entry takes that slot, as it would if the entry were finished. On
   a queue that counts items, the next entry fills the items. The entry is not finished and
   not marked done: it still resolves, and it plays when it names an item the lineup does
   not already hold.
4. **The shared item is stamped with the entry that kept it** (`lineupEntryKey`, and
   `queueEntryKey` for a queue-owned entry), so the full queue marks that copy.
5. **Watched state needs no change.** Both entries read the same provider history, so playing
   the item from either one moves both to their next item on the next scan. A queue-owned
   entry keeps its own ledger by design: when the entry that kept the item is not that
   queue-owned entry, the queue-owned entry still owes the item and plays it in a later
   sitting.
6. **The scan log names an entry left out this way:** `[lineup] <set> already listed by an
   earlier entry: <titles>`.

7. **A start from a chosen item keeps the rule.** The TV can start from an overlapping entry's
   row while the lineup names those episodes for the other entry. `spliceStart()` then drops
   the other entry's copies of what the pick plays, and of the pick's earlier unwatched items,
   which wait for a later sitting. An entry that replays an episode the chosen entry has
   watched keeps its pick. Another entry's own section window is a different item, and it stays.
8. **The guide's stop reason knows about overlap.** `nextQueue()` reports the entries that the
   lineup already covers as `shadowed`. They still count as unfinished (`remaining`), but the
   guide lists them before it says that the queue has more. So one last shared episode ends
   with "queue". A Collection that holds another film still ends with "more". A queue-owned
   entry holds `restart_when_exhausted` back when its item plays from another entry, because its
   own ledger still owes the item.

The web editor does not warn when a show and a Collection that holds it are both in a queue.
The lineup now handles the overlap, and a warning would need every Collection's members
resolved at add time.

## Context

The native TV's Up next lists the lineup in `lineupIndex` order. A Picks queue that holds a
show and a Collection whose member is that show resolved the same next episode from both
entries, so Up next showed that episode twice: once as Next and once later in the list. The
same happened in a random-order queue that holds a franchise Collection and one of its shows.

## Why

- **The engine is the one place to fix it.** The TV only orders what the server marks; the
  guide, the full queue, a start, and a scan all read `nextQueue()`'s lineup.
- **The first entry keeps it because the order is already decided.** Lanes, rank, the
  in-progress hoist, weights, and the shuffle decided which entry leads. Keeping the first copy
  does not change that order, and it uses no extra random draw, so a seeded draw is unchanged.
- **No further resolve.** The batch is already resolved, so dropping its taken items costs no
  Plex read and no random draw. Reading past it would add Plex reads to every draw, and the
  item it found is the one the overlapping entries reach anyway once the shared item is
  watched. A shadowed entry plays again when its next item is new to the lineup.
- **A section is part of the item.** A demo reel and a section line exist to play one file over
  different windows.

## Evidence

- Owner report, 2026-12-21, with a photo of the TV's full queue: the same episode was listed
  twice, once as Next and once later. The live queues each held a show entry and a Collection
  entry whose member was that show, and both entries named the same next episode.
- `server/src/engine/lineupOnce.test.ts` uses an invented show, a Collection that holds it,
  and a second show. It covers an ordered queue, the Collection first, a later entry that
  adds the rest of its own batch, a random pool, shuffled entries, a Priority entry ahead of
  the pool, two windows of one film, one rating key on two servers, and an entry left out
  without spending its lead window.
- `server/src/nativeQueueDetail.test.ts` covers a start from either overlapping entry, and
  `server/src/nativeTv.test.ts` covers the guide's stop reasons for a shadowed entry. An
  independent review found both of those gaps in the first version.
