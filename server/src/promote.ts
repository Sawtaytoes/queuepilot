// Durable lead-cooldown store for Priority-queue entries
// (decision 2026-08-23-kind-is-picks-or-rules §3–4).
//
// WHY NOT cache.sqlite: that file is a derived Plex cache — wiped on schema bump and
// safe to `rm`. A lead timestamp is a USER decision about "this title already led in
// this window"; losing it on a cache clear would let a promote fire twice in one
// sitting.
//
// ── It used to be its own file, and is not any more (WP-2) ───────────────────────────────
//
// `lead_cooldown` lives in `/config/queuepilot.sqlite` — the book of record — as of
// decision 2026-08-23-promote-sqlite-folds-into-the-book-of-record. It was a third durable
// SQLite file (`/config/promote.sqlite`) whose rows are keyed by `(set id, entry key)`: the
// primary keys of the two tables it now sits beside. Three reasons it folded rather than
// stayed:
//
//   * IT HAD NEVER BEEN CREATED ON DISK. The code shipped the same day WP-2 started, so the
//     migration was zero rows. It would never have been that cheap again.
//   * A SCHEMA BUMP HERE USED TO WIPE. `openDb()` DROPped both tables on a version mismatch
//     and logged loudly about it — which is the cache's contract, on data the module's own
//     header says the app is not allowed to lose. The book of record MIGRATES instead.
//   * "TWO FILES, NEVER ONE" IS ABOUT THE CACHE. The rule the storage decision defends is that
//     the deletable file stays deletable. Three durable files is not that rule; it is one more
//     thing to remember to back up.
//
// `PROMOTE_PATH` is gone with it. The schema is `store/schema.sql`'s now, and this module
// owns the queries and nothing else.
import { errMessage } from "./errors.js"
import { DEFAULT_PROMOTE_WINDOW_MS } from "./leadWindow.js"
import {
  bookOfRecord,
  closeBookOfRecord,
  prepareChecked,
} from "./store/db/open.js"
import type { PreparedStatement } from "./store/sqlite.js"

// Prepared per call rather than cached at module level: `_closeForTests()` swaps the whole
// handle out, and a cached statement over a closed database is a crash rather than a miss.
// These run a handful of times per scan, not per row.
const stmt = (sql: string): PreparedStatement =>
  prepareChecked(bookOfRecord(), sql)

/** Record that this entry successfully led (consumes a lead:once window). */
export async function recordLead(
  setId: string,
  entryKey: string,
  at: Date = new Date(),
): Promise<void> {
  try {
    stmt(`
      INSERT INTO lead_cooldown (set_id, entry_key, led_at) VALUES (?, ?, ?)
      ON CONFLICT (set_id, entry_key) DO UPDATE SET led_at = excluded.led_at
    `).run(setId, entryKey, Math.floor(at.getTime() / 1000))
  } catch (error) {
    console.log(
      `[promote] recordLead failed: ${errMessage(error)}`,
    )
  }
}

/**
 * Record that this entry was HANDED OFF at the head of a sitting, without spending its window.
 *
 * A playQueue Plex accepted is not evidence that anybody watched a frame (2026-09-23: the
 * client died after the handoff, and the stamp took a Rank 1 entry's rank away). So the
 * handoff writes a pending row, and `settlePendingLead` turns it into a `lead_cooldown`
 * stamp AS OF `at` once a later scan sees what was handed off watched
 * (decision 2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched).
 * A second dispatch of the same entry replaces the first.
 */
export async function recordPendingLead(
  setId: string,
  entryKey: string,
  itemKeys: readonly string[],
  at: Date = new Date(),
): Promise<void> {
  try {
    stmt(`
      INSERT INTO pending_lead (set_id, entry_key, dispatched_at, item_keys)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (set_id, entry_key) DO UPDATE SET
        dispatched_at = excluded.dispatched_at,
        item_keys = excluded.item_keys
    `).run(
      setId,
      entryKey,
      Math.floor(at.getTime() / 1000),
      JSON.stringify(itemKeys.map(String)),
    )
  } catch (error) {
    console.log(
      `[promote] recordPendingLead failed: ${errMessage(error)}`,
    )
  }
}

/**
 * Settle this entry's pending lead against the items it resolves to NOW.
 *
 * DELIVERED when any item the handoff carried is no longer among `currentItemKeys` — it was
 * watched, or skipped, which counts as dealt with everywhere else in the engine. The window
 * is then stamped as of the dispatch (never moved earlier than a stamp already there) and
 * the pending row goes. While every handed-off item is still owed, nothing changes: the row
 * stays, because a scan seconds after the handoff cannot tell a dead client from a live one
 * whose progress Plex has not written yet. Returns whether it stamped.
 */
export async function settlePendingLead(
  setId: string,
  entryKey: string,
  currentItemKeys: readonly string[],
): Promise<boolean> {
  try {
    const row = stmt(
      "SELECT dispatched_at, item_keys FROM pending_lead WHERE set_id = ? AND entry_key = ?",
    ).get(setId, entryKey) as
      | { dispatched_at?: unknown; item_keys?: unknown }
      | undefined
    if (!row) return false
    const handedOff = JSON.parse(
      String(row.item_keys ?? "[]"),
    ) as unknown[]
    const current = new Set(currentItemKeys.map(String))
    const isDelivered = handedOff.some(
      (key) => !current.has(String(key)),
    )
    if (!isDelivered) return false
    stmt(`
      INSERT INTO lead_cooldown (set_id, entry_key, led_at) VALUES (?, ?, ?)
      ON CONFLICT (set_id, entry_key) DO UPDATE SET
        led_at = MAX(lead_cooldown.led_at, excluded.led_at)
    `).run(setId, entryKey, Number(row.dispatched_at))
    stmt(
      "DELETE FROM pending_lead WHERE set_id = ? AND entry_key = ?",
    ).run(setId, entryKey)
    return true
  } catch (error) {
    console.log(
      `[promote] settlePendingLead failed: ${errMessage(error)}`,
    )
    return false
  }
}

/** When did this entry last lead? `null` if never (or store unavailable). */
export async function lastLedAt(
  setId: string,
  entryKey: string,
): Promise<Date | null> {
  try {
    const row = stmt(
      "SELECT led_at FROM lead_cooldown WHERE set_id = ? AND entry_key = ?",
    ).get(setId, entryKey) as
      | { led_at?: unknown }
      | undefined
    if (!row || row.led_at == null) return null
    return new Date(Number(row.led_at) * 1000)
  } catch (error) {
    console.log(
      `[promote] lastLedAt failed: ${errMessage(error)}`,
    )
    return null
  }
}

// The duration parser and the product default now live in `leadWindow.ts`, and are
// re-exported here so `promote.parsePromoteWindow(...)` keeps meaning what it did. The move is
// a LAYERING one: `engine/resolve.ts` needs the window and must not import a module that
// touches the book of record.
export {
  DEFAULT_PROMOTE_WINDOW_MS,
  parsePromoteWindow,
} from "./leadWindow.js"

/**
 * May this lead:once entry lead again?
 *
 * `true` when it has never led, or when `now - lastLed >= windowMs`.
 * Sticky (`lead: always`) callers should not ask.
 */
export async function canLeadOnce(
  setId: string,
  entryKey: string,
  windowMs: number = DEFAULT_PROMOTE_WINDOW_MS,
  now: Date = new Date(),
): Promise<boolean> {
  if (windowMs <= 0) return true
  const last = await lastLedAt(setId, entryKey)
  if (!last) return true
  return now.getTime() - last.getTime() >= windowMs
}

/**
 * The lead gate `providers/plex.ts` binds: settle the pending lead against this scan's
 * resolve FIRST, so a handoff whose items are now watched spends its window before the gate
 * reads it.
 */
export async function canLeadAfterSettling(
  setId: string,
  entryKey: string,
  windowMs: number,
  itemKeys: readonly string[],
): Promise<boolean> {
  await settlePendingLead(setId, entryKey, itemKeys)
  return canLeadOnce(setId, entryKey, windowMs)
}

/**
 * What a successful handoff records for the entries that led it (`QueueResult.led`).
 *
 * An entry the engine named handed-off items for gets a PENDING lead, which a later scan
 * stamps as of `at` once it sees one of them watched. An entry with none (a section entry,
 * which replays the same item every sitting and so can never be seen as watched) is stamped
 * at `at`, as every entry was before
 * (decision 2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched).
 */
export async function recordHandoffLeads(
  setId: string,
  led: readonly string[],
  ledItems: Readonly<Record<string, readonly string[]>>,
  at: Date = new Date(),
): Promise<void> {
  for (const key of led) {
    const items = ledItems[key]
    if (items?.length) {
      await recordPendingLead(setId, key, items, at)
      console.log(
        `[promote] ${setId}: '${key}' led — its window is spent once a handed-off item shows as watched`,
      )
    } else {
      await recordLead(setId, key, at)
      console.log(
        `[promote] ${setId}: '${key}' led — its window restarts now`,
      )
    }
  }
}

/** Drop one entry's cooldown and pending lead (demote / remove / tests). */
export async function clearLead(
  setId: string,
  entryKey: string,
): Promise<void> {
  try {
    stmt(
      "DELETE FROM lead_cooldown WHERE set_id = ? AND entry_key = ?",
    ).run(setId, entryKey)
    stmt(
      "DELETE FROM pending_lead WHERE set_id = ? AND entry_key = ?",
    ).run(setId, entryKey)
  } catch (error) {
    console.log(
      `[promote] clearLead failed: ${errMessage(error)}`,
    )
  }
}

/**
 * Drop EVERY cooldown and pending lead this set holds, and say how many cooldowns went.
 *
 * The third of the three things a seasonal reset clears
 * (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year). Without
 * it an entry that led the queue in October is still inside its window in November and cannot
 * lead the new season — which reads on screen as the promote simply not working.
 *
 * Unlike `clearLead` this RETURNS a count and does not swallow the error into a log line: it
 * is one third of a number the confirm dialog shows a person, so a failure has to reach the
 * caller rather than under-report.
 */
export async function clearSetLeads(
  setId: string,
): Promise<number> {
  const result = stmt(
    "DELETE FROM lead_cooldown WHERE set_id = ?",
  ).run(setId)
  // A pending lead is a window that has not been spent yet, so it is not counted — but it goes
  // too, or a dispatch from last season would stamp a window in the new one.
  stmt("DELETE FROM pending_lead WHERE set_id = ?").run(
    setId,
  )
  return Number(result.changes)
}

/** Test helper: close the book of record so a later open picks up a fresh path. */
export function _closeForTests(): void {
  closeBookOfRecord()
}
