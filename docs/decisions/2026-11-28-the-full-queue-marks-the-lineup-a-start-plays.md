# The full queue marks the lineup a start plays, on the entry that plays it

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** API / native TV
- **Supersedes:** In part, item 1 of [The native TV reads the whole queue, starts from any item, reads history by sitting, and marks queue-owned items](2026-10-22-the-native-full-queue-history-and-watched-api.md): its rule that a lineup item is claimed by the first entry holding it, and its item cap, which could drop a lineup item.
- **Superseded by:** In part — item 2's seed kept per TV for 10 minutes, by [A queue keeps one shuffled lineup until something plays](2026-12-21-a-queue-keeps-one-shuffled-lineup-until-something-plays.md); in part — item 4's statement that a shuffled shared-server pick can be left out of its entry's listing, by [A shuffled entry lists its watched episodes in the full queue](2026-12-20-a-shuffled-entry-lists-its-watched-episodes-in-the-full-queue.md)

## Decision

The native TV now opens a queue on **Up next**, built from each item's `lineupIndex` in
`GET /api/native/queues/:setId/full`. So the lineup marks in that response must match what a
start plays. The response shape does not change.

1. **Tonight's lineup is the session's first window.** `fullQueueFor` cuts the engine's lineup
   the way a plain start does: the first 2000 items (`SESSION_MAX_ITEMS`), then the queue's
   `max_items`. Both paths use `server/src/nativeLineup.ts`. `lineup.count`,
   `lineup.endPosition`, `lineupIndex`, and `isNext` describe that window.
2. **A plain start on the same TV draws under the page's seed.** The engine draws a random
   order at every `buckets()` call: for a random-order queue, a shuffled entry, the Random
   lane, and a Rules queue. The Plex provider now reads its random numbers from
   `drawRandom()` (`server/src/drawRandom.ts`). That is `Math.random()`, except inside
   `drawWithSeed()`, which gives one call a seeded generator through `AsyncLocalStorage`.
   `fullQueueFor` draws under a new seed. It keeps the seed in memory for that TV's device ID
   (`X-QueuePilot-Device`) and that queue, for 10 minutes. The next start from that TV that is
   not a refill draws again under the same seed. That covers Continue and a start from a chosen
   item, whose `continue` mode plays the rest of the lineup after the pick:
   - The engine reads the queue, its history, and Plex again. So the start plays what the page
     showed when nothing has changed. When something has changed (a queue edit, a watched
     mark from the TV or the web, a play elsewhere), it plays the current answer.
   - Nothing that the page read is reused, so no stale decision reaches the write side.
   - Another TV, a refill, and a start after 10 minutes draw without the seed, as before. A seed is not used up, so a second plain start within the
     10 minutes draws the same way.
   - A new full queue replaces the seed and prunes every expired seed. Each request takes its
     order (`nextShownOrder()`) when it arrives, so an older request that finishes later, which
     the TV already discarded, cannot replace the seed of the page the TV shows.
   - A seasonal reset that is due now runs when the TV opens the full queue
     (`nativeFullQueue`), before the draw, as it does at a start. It is due either way, and the
     first read settles it, so the start then finds nothing to reset and draws from the same
     state. This is the one write the full queue route makes. Calls for one queue now run one
     at a time (`applySeasonalReset`), because the due check comes before the clear and its
     settlement. Without that, a page and a start that arrive together could both clear.
   - An exhausted queue with `restart_when_exhausted` restarts at the start, in the write side.
     The full queue cannot draw the new round without that write, so it reports
     `isRestartPending: true` (an added field) when its lineup is empty, the queue restarts,
     and the start's write side would leave every stored entry done. It checks that from the
     draw's own `revived` and `newlyDone` decisions.
     The TV then says that Continue starts the queue over.
   - A Priority lead cooldown that ends between the page and the start changes the lineup, as
     any change of state does.
3. **A lineup item is marked on the entry that plays it, with the window it plays.** The
   engine now stamps every pick with `lineupEntryKey`, the entry it came from, whatever that
   entry's history source. Only the full queue reads it. Plans and sessions copy their fields
   by name, so it is not stored. Lineup items that name their entry (`lineupEntryKey`, else
   `queueEntryKey`) are placed first. So an unnamed copy cannot take a slot that a later item
   names. An unnamed item then takes the first copy left that is not watched, because the
   engine does not choose a watched copy. Otherwise it takes the first copy left. One file
   listed twice still marks each copy once. A lineup item's `section` is the window the engine
   stamped on it (`sectionStartMs`, `sectionEndMs`). The other items of an entry that the
   lineup draws from have none, because the engine stamps only the first unit an entry
   contributes, and the listing could only guess which unit that is. A start from a chosen item
   (`spliceStart`) applies the window that the row showed (`shownSection`), using the start's
   seeded lineup. Demo reels (`buildReel`) stamp `lineupEntryKey` too.
4. **Every lineup item is listed.** The full queue lists each entry through the engine in
   order, which can leave out an episode that a shuffled shared-server show picked, because its
   play count marks it watched. A lineup item that no listed copy holds is added to one
   `type: "lineup"` group with `entryKey: null`. A start from a chosen item and a watched mark
   find the item in the entry's own listing, so they would not find it there. So the group has
   no entry key, which makes the TV offer no start, and the item has `canMarkWatched: false`.
   An item named for an entry that does not list it goes to the group too, never onto another
   entry's copy. A queue-owned entry is listed with its own ledger, as `nextQueue()`
   reads it. Without the ledger, a shared-server listing dropped an episode by its Plex play
   count that the queue had not played, so that episode lost its entry and its actions. A start
   from a chosen item (`continue`) leaves out only that entry's own copies from the rest of the
   lineup, so another entry's copy of the same file still plays.
5. **The item cap never drops a lineup item, and the response stays bounded.** The lineup is
   listed whole. Other items fill what is left of `FULL_QUEUE_MAX_ITEMS` (2000), so a response
   still holds at most 2000 items. `isTruncated` still says when items were left out. The layout
   is chosen from every item, not only the items under the cap. An item without a length (a film's listing
   has none) takes the `duration` from the same Plex metadata read that gives its artwork, so
   the TV's time estimates count it.

## Context

Until now, the TV's queue page listed the whole ordered queue, and the lineup marks only drew
the "tonight's lineup ends here" line. Up next makes those marks the list itself, so a wrong
mark now hides an item, or shows one that a start does not play.

## Why

Two independent review rounds of the TV change found ways that Up next could disagree with the
start:
- A `max_items` cap made Up next longer than the first window.
- A duplicate item was marked on the wrong copy.
- A long first entry pushed a later lineup item past the cap.
- A shuffled queue's start drew a different lineup from the one the page showed.
- A shuffled shared-server episode in the lineup was missing from the list.

The third review found that keeping the page's whole result went too far:
- It played a removed item after a queue edit.
- It passed old write decisions to the start.
- One TV could use another TV's draw.
- A Priority-default queue with a shuffled entry still drew again.

A seed has none of these problems. It fixes only the random choices, and the start reads
everything else again. Each fix keeps older TV builds working: they read the same fields. A
call without a device ID draws without a seed, as before.

## Evidence

- `server/src/nativeQueueDetail.test.ts` covers the named entry, an unnamed copy before a named
  one, the unwatched copy, one file listed twice, and the bounded cap.
  It also covers a lineup item that no listed copy holds, and one named for an entry that does
  not list it. It covers a provider-history pick marked on the entry the engine
  stamped, the engine's window on a shuffled pick, and a layout chosen from every item.
- `server/src/nativeLineup.test.ts` covers the window cuts and the kept seed: per TV and queue,
  an older request that finishes later, expiry, and pruning. It also covers seeded draws: they repeat, stay inside their own call
  across awaits and beside another draw, and fall back to `Math.random()`.
- `server/src/nativeTv.test.ts` covers a plain start that draws under the seed of that TV's
  full queue, and another TV and a late start that draw without it. It also covers the seasonal reset
  that runs before the full queue's draw, and `isRestartPending`.
