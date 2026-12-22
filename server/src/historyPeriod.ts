// When the current history period of a queue began — as a PURE VALUE.
//
// decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.
//
// A queue that keeps its own watch history (`watch_history: queue`) clears that history at
// three kinds of moment, and the period it is now in began at the LATEST of them:
//
//  1. the most recent occurrence of `reset_watched_on` — the yearly clear;
//  2. the most recent occurrence of `season_start` — the day the queue came back into season.
//     A season boundary clears nothing on its own, but a play made while the queue was out of
//     season belongs to no season of it: a holiday film watched in July is not this
//     holiday's watching;
//  3. the queue's last clear that actually threw progress away — the Actions menu's manual
//     reset, or a `restart_when_exhausted` round. A seasonal reset's own stamp is NOT used:
//     it records when the first read after the date ran, which can be weeks after the date,
//     and the date itself (1) is when the period began. The period begins the second AFTER
//     the clear: a play stamped in the clear's own second is the one that ended the round.
//
// An adoption stamp (`reason: 'adopted'`) is not a clear and is never a boundary.
//
// Nothing here reads a clock, opens a database or calls a provider, for `seasonalReset.ts`'s
// reason: a caller that only needs the answer must not import the book of record.
import { seasonWindowOf } from "./season.js"
import {
  mostRecentOccurrence,
  parseResetDate,
} from "./seasonalReset.js"

/** What `historyPeriodStart` needs. Every field is what the caller already holds. */
export interface HistoryPeriodQuery {
  /** The set's `reset_watched_on`, raw. Absent or unreadable = no yearly reset. */
  resetWatchedOn: unknown
  /** The set's season window, raw. Both ends or neither, as `season.ts` reads it. */
  seasonStart: unknown
  seasonEnd: unknown
  /** The queue's `queue_watched_reset` row, or null. */
  lastClear: {
    settledAt: number
    reason: string | null
  } | null
  now: Date
}

/** The `MM-DD` a seasonal reset records as its reason. */
const SEASONAL_REASON = /^\d{2}-\d{2}$/

/**
 * The moment the queue's current history period began, or null when the queue has none of the
 * three boundaries — a queue with no season, no reset date, and no clear yet.
 */
export function historyPeriodStart(
  query: HistoryPeriodQuery,
): Date | null {
  const starts: Date[] = []
  const resetDate = parseResetDate(query.resetWatchedOn)
  if (resetDate)
    starts.push(mostRecentOccurrence(resetDate, query.now))
  const window = seasonWindowOf({
    season_end:
      query.seasonEnd == null
        ? null
        : String(query.seasonEnd),
    season_start:
      query.seasonStart == null
        ? null
        : String(query.seasonStart),
  })
  if (window)
    starts.push(
      mostRecentOccurrence(window.start, query.now),
    )
  const clear = query.lastClear
  if (
    clear &&
    clear.reason !== "adopted" &&
    !SEASONAL_REASON.test(String(clear.reason ?? "")) &&
    Number.isFinite(clear.settledAt)
  )
    starts.push(new Date((clear.settledAt + 1) * 1000))
  if (!starts.length) return null
  return new Date(
    Math.max(...starts.map((start) => start.getTime())),
  )
}
