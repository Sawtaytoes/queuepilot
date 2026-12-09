# A lineup reads its episodes, collections, and history in batches

- **Status:** Accepted
- **Date:** 2026-12-09
- **Type:** Performance / provider reads / native TV
- **Supersedes:** In part, [Curated lineups batch fresh entry metadata](2026-10-11-curated-lineups-batch-fresh-entry-metadata.md): its rule that episode lists and collection reads keep their own reads, and its `/library/metadata/<k1>,<k2>` batch path. In part, item 5 of [The TV guide fills its rows one queue at a time](2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time.md): the pages of one history read are now read a few at a time.
- **Superseded by:** —

## Decision

A Picks queue's draw (`buckets()` in `providers/plex.ts`) reads what it needs from Plex before
it resolves the entries, in as few reads as Plex allows. The resolution itself, its order, and
its random draws do not change. A start, a scan, the full queue, and a guide row all draw this
way, so a guide row and the start after it read the same answers.

1. **The direct entries' own rows come from `/library/all?id=<k1>,<k2>,...`,** 50 keys a read,
   with `X-Plex-Container-Size` set to the number of keys. It answers about ten times faster
   than `/library/metadata/<k1>,<k2>,...`. A row is used only for `/library/metadata/<key>`,
   which the draw reads for `type`, `title`, `viewOffset`, and `viewCount`. A missing or doubled
   row keeps its own read, as before.
2. **Each collection entry's collection and members are read at the start,** four collections at
   a time, the same way `collectionItems` reads them: the queue's sections in turn until one has
   the collection. Each path is read once per draw, so two collections in one section share that
   section's collection list. A failed read is not kept, so the draw reads that path itself.
3. **The movies inside those collections** are read with the direct entries' rows (item 1),
   because the draw reads each one's own watch state.
4. **Every show's episodes come from one section listing per 20 shows:**
   `/library/sections/<section>/all?type=4&show.id=<k1>,<k2>,...`, with the media details left
   out. The shows are the direct show entries and the show members of the collections. A member
   the queue skips is not read, and neither is a member before the entry's `start` member in the
   entry's own member order, because the draw reads neither. The same holds for item 3. The listing is grouped by show, and each show keeps the
   listing's own order, which is the order `allLeaves` gives. A show keeps its own `allLeaves`
   read when:
   - the listing holds a row that is not an episode of a show asked for (a server that ignored
     the filter);
   - the listing is cut short (`totalSize` is not the number of rows);
   - the listing failed; or
   - the show's listed episodes are not its `leafCount`.
5. **The watch history and these reads run at once,** and the pages after the first page of one
   history read are read four at a time. The rows keep their page order. When a page does not
   agree with the first page's total (the history changed while it was read), that history is
   read again one page at a time. A short first page is followed one page at a time.
6. **Nothing is kept after the draw.** Every answer, watch state included, is read again for the
   next draw. This record adds no cache.

Remote-server entries, title-only entries, reels, Rules queues, and a queue with one direct
entry and no collection read their entries as before. Item 5's history pages apply to every
history read through `watchedForSet`, Rules queues included.

## Context

After [The TV guide fills its rows one queue at a time](2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time.md),
21 rows on the production server took 14.2 s cold and 9.4 s warm, three rows at a time, and the
first row 1.7 to 2.65 s. The owner said that nearly 10 s warm is still too slow. Almost all of a
row's time was Plex requests made one after another inside the draw: 3 to 162 requests a queue.

## Why

- **Where a row's time went.** One guide pass made 642 Plex requests in all, measured one row at
  a time on December 9 against a copy of the production configuration and the live Plex server.
  Per-show `allLeaves` reads took 6.8 s of it (282 requests), collection `children` reads 3.0 s
  (70), metadata batches 2.7 s (27), history pages 2.6 s (71), and single metadata reads 1.3 s
  (144). One queue read 125 shows' episode lists one at a time.
- **Plex's cost is in the episodes, not the round trips.** Reading 125 `allLeaves` four at a
  time was no faster than one at a time (2.5 s and 1.9 s). One section listing for 20 shows
  took 170 to 200 ms, where their 20 `allLeaves` reads took 420 to 520 ms. Leaving out the
  media details saves a further fifth. A listing across every library (`/library/all?type=4`)
  was slower than one per section.
- **Collections and history do read faster at once.** 69 collection `children` reads took 2.9 s
  one at a time and 0.8 s four at a time. Eleven history pages took 3.5 s one at a time and
  0.7 s all at once.
- **The answers are the same.** For every one of the 271 shows the guide reads, the section
  listing gave the same episodes, in the same order, with the same values in every field the
  draw reads (`ratingKey`, `title`, `grandparentTitle`, `parentIndex`, `index`, `duration`,
  `type`, `extraType`, `viewCount`, `viewOffset`, `originallyAvailableAt`). For 606 rows, each read
  as its queue's own profile, `/library/all?id=` gave the same `type`, `title`, `viewOffset`,
  `viewCount`, `librarySectionID`, and `leafCount` as `/library/metadata/<keys>`. It gave a
  different `duration` for 463 of them, which the draw does not read from that path, so the
  guide's own item read (`artworkFor`) stays on `/library/metadata/<keys>`.
- **Why not a cache.** The reads left are almost all watch state: the episode listings and the
  history. Plex returns a show's episodes and their watch state in one answer, and its show
  totals (`viewedLeafCount`, `updatedAt`) do not change when a viewer's place in an episode
  changes, so a kept episode list cannot be proven current. The only library-only read left is a
  collection's members, and a member re-order in Plex changes no total that QueuePilot can
  check ([A collection re-order is invisible](2026-08-26-a-collection-re-order-is-invisible-so-the-panel-re-reads.md)).
  A kept member list would play an old order after a re-order. So nothing is kept.
- **The shown seed still holds.** A guide row and a plain start draw through the same code, with
  the same reads, under the same seed, so a start within 10 minutes plays what the row showed,
  unless the queue or its history changed.

## Evidence

Measured on December 9, 2026, about 3 to 5 AM CST, from the workspace against a copy of the
production configuration, the live Plex server, and plex.tv, with no writes to Plex. Before is
`main` at `de2077f`.

| Measure (21 queues) | Before | After |
| --- | --- | --- |
| Plex requests, one guide pass | 642 | 303 |
| Plex requests per queue | 3 to 162 | 3 to 45 |
| Sum of row times, one row at a time | 21.4 s | 10.4 s |
| First row, three rows at a time (new process each run) | 2.0 to 2.5 s | 1.3 to 1.5 s |
| All rows, three rows at a time (new process each run) | 6.4 to 10.3 s | 4.2 to 8.0 s |

The production timings after the deploy are in [After the deploy](#after-the-deploy).

- `server/src/providers/queueMetadataBatches.test.ts` draws four queue settings from a fake Plex
  server twice, once reading every path one at a time and once through the prefetch, and
  requires the same lineup. The fixture has movies, shows, two shows with one title whose
  episodes interleave in a listing, a movie collection, a show collection, a shuffled entry, an
  in-progress movie and episode, skipped members, and an entry Plex does not have. It also
  covers one listing per section, each show's own order, another profile's read going to Plex,
  a server that ignores the filter, a cut-off listing, a listing that is not episodes, a
  `leafCount` that does not match, failed reads read again by the draw, a later draw seeing a
  new episode, shared collection reads, and no reads for a queue that cannot be batched.
- `server/src/providers/queueMetadata.test.ts` keeps the 2026-10-11 cases on the new path.
- `server/src/engine/select.test.ts` covers the history pages: read four at a time in page
  order, one page when it holds everything, read again one page at a time when the history
  changed, and a short first page followed one page at a time.

## After the deploy

Measured on the production server over HTTPS on December 9, 2026. The TV's order was used:
the catalog (`/api/native/queues?people=`), then one `GET /api/native/guide/:setId` per queue,
three at a time, in catalog order.

- **Before:** the build of `de2077f`, measured at 3:57 AM CST.
- **After:** the build of `a0040ca` (#404 and #405), deployed at 4:32 AM CST.
- **Cold:** the first run after the restart. **Warm:** the runs in the next two minutes.

| Measure (21 queues) | Before, two runs | After, cold | After, warm (seven runs) |
| --- | --- | --- | --- |
| First row on screen | 2.35 s, 1.75 s | 1.60 s | 0.68 to 1.25 s, most near 0.7 s |
| First eight rows | 4.88 s, 5.35 s | 4.10 s | 2.5 to 3.9 s |
| All 21 rows | 10.55 s, 10.21 s | 9.04 s | 5.5 to 6.5 s in five runs; 8.9 s and 11.5 s in two |

No row failed in any of these runs.

The targets were 0.5 s for the first row and 2 s for all rows, warm. Neither is met. Where the
rest of the time goes, warm:

- Three queues take 1.9 to 2.7 s each, and they set the total. One reads 125 shows' episodes,
  and the other two read thousands of episodes from a large section, plus a long watch
  history.
- Plex's cost grows with the episodes it returns. The episode listings and the history are
  watch state, so they are read fresh for every row (see Why).
- Meeting the targets needs fewer episodes read per row. That means keeping each show's episode
  list between draws and reading only what changed. Plex gives no proof of what changed: a
  viewer's place in an episode changes no show total. So this needs its own decision and
  evidence before it can keep the shown seed's promise.
