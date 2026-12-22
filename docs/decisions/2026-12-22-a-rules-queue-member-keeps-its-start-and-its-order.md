# A rules queue's member keeps its start and its order

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Correctness / data model
- **Supersedes:** —
- **Superseded by:** —
- **Builds on:** [a collection member covers its shows](2026-08-17-a-collection-member-covers-its-shows.md),
  [a collection order can override and reset to Plex](2026-08-30-a-collection-order-can-override-and-reset-to-plex.md)

## Decision

A member of a rules queue stores `start` and `collection_order`. Both are cleaned by the same
functions that clean a queue entry's (`normalizeStart` and `normalizeCollectionOrder` in
`server/src/entryFormat.ts`). Three rules follow from a start that stays:

- **A split collection reads its start as a whole one does.** With `collection_members: split`,
  the shows before the named one stay out of the pool, and the named show begins at the episode.
- **A member's start is also the rule pool's floor for that show.** A member that has played to
  its end contributes nothing, so the rule pool offers the same show again. It must not offer the
  episodes that the start skipped.
- **A start on a member has no `history` and no `position_ms`.** The first is an entry's old place
  for its history source, and the second belongs to a section. A member has neither.

## Context

A member tile has always offered "choose where this show starts", and `memberBuckets()` has always
passed the member's start to the resolver. The write between them, `memberWriteValue()` in
`server/src/sets.ts`, lists the fields to keep, and neither field was on the list. The page
showed the choice until the next read, and then it was gone, with no error.

## Why

- The engine already honored the field, so removing the control would have removed a working
  feature to match a faulty write.
- One cleaning rule for entries and members means that the two cannot accept different values.

## Evidence

- `e2e/member-start-test.ts` runs the real server over a stub Plex: the registry, the tile, the
  lineup preview, undo, and redo. Nine of its checks fail on the old write.
- `e2e/collection-covers-its-shows-test.ts` has the split and the finished-member cases. Four of
  them fail on the old engine.
- `e2e/verify-member-optimistic.ts` picks a start in the browser and reads it after a reload.
