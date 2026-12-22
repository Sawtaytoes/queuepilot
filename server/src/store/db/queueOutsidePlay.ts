// Which provider history rows a queue has already counted, and where a queue with no period
// boundary of its own started counting.
//
// decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.
// Durable by definition — losing it lets a play the owner marked unwatched in the queue
// complete the item again — so it lives in queuepilot.sqlite beside `queue_entry_history`.
import { bookOfRecord, prepareChecked } from "./open.js"

/** Every play id this queue has already counted. */
export function countedPlayIds(setId: string): Set<string> {
  const rows = prepareChecked<{ play_id: string }>(
    bookOfRecord(),
    "SELECT play_id FROM queue_outside_play WHERE set_id = :set_id",
  ).all({ set_id: setId })
  return new Set(rows.map((row) => String(row.play_id)))
}

/** Remember that this queue counted one play. Recording it twice is harmless. */
export function recordCounted(
  setId: string,
  playId: string,
  itemKey: string,
  viewedAt: number,
): void {
  prepareChecked(
    bookOfRecord(),
    `INSERT INTO queue_outside_play (set_id, play_id, item_key, viewed_at)
     VALUES (:set_id, :play_id, :item_key, :viewed_at)
     ON CONFLICT (set_id, play_id) DO NOTHING`,
  ).run({
    set_id: setId,
    play_id: playId,
    item_key: itemKey,
    viewed_at: Math.floor(viewedAt),
  })
}

/** Forget the counted plays from before the current period. They can never be read again. */
export function pruneBefore(
  setId: string,
  sinceSec: number,
): number {
  const result = prepareChecked(
    bookOfRecord(),
    "DELETE FROM queue_outside_play WHERE set_id = :set_id AND viewed_at < :since",
  ).run({ set_id: setId, since: Math.floor(sinceSec) })
  return Number(result.changes)
}

/**
 * The moment a queue with no season and no reset started counting outside plays. The first
 * call ADOPTS `nowSec` and every later call returns that same moment.
 */
export function adoptedSince(
  setId: string,
  nowSec: number,
): number {
  prepareChecked(
    bookOfRecord(),
    `INSERT INTO queue_outside_play_since (set_id, since) VALUES (:set_id, :since)
     ON CONFLICT (set_id) DO NOTHING`,
  ).run({ set_id: setId, since: Math.floor(nowSec) })
  const row = prepareChecked<{ since: number }>(
    bookOfRecord(),
    "SELECT since FROM queue_outside_play_since WHERE set_id = :set_id",
  ).get({ set_id: setId })
  return Number(row?.since ?? Math.floor(nowSec))
}
