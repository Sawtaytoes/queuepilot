/**
 * The native TV's lineup window, shared by the full queue and a session start, so the TV's Up
 * next shows what Continue plays — decision `2026-11-28-the-full-queue-marks-the-lineup-a-start-plays`.
 *
 * Two parts:
 * - `firstWindow()` is the cut a plain start makes to the engine's lineup: the first
 *   `SESSION_MAX_ITEMS`, then the queue's `max_items`.
 * - The SHOWN SEED. The engine draws a random order (a random-order queue, a shuffled entry,
 *   the Random lane, a Rules queue) from `drawRandom()` (`drawRandom.ts`), so the full queue would show one draw
 *   and Continue would play another. The full queue draws under a seed it keeps for that TV
 *   and queue; that TV's next plain start, within `SHOWN_LINEUP_MS`, draws again under the same
 *   seed. The engine reads the queue, its history, and Plex again, so the start plays the same
 *   draw when nothing changed, and the current answer when something did (an edit, a watched
 *   mark, a play elsewhere). Nothing the full queue read is reused, so no stale decision can
 *   reach the write side.
 */

/** The most items a session's first window holds, before `max_items`. */
export const SESSION_MAX_ITEMS = 2000

/** How long a shown seed waits for its start. */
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
  { at: number; order: number; seed: number }
>()

let lastOrder = 0

/**
 * The order of a full-queue request, taken when it arrives. A slower, older request that the TV
 * already left must not replace the seed of the page the TV shows.
 */
export function nextShownOrder(): number {
  lastOrder += 1
  return lastOrder
}

const shownKey = (deviceId: string, setId: string) =>
  `${deviceId}\n${setId}`

/**
 * A new seed for the full queue `deviceId` is shown for `setId`. It is kept for that TV's next
 * start unless a newer request (a higher `order`) already kept one.
 */
export function rememberShownSeed(
  deviceId: string,
  setId: string,
  order: number = nextShownOrder(),
  now: number = Date.now(),
): number {
  for (const [key, kept] of shown)
    if (now - kept.at >= SHOWN_LINEUP_MS) shown.delete(key)
  const seed = Math.floor(Math.random() * 4294967296)
  const key = shownKey(deviceId, setId)
  const kept = shown.get(key)
  if (!kept || kept.order < order)
    shown.set(key, { at: now, order, seed })
  return seed
}

/** The seed `deviceId` was last shown `setId`'s full queue under, while it is fresh. */
export function shownSeed(
  deviceId: string | null | undefined,
  setId: string,
  now: number = Date.now(),
): number | null {
  if (!deviceId) return null
  const kept = shown.get(shownKey(deviceId, setId))
  return kept && now - kept.at < SHOWN_LINEUP_MS
    ? kept.seed
    : null
}

/** Tests only: start from no shown seeds. */
export function clearShownSeeds(): void {
  shown.clear()
}
