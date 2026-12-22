// Through which moment a queue has settled the plays made outside QueuePilot, and where a queue
// with no period boundary of its own started counting.
//
// decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.
// Durable by definition — losing it lets a play the owner marked unwatched in the queue
// complete the item again — so it lives in queuepilot.sqlite beside `queue_entry_history`.
import { bookOfRecord, prepareChecked } from "./open.js"

/** The `item_key` that settles every item under an entry. */
const WHOLE_ENTRY = ""

/** Answers whether one play of one item under one entry is already settled. */
export type IsSettled = (
  entryKey: string,
  itemKey: string,
  viewedAt: number,
) => boolean

/** Everything this queue has settled, read once, as a question about one play. */
export function settledFor(setId: string): IsSettled {
  const rows = prepareChecked<{
    entry_key: string
    item_key: string
    settled_through: number
  }>(
    bookOfRecord(),
    `SELECT entry_key, item_key, settled_through
       FROM queue_outside_play WHERE set_id = :set_id`,
  ).all({ set_id: setId })
  const through = new Map(
    rows.map((row) => [
      JSON.stringify([row.entry_key, row.item_key]),
      Number(row.settled_through),
    ]),
  )
  return (entryKey, itemKey, viewedAt) =>
    [itemKey, WHOLE_ENTRY].some(
      (key) =>
        viewedAt <=
        (through.get(JSON.stringify([entryKey, key])) ??
          -1),
    )
}

/** Settle one item's plays up to and including `throughSec`. It never moves backward. */
export function settleItem(
  setId: string,
  entryKey: string,
  itemKey: string,
  throughSec: number = Date.now() / 1000,
): void {
  prepareChecked(
    bookOfRecord(),
    `INSERT INTO queue_outside_play (set_id, entry_key, item_key, settled_through)
     VALUES (:set_id, :entry_key, :item_key, :settled_through)
     ON CONFLICT (set_id, entry_key, item_key) DO UPDATE SET
       settled_through = MAX(settled_through, excluded.settled_through)`,
  ).run({
    set_id: setId,
    entry_key: entryKey,
    item_key: itemKey,
    settled_through: Math.floor(throughSec),
  })
}

/** Settle every item under one entry up to now — what starting the entry over means. */
export function settleEntry(
  setId: string,
  entryKey: string,
): void {
  settleItem(setId, entryKey, WHOLE_ENTRY)
}

/** Forget everything this queue settled — for a reset, which starts a new period. */
export function clearSet(setId: string): void {
  prepareChecked(
    bookOfRecord(),
    "DELETE FROM queue_outside_play WHERE set_id = :set_id",
  ).run({ set_id: setId })
}

/** Forget what was settled before the current period. Those plays can never be read again. */
export function pruneBefore(
  setId: string,
  sinceSec: number,
): number {
  const result = prepareChecked(
    bookOfRecord(),
    "DELETE FROM queue_outside_play WHERE set_id = :set_id AND settled_through < :since",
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
