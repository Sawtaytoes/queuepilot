# A lead window is spent when a later scan sees the dispatch watched

- **Status:** Accepted
- **Date:** 2026-12-02
- **Type:** correctness / playback semantics / data
- **Supersedes:** in part,
  [the-lead-window-is-stamped-when-playback-starts](2026-08-26-the-lead-window-is-stamped-when-playback-starts.md):
  the stamp at the moment the handoff returns. That record's engine/store boundary is
  unchanged — the engine still only REPORTS `led` and holds no database handle. The bound
  gate now WRITES, though: it settles a pending lead on every scan that asks it, a preview
  included. That is safe because settling only records a delivery the scan can already see,
  and it never spends a window for a dispatch nobody watched.
- **Superseded by:** in part,
  [queuepilot-tv-uses-pending-leads-per-played-entry](2026-12-14-queuepilot-tv-uses-pending-leads-per-played-entry.md)
  (removes the QueuePilot TV exception; the pending-lead rule and settling logic remain in force).
- **Completes:** [a-ranked-movie-leads-until-it-is-watched](2026-09-23-a-ranked-movie-leads-until-it-is-watched.md),
  which fixed the 2026-09-23 failure for a film by never asking the gate, and left a ranked
  SHOW, a collection, and a film told `lead: once` spending their window at the handoff.

## Decision

A successful handoff no longer stamps `lead_cooldown`. It writes a **pending lead**: a
`pending_lead` row with the set, the entry key, the dispatch time, and the ratingKeys that
entry contributed to the handoff (`QueueResult.ledItems`). The lead gate that
`providers/plex.ts` binds settles that row first, on a later scan, against the ratingKeys the
entry resolves to on that scan:

- **Delivered** — any handed-off item no longer resolves, because it was watched or skipped.
  `lead_cooldown.led_at` is stamped as of the DISPATCH (never moved earlier than a stamp
  already there), and the pending row is deleted. The gate then reads the window as before.
- **Not delivered** — every handed-off item still resolves. Nothing changes: no window, so the
  entry keeps its rank and leads again. The pending row stays, because a scan seconds after
  the handoff cannot tell a dead client from a live one whose progress Plex has not written.
  The next dispatch of the same entry replaces it.

Three exceptions keep the old behavior, and each is named in code:

- A **section entry** replays the same item every sitting, so its handoff can never be seen
  as watched. The engine leaves it out of `ledItems`, and the session stamps it at the
  handoff, as before.
- A **shuffled entry** (`item_order: shuffle`) keeps watched items in its draw and redraws on
  every scan. A handed-off item can drop out unwatched, or stay listed after it was watched.
  The engine leaves it out of `ledItems` too, and it is stamped at the handoff.
- **QueuePilot TV** stamps when the TV reports `playing`, which is already evidence of
  playback. It is unchanged.

Removing or moving an entry (`clearLead`) and a seasonal reset (`clearSetLeads`) delete the
pending row with the cooldown. A seasonal reset does not count it, because it is not a spent
window.

## Context

The owner's rule: *a Priority entry plays the required number of episodes and is then done
for that day.* A window is spent when an entry has DELIVERED what it owes. A playQueue that
Plex accepted is not evidence that anybody watched a frame. On 2026-09-23 the client died after
the handoff, the window was stamped 12 seconds after dispatch, and the rescan demoted Rank 1.

## Why

- **It reuses the scan's own watched-state read.** The resolver already computes what each
  entry still owes. A handed-off item that dropped out of that list is the delivery. No
  now-playing subscription, no new Plex call, and no dependency on `viewOffset`, which Plex
  writes late or never.
- **It does not widen to "zero progress keeps its rank".** A collection whose first member was
  watched resolves to its next member with zero progress. That member was not handed off, so
  the first member's absence is the delivery, and the window is spent. A ranked collection
  still leads once per window.
- **The stamp is as of the dispatch** — the time taken just before the handoff, not when it
  returns — so a show watched at 18:00 and seen at 20:00 is held
  until 10:00 the next day under the 16h default, the same as before.
- **Not delivered keeps the row.** Deleting it on an undelivered read would let a scan that
  arrives before Plex writes any progress erase a sitting that is playing, and the entry would
  lead again the next day.

## Evidence

- `e2e/priority-lane-test.ts` case 10: a ranked show dispatched, then nothing watched, keeps its
  head, is not suppressed, and has no window; after its handed-off episode shows as watched it
  is suppressed and the window is stamped as of the dispatch. A film told `lead: once`,
  dispatched and never watched, keeps Rank 1 and its lead. With the old stamp at the handoff,
  the four rank-keeping checks fail.
- `e2e/pending-lead-session-test.ts` drives the shipped `session.startSession()` through a
  successful handoff and checks that it leaves a pending lead and no window.
- `server/src/promote.test.ts` covers delivered, not delivered, the earlier-stamp guard, and
  the clears.
- `server/src/promote.ts` — `recordHandoffLeads`, `recordPendingLead`, `settlePendingLead`,
  and `canLeadAfterSettling`.
- `server/src/store/schema.sql` — `pending_lead`.
