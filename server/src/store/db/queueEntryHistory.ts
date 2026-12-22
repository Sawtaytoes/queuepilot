// Per-queue watch history for entries that opt out of their provider's shared watched marks.
// Durable by definition, so it lives in queuepilot.sqlite rather than the deletable Plex cache.
//
// ⚠️ EVERY CLEAR OF ONE ENTRY OR ITEM ALSO SETTLES ITS OUTSIDE PLAYS. The provider still holds
// the history row of a play this forgets, so a clear that did not settle it would be undone by
// the next count (`outsidePlays.ts`). It is done here, not at the call sites, so a new one
// cannot miss it. `savePosition` settles for the same reason when it reopens a finished item.
// `clearSet` does not: a whole-queue reset starts a new period, and `watchedReset.ts` forgets
// what the old one settled.
import { bookOfRecord, prepareChecked } from "./open.js"
import {
  settleEntry,
  settleItem,
} from "./queueOutsidePlay.js"

export interface QueueItemProgress {
  isCompleted: boolean
  positionMs: number
  durationMs: number
}

export function completedFor(
  setId: string,
  entryKey: string,
): Set<string> {
  const rows = prepareChecked<{ item_key: string }>(
    bookOfRecord(),
    `SELECT item_key FROM queue_entry_history
     WHERE set_id = :set_id AND entry_key = :entry_key AND is_completed = 1`,
  ).all({ set_id: setId, entry_key: entryKey })
  return new Set(rows.map((row) => String(row.item_key)))
}

/** One item's completion, by primary key: a playback heartbeat asks this on every tick. */
function isItemCompleted(
  setId: string,
  entryKey: string,
  itemKey: string,
): boolean {
  return Boolean(
    prepareChecked<{ is_completed: number }>(
      bookOfRecord(),
      `SELECT is_completed FROM queue_entry_history
       WHERE set_id = :set_id AND entry_key = :entry_key AND item_key = :item_key`,
    ).get({
      set_id: setId,
      entry_key: entryKey,
      item_key: itemKey,
    })?.is_completed,
  )
}

export function progressFor(
  setId: string,
  entryKey: string,
): Map<string, QueueItemProgress> {
  const rows = prepareChecked<{
    item_key: string
    is_completed: number
    position_ms: number
    duration_ms: number
  }>(
    bookOfRecord(),
    `SELECT item_key, is_completed, position_ms, duration_ms
      FROM queue_entry_history WHERE set_id = :set_id AND entry_key = :entry_key`,
  ).all({ set_id: setId, entry_key: entryKey })
  return new Map(
    rows.map((row) => [
      String(row.item_key),
      {
        isCompleted: Boolean(row.is_completed),
        positionMs: Number(row.position_ms),
        durationMs: Number(row.duration_ms),
      },
    ]),
  )
}

export function savePosition(
  setId: string,
  entryKey: string,
  itemKey: string,
  positionMs: number,
  durationMs: number,
): void {
  // Only when this REOPENS a finished item. A first play saves positions too, and settling
  // those could hide the very play that finishes it.
  if (isItemCompleted(setId, entryKey, itemKey))
    settleItem(setId, entryKey, itemKey)
  prepareChecked(
    bookOfRecord(),
    `INSERT INTO queue_entry_history
      (set_id, entry_key, item_key, completed_at, is_completed, position_ms, duration_ms)
    VALUES (:set_id, :entry_key, :item_key, 0, 0, :position_ms, :duration_ms)
    ON CONFLICT (set_id, entry_key, item_key) DO UPDATE SET
      is_completed = 0, position_ms = excluded.position_ms, duration_ms = excluded.duration_ms`,
  ).run({
    set_id: setId,
    entry_key: entryKey,
    item_key: itemKey,
    position_ms: Math.max(0, Math.round(positionMs)),
    duration_ms: Math.max(0, Math.round(durationMs)),
  })
}

/**
 * Record one item complete. `completedAtSec` defaults to now; a play counted from the
 * provider's history passes the moment it was watched, so "undo the latest completion" still
 * undoes the most recent play rather than the most recent import.
 */
export function markCompleted(
  setId: string,
  entryKey: string,
  itemKey: string,
  completedAtSec: number = Date.now() / 1000,
): void {
  prepareChecked(
    bookOfRecord(),
    `INSERT INTO queue_entry_history
       (set_id, entry_key, item_key, completed_at, is_completed, position_ms, duration_ms)
     VALUES (:set_id, :entry_key, :item_key, :completed_at, 1, 0, 0)
     ON CONFLICT (set_id, entry_key, item_key)
     DO UPDATE SET completed_at = excluded.completed_at, is_completed = 1,
       position_ms = 0, duration_ms = 0`,
  ).run({
    set_id: setId,
    entry_key: entryKey,
    item_key: itemKey,
    completed_at: Math.floor(completedAtSec),
  })
}

export function clearCompleted(
  setId: string,
  entryKey: string,
): number {
  settleEntry(setId, entryKey)
  const result = prepareChecked(
    bookOfRecord(),
    "DELETE FROM queue_entry_history WHERE set_id = :set_id AND entry_key = :entry_key",
  ).run({ set_id: setId, entry_key: entryKey })
  return Number(result.changes)
}

/**
 * Delete EVERY row this set owns — both completions and partial positions.
 *
 * The second of the three things a seasonal reset clears
 * (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year). It is not
 * the same operation as `clearCompleted` run once per entry: an entry whose LINE was edited or
 * re-keyed since it played leaves rows under a key no current entry answers to, and a per-entry
 * loop cannot see them. A partly watched series would then resume at the episode it reached,
 * with nothing on screen to explain why.
 *
 * Returns the number of rows removed, which is what the confirm dialog counts.
 */
export function clearSet(setId: string): number {
  const result = prepareChecked(
    bookOfRecord(),
    "DELETE FROM queue_entry_history WHERE set_id = :set_id",
  ).run({ set_id: setId })
  return Number(result.changes)
}

/** Undo the most recent manual/observed completion for one entry. Partial positions stay. */
export function undoLatestCompleted(
  setId: string,
  entryKey: string,
): string | null {
  const row = prepareChecked<{ item_key: string }>(
    bookOfRecord(),
    `SELECT item_key FROM queue_entry_history
     WHERE set_id = :set_id AND entry_key = :entry_key AND is_completed = 1
     ORDER BY completed_at DESC, item_key DESC LIMIT 1`,
  ).get({ set_id: setId, entry_key: entryKey })
  if (!row) return null
  settleItem(setId, entryKey, String(row.item_key))
  prepareChecked(
    bookOfRecord(),
    `DELETE FROM queue_entry_history
     WHERE set_id = :set_id AND entry_key = :entry_key AND item_key = :item_key`,
  ).run({
    set_id: setId,
    entry_key: entryKey,
    item_key: row.item_key,
  })
  return String(row.item_key)
}

/** Forget one item's ledger row — completion and position both. The native "Mark unwatched". */
export function clearItem(
  setId: string,
  entryKey: string,
  itemKey: string,
): boolean {
  settleItem(setId, entryKey, itemKey)
  const result = prepareChecked(
    bookOfRecord(),
    `DELETE FROM queue_entry_history
     WHERE set_id = :set_id AND entry_key = :entry_key AND item_key = :item_key`,
  ).run({
    set_id: setId,
    entry_key: entryKey,
    item_key: itemKey,
  })
  return Number(result.changes) > 0
}
