/**
 * The native TV's lineup window, shared by the guide, the full queue, and a session start, so
 * what the TV shows is what Play starts — decisions
 * `2026-11-28-the-full-queue-marks-the-lineup-a-start-plays` and
 * `2026-12-21-a-queue-keeps-one-shuffled-lineup-until-something-plays`.
 *
 * Two parts:
 * - `firstWindow()` is the cut a plain start makes to the engine's lineup: the first
 *   `SESSION_MAX_ITEMS`, then the queue's `max_items`.
 * - The LINEUP SEED. The engine draws a random order (a random-order queue, a shuffled entry,
 *   the Random lane, a Rules queue) from `drawRandom()` (`drawRandom.ts`). Each queue keeps ONE
 *   seed, shared by every TV and every read: a guide row, the full queue, and a start all draw
 *   under it, so they draw the same order. The engine still reads the queue, its history, and
 *   Plex afresh each time, so an edit or a watched item changes the answer and nothing a read
 *   saw reaches the write side. The seed is retired when a sitting drawn under it starts playing
 *   (`retireLineupSeed`), and the next read draws a new one. It lives in memory: a restart
 *   draws a new order.
 */

/** The most items a session's first window holds, before `max_items`. */
export const SESSION_MAX_ITEMS = 2000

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

const seeds = new Map<string, number>()

const newSeed = () => Math.floor(Math.random() * 4294967296)

/** The seed every read of `setId`'s lineup draws under. The first read keeps a new one. */
export function lineupSeed(setId: string): number {
  const kept = seeds.get(setId)
  if (kept != null) return kept
  const seed = newSeed()
  seeds.set(setId, seed)
  return seed
}

/** The seed `setId`'s lineup was last shown under, or null when nothing has shown it. */
export function keptLineupSeed(
  setId: string,
): number | null {
  return seeds.get(setId) ?? null
}

/**
 * A sitting of `setId` that drew under `drawnSeed` started playing: the next read draws a new
 * order. Without this, a shuffled entry, which keeps its watched items, and a random pool would
 * lead with the same pick again.
 *
 * Only the seed that sitting drew under is retired. A refill (which draws without one), or a
 * start whose "playing" report arrives late, must not drop the newer lineup a TV now shows.
 */
export function retireLineupSeed(
  setId: string,
  drawnSeed: number | null | undefined,
): void {
  if (drawnSeed != null && seeds.get(setId) === drawnSeed)
    seeds.delete(setId)
}

/** Tests only: start from no kept seeds. */
export function clearLineupSeeds(): void {
  seeds.clear()
}
