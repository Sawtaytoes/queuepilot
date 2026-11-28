/**
 * The native TV's lineup window, shared by the full queue and a session start, so the TV's Up
 * next shows what Continue plays — decision `2026-11-28-the-full-queue-marks-the-lineup-a-start-plays`.
 *
 * Two parts:
 * - `firstWindow()` is the cut a plain start makes to the engine's lineup: the first
 *   `SESSION_MAX_ITEMS`, then the queue's `max_items`.
 * - The SHOWN draw. A random-order queue (and a Rules queue) draws its lineup again at every
 *   `buckets()` call, so the full queue would show one draw and Continue would play another. The
 *   full queue keeps the draw it showed; the next plain start of that queue, within
 *   `SHOWN_LINEUP_MS`, plays it instead of drawing again. A draw is used once. A watched mark or a
 *   seasonal reset on the queue drops it, because either changes what the engine would draw.
 */

import type { BucketsResult } from "./types.js"

/** The most items a session's first window holds, before `max_items`. */
export const SESSION_MAX_ITEMS = 2000

/** How long a shown draw waits for its start. */
export const SHOWN_LINEUP_MS = 10 * 60 * 1000

/** The lineup cut to the queue's `max_items`, as every window a session hands the TV is. */
export function sessionWindow<T>(
  cfg: { max_items?: unknown },
  lineup: readonly T[],
): T[] {
  return typeof cfg.max_items === "number" &&
    cfg.max_items > 0
    ? lineup.slice(0, cfg.max_items)
    : [...lineup]
}

/** The first window a plain start plays: the session's own cap, then `max_items`. */
export function firstWindow<T>(
  cfg: { max_items?: unknown },
  lineup: readonly T[],
): T[] {
  return sessionWindow(
    cfg,
    lineup.slice(0, SESSION_MAX_ITEMS),
  )
}

const shown = new Map<
  string,
  { at: number; result: BucketsResult }
>()

/** Keep the draw the full queue showed for `setId`. */
export function rememberShownLineup(
  setId: string,
  result: BucketsResult,
  now: number = Date.now(),
): void {
  shown.set(setId, { at: now, result })
}

/** The shown draw for `setId`, once, while it is fresh and holds something to play. */
export function takeShownLineup(
  setId: string,
  now: number = Date.now(),
): BucketsResult | null {
  const kept = shown.get(setId)
  shown.delete(setId)
  if (!kept || now - kept.at >= SHOWN_LINEUP_MS) return null
  return kept.result.play.length ? kept.result : null
}

/** Drop the shown draw for `setId`, when something changed what the engine would draw. */
export function forgetShownLineup(setId: string): void {
  shown.delete(setId)
}

/** Tests only: start from no shown draws. */
export function clearShownLineups(): void {
  shown.clear()
}
