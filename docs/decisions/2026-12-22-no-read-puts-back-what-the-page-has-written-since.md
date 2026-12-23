# No read puts back what the page has written since

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Correctness / client state
- **Supersedes:** —
- **Superseded by:** —
- **Builds on:** [a revalidate never overwrites a write it did not see](2026-08-27-a-revalidate-never-overwrites-a-write-it-did-not-see.md)

## Decision

An answer describes the queues as they were when the question was asked. The web page puts an
answer from `/api/queues`, `/api/sets`, or `/api/shelves` on screen only when it has written
nothing since it asked, and was not writing at that moment (`markRead()` in `web/src/lib/api.ts`).
What happens to an older answer depends on who asked:

- **The page load** (`load()`, `fetchAll()`) lets the write end and asks again (`askUntilCurrent()`).
  It cannot only drop the answer, because the page would keep its first outline without posters.
- **The live refresh** (`refreshOne()`) leaves it to the two-second retry, and forgets the ETag.
  With the tag kept, the retry gets `304` for an answer that the page never showed.
  A forced refresh that had to wait, failed, or was dropped stays owed (`isFullReadOwed`), and the
  retry asks for everything.
- **The background pass** (`revalidate()`) and **the quick repaint after an undo**
  (`refreshHistorySnapshot()`) drop it. A full read follows each of them.

While a write has no answer yet, the page load and the live refresh do not ask, because they could
not use the answer. They wait at most 30 seconds for one write. One that lands later counts again.

A command that changes no queue (play, control, a random pick, the TV PIN) does not count as a write.
Every other write counts, also one that changes only people or the Pending list. A list of the
writes that matter would have to grow with every new route, and a route missing from it would bring
this fault back. The price of one that does not matter is one more read.

## Context

A tile moved with the menu jumped back to its old lane, and moved again some seconds later. The
rule of August 27 covered the background pass only. The page load and the live refresh had the same
fault, and the window for it is as long as `/api/queues` takes: 2.1 to 2.7 seconds on a warm server
with 26 queues.

## Why

- **The page, and not the server.** The first report blamed an answer that the server had kept. The
  server does keep the parsed queues, but every write changes the version they are kept under. So a
  read that starts after the write has the move, and a change there would fix nothing.
- **Play is not a write here.** Starting a television can take many seconds, and people press play
  while the page is still loading. The posters must not wait for that.
- **A page load without a write is unchanged.** It asks once and waits for nothing new.

## Evidence

- `e2e/moved-tile-stays-test.ts` holds an early answer back until the move is saved, and writes down
  each lane the tile is seen in. Before the change: `priority, random, priority, random` during a
  page load. Now: `priority, random`.
- The same script asks the server directly after the write, and the answer has the move.
- `web/src/lib/api.test.ts` has the rule itself: one question without a write, a second one after a
  write, none during a write, and no wait for a play command.
- `web/src/state/live.test.ts` has the ETag of a dropped answer, and the repaint after an undo.
- `/api/queues` on a test server took 0.64 to 0.79 seconds right after a write, and 0.50 to 0.83
  seconds without one.
