# The TV guide fills its rows one queue at a time

- **Status:** Accepted
- **Date:** 2026-12-08
- **Type:** API / native TV / performance
- **Supersedes:** In part, [The TV guide reads every queue's sitting in one call](2026-12-08-the-tv-guide-reads-every-sitting-in-one-call.md): its reason "One call", the TV's use of the whole guide for Home, and item 6's four queues at a time (now three). What a row holds, the shown seed, the stop reasons, and `year` are unchanged.
- **Superseded by:** In part — item 5's pages of one history read, which are now read a few at a time, by [A lineup reads its episodes, collections, and history in batches](2026-12-09-a-lineup-reads-its-episodes-in-batches.md); in part — item 1's newer row request keeping its seed, by [A queue keeps one shuffled lineup until something plays](2026-12-21-a-queue-keeps-one-shuffled-lineup-until-something-plays.md)

## Decision

The TV draws Home in two steps, and the server reads less Plex for each row.

1. **`GET /api/native/guide/:setId` gives one queue's row:** `{id, guide, error}`. `guide` and
   `error` are exactly what `GET /api/native/guide?people=` gives that queue. A queue that is
   locked, unavailable, or unknown, or whose Plex read failed, answers `200` with `guide: null`
   and its `error`. A caller outside the household answers `403`. The row's draw keeps its seed
   for the TV under an order taken when the request arrives, so a newer row request keeps its
   seed over an older one still being read.
2. **The TV fills Home in screen order.** It reads `GET /api/native/queues?people=` and draws
   every queue's title and faces at once. Then it asks for each queue's row, three at a time,
   the visible rows first. The server still decides which queues fit the people, through the
   catalog. `GET /api/native/guide?people=` stays, unchanged in shape, for any TV that calls it.
   No released TV calls either guide route yet. When a TV asks for the same queue's row again,
   it shows only the newest request's answer: an older answer that arrives late was drawn under
   a seed the server no longer keeps.
3. **A plex.tv read is kept for one minute and shared.** `nativePlex.ts` keeps each answer
   to `GET /api/v2/home/users`, `GET /api/v2/user`, and `GET /api/v2/resources` per token for
   60 seconds, and a read still in flight is shared. Only a success is kept, and each caller
   gets its own copy. A profile switch still in flight is shared too; its token is kept for ten
   minutes, as before.
4. **A guide row reads each Plex path once** (`plexReadSnapshot.ts`). The row's access is a
   snapshot of one moment, so a repeated read in that row gives the first read's answer. Each
   caller gets its own copy, and a failed read is not kept. Only guide rows use it. A start, a
   scan, and the full queue read Plex fresh.
5. **The watch history is read for every account and section at once** (`watchedForSet` in
   `engine/select.ts`). The answer is their union, so the order does not matter. The pages of
   one account and section stay in order. Starts and scans get this too.
6. **The whole guide reads three queues at a time, not four.** Three was the fastest limit
   measured (see Why and Evidence).

Every change is additive. A TV on 0.6.6 to 0.6.8 reads the same fields from the same routes.

## Context

The whole guide answered only after every queue's draw. On the production server it took
25.4 s cold and 17.9 s warm for 21 queues (December 8, coordinator), and 15.7 s and 17.3 s in
two later calls at about 9:30 PM CST. The catalog took 0.23 to 0.33 s. Home looked broken
while the TV waited.

## Why

- **Where the time went.** Each queue was profiled one at a time against a copy of the
  production configuration, with the live Plex server and plex.tv (about 9:35 PM CST). Almost
  all of a row's time is Plex requests made one after another: 7 to 192 requests a queue, 15
  to 40 ms each, 0.25 to 4.5 s a queue, and 22.6 to 43.2 s for all 21 in a row.
  - About 0.25 to 0.3 s of every row was plex.tv authorization that is the same for every row
    (`/home/users`, `/resources`, and the device check), 5 to 6 s over 21 rows.
  - Repeated reads inside one row cost up to 0.9 s a row and about 3.5 s in total: one row read
    the same collection list 27 times, and a short row read the watch history twice.
  - The watch history was read one account and section after another: up to 12 reads a row.
  - The rest is the engine's own draw, which resolves each entry in turn
    (`providers/queueMetadata.ts` keeps resolution and its random order sequential). This
    change leaves the draw itself alone.
- **Plex, not this process, sets the pace.** Reading rows at once did not scale: one at a time
  took 23.4 s for all rows, two 12.4 s, three 11.1 s, four 13.7 s, and six 13.9 s. Running all
  21 at once made plex.tv refuse the burst of profile switches. So more parallel reads do not
  help, and the order of reads does: the rows the viewer sees come first.
- **Why not one call.** The earlier record chose one call so that the device check and the
  catalog are not repeated per row, and so the TV does not apply the people rule. The people
  rule stays on the server through the catalog, the row route does not read the catalog, and
  the device check is now a kept plex.tv answer. The cost of one call is that the first row
  waits for the last.
- **Why not keep rows.** A kept row could show what a start would no longer play: Plex history
  changes outside QueuePilot (another app, another device), and no edit or mark here can
  forget it. Every row is drawn fresh, under the seed its start uses.
- **Why a minute for plex.tv.** The Home's members, a token's servers, and a token's owner
  change rarely, and a profile token is already kept for ten minutes. A minute is the longest
  that one Home screen, with its catalog and rows, asks the same question.

## Evidence

Measured on December 8, about 9:45 to 10:00 PM CST, from the workspace against a copy of the
production configuration, the live Plex server, and plex.tv. Before is `main` at `7c409d8`.

| Measure | Before | After |
| --- | --- | --- |
| Whole guide, 21 queues | 13.2 s, 13.7 s, 15.5 s (four at a time) | 12.0 s, 12.5 s (four at a time); 10.5 s (three at a time, as merged) |
| First row on screen (catalog, then rows three at a time) | the whole guide: 13.2 to 15.5 s | 2.4 to 2.8 s |
| First eight rows (three at a time) | the whole guide | 6.2 to 6.6 s |
| All 21 rows (three at a time) | the whole guide | 11.1 to 11.3 s |

The numbers on the production server after the deploy are in
[After the deploy](#after-the-deploy).

- `server/src/nativeTv.test.ts` ("native TV guide") covers the row route: a row alone equals
  the whole guide's row, a plain start plays the row it showed, a newer row request keeps its
  seed over an older one still being read, a failing or unknown queue gives its reason, the
  route's 200, `no-store`, and 403, and that guide rows read through a snapshot while a start
  does not.
- `server/src/plexReadSnapshot.test.ts` covers one read per path, a shared read in flight, a
  copy per caller, a separate read per token, and a failed read that is not kept.
- `server/src/nativePlex.test.ts` covers a kept answer per token, its expiry after a minute, a
  shared read in flight, a failed read that is not kept, a copy per caller, and a shared
  profile switch.
- `server/src/engine/select.test.ts` covers the history union, the reads at once, and the
  pages of one read in order.
- The plex.tv cache, the shared switch, the snapshot's copy, the snapshot wiring, the row's
  seed order, and the history reads at once each made a new test fail when undone.

## After the deploy

Measured on the production server over HTTPS on December 8, 2026. Before is the build of
`7c409d8`; after is the build of `a1d5187` (this decision), deployed at 10:46 PM CST. The
first "after" row run came right after the restart (cold). The two whole-guide runs came next,
and the second row run came after them, about 30 seconds after the first began (warm).
Rows were read in the catalog's order, three at a time, as the TV is to read them.

| Measure | Before | After, cold | After, warm |
| --- | --- | --- | --- |
| Catalog (`/api/native/queues?people=`) | 0.23 to 0.33 s | 0.03 s | 0.03 s |
| First row on screen | the whole guide: 11.9 to 25.4 s | 2.65 s | 1.70 s |
| First eight rows | the whole guide | 7.3 s | 5.7 s |
| All 21 rows, one route call each | the whole guide | 14.2 s | 9.4 s |
| Whole guide (`/api/native/guide?people=`) | 25.4 s cold, 17.9 s warm (coordinator); 15.7 and 17.3 s at about 9:30 PM, and 12.7 and 11.9 s at 10:28 PM | — | 9.1 s, 8.8 s |

No row failed in any of these runs.
