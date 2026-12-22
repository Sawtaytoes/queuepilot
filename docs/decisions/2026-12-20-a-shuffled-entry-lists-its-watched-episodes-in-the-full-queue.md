# A shuffled entry lists its watched episodes in the full queue

- **Status:** Accepted
- **Date:** 2026-12-20
- **Type:** API / native TV
- **Supersedes:** In part, item 4 of [The full queue marks the lineup a start plays, on the entry that plays it](2026-11-28-the-full-queue-marks-the-lineup-a-start-plays.md): its statement that the full queue's in-order listing can leave out an episode that a shuffled shared-server show picked, so that the pick goes to the lineup group with no entry key. The lineup group itself stays.
- **Superseded by:** —

## Decision

`expandEntry` lists a shuffled entry's watched episodes, on a shared server too. It passes a new
`isWatchedIncluded` flag to `resolveMember()`, set when the entry's `item_order` is `shuffle`.

- The flag turns off only the show branch's watched filter, which on a shared server reads each
  episode's Plex play count. The shuffle draws from watched episodes, so the listing now holds
  every episode the shuffle can pick.
- The listing stays in Plex order. The flag does not shuffle, and it does not move a
  half-watched episode to the front.
- Each listed episode keeps its state: `watched` from its play count, or `in_progress` with its
  `viewOffset` as `offsetMs`.
- A shuffled rewatch is now marked on its own entry, with that entry's key. A start from a chosen
  item finds it in both modes (`only` and `continue`), as `spliceStart` reads the same listing.
- An in-order entry is unchanged. The engine plays it from its first unplayed episode, so its
  listing still leaves out watched shared-server episodes.
- The film and collection branches are unchanged. A film's provider resume offset is added only
  when the engine has no queue ledger. So `expandEntry` sets this flag rather than passing an
  empty ledger, which would drop that offset.
- The engine's draw does not change: `nextQueue()` never sets the flag. A start from a chosen
  item does change, because it reads the same listing (`spliceStart`):
  - A start can now begin on a watched episode, such as a shuffled rewatch.
  - `continue` from that episode then plays the entry's unfinished episodes after it, in Plex
    order, and then the rest of the lineup.
  - `continue` from a later episode leaves out a lineup rewatch of an earlier episode of the
    same entry. This follows the rule that a start leaves the entry's earlier items for a later
    sitting, and home-server and queue-owned shuffled entries already worked this way.

## Context

The Up next view on the TV reads `lineupIndex` from `GET /api/native/queues/:setId/full`. A Picks
entry with `item_order: shuffle`, Plex watch history, and a shared Plex server could draw an
episode that was already watched. The listing left that episode out, so the pick went to the
"Also in tonight's lineup" group with `entryKey: null`. The TV then offered no Start here and no
Play only this item for it. A review of the 2026-11-28 change rated this low in likelihood and
not blocking, and it was tracked for a later fix.

## Why

- **The listing must hold what the shuffle can pick.** A pick that its own entry does not list has
  no entry key, and the TV offers its start actions only for an item with one.
- **A flag changes only the watched filter.** An empty ledger would also keep the watched episodes,
  but it would drop a film's provider resume offset. Passing the shuffle itself would list the
  entry out of Plex order.
- **An in-order entry keeps its filter.** The engine never picks a watched shared-server episode
  for it, so listing one would show an item that the entry does not play.

## Evidence

- `server/src/nativeQueueDetail.test.ts`, "a shuffled shared-server entry in the full queue":
  the listing holds the watched, half-watched, and new episodes in Plex order with their resume
  points; an in-order entry still leaves out the watched one; a shuffled shared-server film
  keeps its resume point and its watched state; and a lineup rewatch keeps its entry key, while
  both start modes find it. The first and last tests fail without the flag. A further test
  pins that a `continue` start from a later episode leaves out a lineup rewatch of an earlier
  one.
