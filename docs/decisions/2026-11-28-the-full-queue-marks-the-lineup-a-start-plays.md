# The full queue marks the lineup a start plays, on the entry that plays it

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** API / native TV
- **Supersedes:** In part, item 1 of [The native TV reads the whole queue, starts from any item, reads history by sitting, and marks queue-owned items](2026-10-22-the-native-full-queue-history-and-watched-api.md): its rule that a lineup item is claimed by the first entry holding it, and its item cap, which could drop a lineup item.
- **Superseded by:** —

## Decision

The native TV now opens a queue on **Up next**, built from each item's `lineupIndex` in
`GET /api/native/queues/:setId/full`. So the lineup marks in that response must match what a
start plays. Three rules in `server/src/nativeQueueDetail.ts` change. The response shape does
not change.

1. **Tonight's lineup is the session's first window.** `fullQueueFor` cuts the engine's lineup
   to the queue's `max_items`, the way `planForQueue` cuts it before it hands the window to the
   TV. Both call the same `sessionWindow()`. `lineup.count`, `lineup.endPosition`,
   `lineupIndex`, and `isNext` describe that window.
2. **A lineup item is marked on the entry that plays it.** When two entries hold the same
   item, the entry that the lineup item names (`queueEntryKey`) wins. Without a name, the first
   copy that is not watched wins, because the engine does not choose a watched copy. Otherwise
   the first copy wins, as before. One file listed twice still marks each copy once.
3. **The item cap never drops a lineup item.** An item that holds a `lineupIndex` is listed
   even past `FULL_QUEUE_MAX_ITEMS` (2000). `isTruncated` still says when the cap left items
   out. So a response can hold 2000 items plus the lineup items after them.

## Context

Until now, the TV's queue page listed the whole ordered queue, and the lineup marks only drew
the "tonight's lineup ends here" line. Up next makes those marks the list itself, so a wrong
mark now hides an item, or shows one that a start does not play.

## Why

An independent review of the TV change found three ways that Up next could disagree with the
start. A `max_items` cap made Up next longer than the first window. A duplicate item was
marked on a watched copy, so the TV left it out. A long first entry pushed a later lineup item
past the cap. Each fix keeps older TV builds working: they read the same fields, and their
lineup line now falls where the start ends.

## Evidence

`server/src/nativeQueueDetail.test.ts` covers the named entry, the unwatched copy, one file
listed twice, the cap, and `sessionWindow()`. The `nativeTv.test.ts` full-queue tests still
pass unchanged.
