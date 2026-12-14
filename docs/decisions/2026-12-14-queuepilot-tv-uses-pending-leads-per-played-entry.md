# QueuePilot TV uses pending leads per played entry, not a blanket cooldown at start

- **Status:** Accepted
- **Date:** 2026-12-14
- **Type:** correctness / playback semantics / native TV
- **Supersedes:** in part,
  [a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched](2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched.md):
  removes the third exception ("QueuePilot TV stamps when the TV reports `playing`"). The pending-lead
  table, settling rule, and the section and shuffled-entry exceptions are unchanged.
- **Superseded by:** —

## Decision

QueuePilot TV uses the same pending-lead path (`promote.recordHandoffLeads`) as Plex handoff,
scoped to each Priority entry whose item actually reports `playing`:

1. `NativePlan` stores `ledItems` (from `QueueResult.ledItems`) and `recordedLeads` (which entries
   in `plan.led` have already been recorded during the sitting).
2. When `nativeEvent` receives `state: "playing"` for an item whose `queueEntryKey` is in
   `plan.led` and not yet in `plan.recordedLeads`, it calls
   `promote.recordHandoffLeads(plan.setId, [entryKey], itemLedMap, new Date())` and adds
   `entryKey` to `plan.recordedLeads`.
3. For ordinary shows, collections, and `lead: once` movies, `recordHandoffLeads` writes a
   `pending_lead` row and does **not** stamp `lead_cooldown`. A later scan spends the window only
   once a handed-off item no longer resolves (watched or skipped).
4. Priority entries later in the lineup whose items never report `playing` receive neither a
   `pending_lead` nor a `lead_cooldown` row.
5. Section and shuffled entries (omitted from `ledItems`) still stamp `lead_cooldown` when their
   own item reports `playing`, not when an earlier entry starts.

## Context

On 2026-12-14 during live QueuePilot TV playtesting, a queue had two Priority shows at the head of
a 12-item shuffled lineup. Starting the first show and exiting after 11 seconds stamped
`lead_cooldown` on **both** Priority shows at the first `playing` event (1 second into playback),
even though the first episode was never watched (and was too short for Plex to save a `viewOffset`)
and the second Priority show never played a single frame. Both Priority shows dropped into the
random pool and an in-progress pool show took the head.

The 2026-12-02 pending-lead fix had left QueuePilot TV out on the assumption that a `playing`
event proved delivery. In practice, `playing` proves only that playback opened, not that an
episode was watched — and it proves nothing at all about a second Priority entry later in the
lineup.

## Why

- **Matches the owner's rule on every client:** a Priority entry keeps its rank until its handed-off
  episode is actually watched, whether started via Plex handoff or QueuePilot TV.
- **Never burns unplayed Priority entries:** recording per `item.queueEntryKey` ensures a second
  Priority show in a multi-item lineup keeps its rank if the viewer stops during the first show.
- **Backward-compatible with stored sessions:** `ledItems` and `recordedLeads` are optional on
  `NativePlan`; a session saved before this deploy falls back to the playing item's own `ratingKey`
  (or immediate stamp for a section item) instead of stamping the whole `plan.led` list.

## Evidence

- `server/src/nativeTv.ts` (`NativePlan.ledItems`, `NativePlan.recordedLeads`, `planForQueue`,
  `nativeEvent`).
- `server/src/nativeTv.test.ts` ("native TV records a pending lead only for each Priority entry
  that starts playing"): verifies that playing item 0 and stopping at 11 s calls
  `recordHandoffLeads` only for item 0's entry with its `ledItems`, never calls `recordLead`
  directly, and never touches the unplayed second Priority entry until item 1 actually plays.
