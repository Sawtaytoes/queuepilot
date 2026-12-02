/**
 * The random source the Plex provider draws a lineup from. It is `Math.random()`, except
 * inside `drawWithSeed()`, where it reads a seeded generator scoped to that one call (an
 * `AsyncLocalStorage`, so a concurrent request never reads another's seed). The engine draws
 * in a fixed order, so the same seed over the same queue state draws the same lineup. The
 * native TV uses it to start the draw its full queue showed (`nativeLineup.ts`).
 */

import { AsyncLocalStorage } from "node:async_hooks"

const drawSource = new AsyncLocalStorage<() => number>()

/** `Math.random()`, unless the caller is drawing under a seed (`drawWithSeed`). */
export function drawRandom(): number {
  const source = drawSource.getStore()
  return source ? source() : Math.random()
}

/** A small seeded generator (mulberry32). Only the order of the lineup depends on it. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^=
      mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/** Run `draw` with `drawRandom()` reading `seed`; a null seed leaves it on `Math.random()`. */
export function drawWithSeed<T>(
  seed: number | null,
  draw: () => Promise<T>,
): Promise<T> {
  return seed == null
    ? draw()
    : drawSource.run(seeded(seed), draw)
}
