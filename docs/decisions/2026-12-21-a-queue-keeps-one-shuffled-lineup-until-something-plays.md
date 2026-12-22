# A queue keeps one shuffled lineup until something plays

- **Status:** Accepted
- **Date:** 2026-12-21
- **Type:** Correctness / native TV / playback semantics
- **Supersedes:** In part:
  - [The full queue marks the lineup a start plays](2026-11-28-the-full-queue-marks-the-lineup-a-start-plays.md),
    item 2: the seed kept per TV for 10 minutes, which a new full queue replaced.
  - [The TV guide reads every queue's sitting in one call](2026-12-08-the-tv-guide-reads-every-sitting-in-one-call.md),
    item 3: "The full queue for that queue, opened later, replaces the seed."
  - [The TV guide fills its rows one queue at a time](2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time.md),
    item 1: a newer row request keeping its seed over an older one.
- **Superseded by:** —

## Decision

Each queue keeps **one lineup seed** (`nativeLineup.lineupSeed()`). Every read that draws the
queue's lineup uses it, so a guide row, the full queue's Up next, and a start list the same
items in the same order.

1. **One seed per queue, for every TV.** The first read of a queue keeps a new seed. A guide
   row (`GET /api/native/guide`, `GET /api/native/guide/:setId`), the full queue
   (`GET /api/native/queues/:setId/full`), and a TV start draw under it. Another TV reads the
   same seed. The device ID no longer chooses the seed.
2. **No clock.** The seed has no expiry. A queue shows the same shuffled lineup an hour or a day
   later, until something plays.
3. **A play retires it** (`retireLineupSeed()`), and the next read keeps a new one:
   - On QueuePilot TV, at the first `playing` report of a sitting. A start that the viewer backs
     out of before anything plays keeps the lineup.
   - On the Plex path (a card, the web app, or Home Assistant), after a successful handoff.
     That start draws under the kept seed when a TV showed the queue, so it plays what the TV
     showed. With no kept seed, the draw is random, as before.
4. **The answer is still read fresh.** The engine reads the queue, its history, and Plex on
   every read, so an edit, a watched mark, or a play elsewhere changes the lineup as it always
   did. Only the random choices are fixed. Nothing that a read saw is reused, and a refill still
   draws without the seed.
5. **A sitting retires only the seed it drew under** (`NativePlan.drawnSeed`). A refill draws
   without a seed and retires none. A start whose `playing` report arrives after another sitting
   played, and a Plex handoff during which a TV first shows the queue, leave the newer lineup
   alone.
6. **The seed lives in memory.** A restart or a deploy draws a new order.

## Context

The owner saw a different lineup on a Random-order queue after opening it from the TV's Home:
the guide row showed six items, and the queue page, opened next, showed a new order whose
Next item was not in the row. The guide row and the full queue each minted their own seed per
request (`rememberShownSeed()`), and the full queue replaced the guide's seed by design. So
each read drew a new random order, and a start played the order of whichever read came last.

## Why

- **What the guide promises is what plays.** The guide row, the queue page, and Play are three
  views of one sitting. A random order that changes between them looks like a broken queue.
- **Retire on a play, not on a read.** A shuffled entry keeps its watched items, and a random
  pool's order does not depend on history. Without a retire, the same pick would lead again
  after it played. A read changes nothing, so it keeps the seed.
- **The first `playing` report, not the start.** A start that never plays changes nothing the
  viewer saw, which matches how a Priority lead window is spent (2026-12-14).
- **One seed for every TV.** The 2026-11-28 problem with sharing was a shared *result*, which
  could carry a stale decision. A seed fixes only the random choices, and each TV still reads
  everything else afresh, so two TVs that show the same queue now agree.

## Evidence

- Owner report, 2026-12-21, with two photos of a Random-order queue: the Home guide row and
  the queue page, opened next, listed different items in a different order.
- `server/src/nativeTv.test.ts` covers a guide row, then the full queue, then a start drawing
  under one seed. It also covers another TV reading the same seed an hour later, a start that
  does not play keeping the seed, a `playing` report retiring it, and the next read and start
  agreeing on a new seed. A row request held behind another draws the same lineup.
- `server/src/sessionTvApp.test.ts` covers a Plex-path start drawing under the kept seed and
  retiring it after a successful handoff, and a start with no shown lineup drawing as before.
  The first test fails without the `session.ts` change.
- `server/src/nativeLineup.test.ts` covers one seed per queue, kept until retired, and a new
  seed after a retire. It also covers a stale or missing seed that retires nothing.
- An independent review found that a refill or a late report could retire a newer seed.
  `nativeTv.test.ts` and `sessionTvApp.test.ts` cover both, and the Plex handoff.
