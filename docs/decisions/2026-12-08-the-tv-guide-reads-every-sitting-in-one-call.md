# The TV guide reads every queue's sitting in one call

- **Status:** Accepted
- **Date:** 2026-12-08
- **Type:** API / native TV
- **Supersedes:** —
- **Superseded by:** In part — its reason "One call", the TV's use of the whole guide for Home, and item 6's four queues at a time, by [The TV guide fills its rows one queue at a time](2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time.md); in part — item 3's full queue replacing the seed, by [A queue keeps one shuffled lineup until something plays](2026-12-21-a-queue-keeps-one-shuffled-lineup-until-something-plays.md)

## Decision

QueuePilot TV's Home becomes a TV guide: one row per queue that fits the chosen people, and
each row lists the items of the next sitting and ends where that sitting ends. The server gives
it everything in one call.

1. **`GET /api/native/guide?people=` lists the same queues as `GET /api/native/queues?people=`,**
   in the same order, with the same people rule (`queueMatchesSelection`). The server stays the
   authority for which queues fit. Each queue keeps every catalog field and adds `guide` and
   `error`.
2. **A row's `items` are what a plain start plays first.** `nativeGuide.ts` draws the queue's
   lineup through the engine (`buckets()`), cuts it with `firstWindow()` as a start does, and
   reads Plex metadata for those items in one batched read per server. Each item has the full
   queue's item fields, plus `entryKey`. It does not list the whole queue.
3. **The shown seed covers the guide.** Each row is drawn under a seed kept for that TV and
   queue (`rememberShownSeed()`), with one request order for the whole guide. That TV's next
   plain start within 10 minutes draws under the same seed, so Continue plays the row unless
   the queue or its history changed. The full queue for that queue, opened later, replaces the
   seed, as it does today. A seasonal reset that is due runs before each draw, as at a start.
4. **`sitting` says how the sitting ends:** `playbackLength` (null for infinite), `unit`
   (`entries` on an ordered Picks queue, `items` otherwise), `count` (the items listed), and
   `end`:
   - `length`: the Playback Length is reached after the listed items.
   - `queue`: the queue has nothing more after the listed items (or nothing at all).
   - `infinite`: the Playback Length is infinite, including the legacy `refill: true`.
   - `more`: the Playback Length is longer than one draw and the queue holds more, so QueuePilot
     adds items as the sitting plays.

   `end` uses the session's own rule (`planForQueue()`): a start asks for more after its first
   window exactly when its Playback Length is infinite or longer than what it was handed. Only
   a draw short of the length, in the length's own unit, is checked further:
   - Any queue has more when `max_items` cut items off the draw.
   - A Rules queue draws at most one window (`initialQueueSize`), so a draw that filled the
     window has more, and a draw short of it is the whole pool.
   - A Picks queue has more when an unfinished entry gave nothing to the draw, or when an entry
     in the draw still holds an unwatched item the draw does not list. Only the entries in the
     draw are listed for that check.
   - A Picks queue with `restart_when_exhausted` that has nothing left starts a new round
     inside the sitting. The restart clears the done flags and the queue's own ledger, so the
     end is `more` when a queue-owned item that the row does not list would come back. A Plex
     history entry stays watched in Plex, so it does not count. An entry that did not resolve
     is not done and holds the restart back, so it makes the end `queue`.
   - An ordered queue counts entries. When its draw holds enough items to stop but fewer
     entries than its length, the end is `queue` if nothing is left, else `length`.
5. **Every full-queue item gains `year`** from the same metadata read as its artwork, and so does
   every guide item. Plex's `year` is used first, then the year of `originallyAvailableAt`.
   A guide item that a queue-owned entry plays takes its `state` and `offsetMs` from the
   queue's ledger, as a start resumes it.
6. **One failing queue does not fail the guide.** Its row has `guide: null` and `error` (locked,
   unavailable, or a Plex failure). A caller outside the household is refused (403), as on every
   native route. The guide reads four queues at a time.
7. **No count of items left after the sitting.** Only a whole listing gives an honest count, and
   a whole listing is what made the full queue too slow for Home.

Every change is additive. A TV on 0.6.6 or 0.6.7 reads the same fields from the same routes.

## Context

The TV-guide direction (QueuePilot project notes, 2026-12-02) needs, for each row, each item's
own title, year, length, and art, and the reason the sitting stops: "Stops after this movie",
"Stops after N episodes", "Queue ends after N episodes", or "Keeps playing until you stop". The
full queue (`GET /api/native/queues/:setId/full`) already marked the lineup a start plays, but
it had no year and no stop reason, and it lists every entry through the engine as well as
drawing the lineup.

## Why

- **Cost.** Measured on 2026-12-08 against a production server: the full queue took from under
  1 second to 20 seconds per queue, and 101.5 seconds for all 21 queues one after another. Most
  of that is listing every entry. Home cannot wait for that. The guide reads only what a row
  shows.
- **One call.** Twenty per-queue calls on Home would repeat the device check and the catalog
  read twenty times, and the TV would have to apply the people rule itself.
- **The seed.** Without it, a shuffled queue's row would show one draw and Continue would play
  another.
- **Honest stop reasons.** `more` exists because a sitting can be longer than one draw (a
  Playback Length above the window, or an entry that gives one batch of episodes per draw). The
  row cannot list those items, because they depend on what is watched first.

## Evidence

- `server/src/nativeGuide.test.ts` covers every stop reason by table, the length unit, the
  item fields, and the year.
- `server/src/nativeTv.test.ts` ("native TV guide") covers a Playback Length 1 movie queue, a
  3-episode queue, a sitting longer than the queue, a short draw from an entry that holds more,
  an unfinished entry that gave nothing to the draw, an unresolved entry, an infinite queue and
  the legacy `refill: true`, a short Rules pool, an empty queue that restarts, the people rule
  matching the catalog, the seasonal reset, a plain start that plays the row, one failing queue
  beside a good one, and the route's 200 and 403. After review, it also covers a Rules queue
  whose length is above one window, a draw cut by `max_items`, an ordered queue whose last
  entry fills its length, a queue-owned item's resume point, and a queue that restarts into a
  new round inside the sitting.
- `server/src/nativeQueueDetail.test.ts` covers the full queue's `year`.
