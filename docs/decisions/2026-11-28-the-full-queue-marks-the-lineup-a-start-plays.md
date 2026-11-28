# The full queue marks the lineup a start plays, on the entry that plays it

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** API / native TV
- **Supersedes:** In part, item 1 of [The native TV reads the whole queue, starts from any item, reads history by sitting, and marks queue-owned items](2026-10-22-the-native-full-queue-history-and-watched-api.md): its rule that a lineup item is claimed by the first entry holding it, and its item cap, which could drop a lineup item.
- **Superseded by:** —

## Decision

The native TV now opens a queue on **Up next**, built from each item's `lineupIndex` in
`GET /api/native/queues/:setId/full`. So the lineup marks in that response must match what a
start plays. The response shape does not change.

1. **Tonight's lineup is the session's first window.** `fullQueueFor` cuts the engine's lineup
   the way a plain start does: the first 2000 items (`SESSION_MAX_ITEMS`), then the queue's
   `max_items`. Both paths use `server/src/nativeLineup.ts`. `lineup.count`,
   `lineup.endPosition`, `lineupIndex`, and `isNext` describe that window.
2. **A plain start plays the draw the page showed.** A random-order Picks queue and a Rules
   queue draw a new lineup at every `buckets()` call. So `fullQueueFor` keeps the draw it
   returned, in memory, for that queue. The next start of that queue that names no item, within
   10 minutes, plays that draw instead of drawing again. The draw is used once. A watched mark
   from the TV, or a seasonal reset of the queue, drops it. A start from a chosen item, a
   refill, and an ordered queue draw as before.
3. **A lineup item is marked on the entry that plays it.** Lineup items that name their entry
   (`queueEntryKey`) are placed first. So an unnamed copy cannot take a slot that a later item
   names. An unnamed item then takes the first copy left that is not watched, because the
   engine does not choose a watched copy. Otherwise it takes the first copy left. One file
   listed twice still marks each copy once.
4. **The item cap never drops a lineup item, and the response stays bounded.** The lineup is
   listed whole. Other items fill what is left of `FULL_QUEUE_MAX_ITEMS` (2000), so a response
   still holds at most 2000 items. `isTruncated` still says when items were left out.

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

The kept draw is short-lived and used once, so a stale lineup cannot play for long. Marks from
the TV drop it at once. Each fix keeps older TV builds working: they read the same fields, and their
lineup line now falls where the start ends.

## Evidence

- `server/src/nativeQueueDetail.test.ts` covers the named entry, an unnamed copy before a named
  one, the unwatched copy, one file listed twice, and the bounded cap.
- `server/src/nativeLineup.test.ts` covers the window cuts, and a kept draw that is used once,
  expires, is dropped, and is never used when empty.
- `server/src/nativeTv.test.ts` covers a plain start of a random-order queue playing the shown
  draw, and a watched mark dropping it.
