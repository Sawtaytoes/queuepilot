/**
 * The native TV's GUIDE row for one queue: the items a plain start plays first, and how that
 * sitting ends — decision `2026-12-08-the-tv-guide-reads-every-sitting-in-one-call`.
 *
 * The TV's Home draws one row per queue, and a row ends where the sitting ends. The full queue
 * (`nativeQueueDetail.ts`) already marks that lineup, but it lists every entry of the queue as
 * well, which took 1 to 20 seconds a queue on a household server. A row needs only the lineup,
 * so this reads only the engine's draw and one batched Plex metadata read for its items.
 *
 * It keeps the full queue's promise: the draw runs under a seed kept for that TV and queue
 * (`nativeLineup.ts`), so a plain start from the row plays what the row showed when nothing has
 * changed since.
 */

import { drawWithSeed } from "./drawRandom.js"
import {
  type PlaybackTarget,
  playbackLength,
} from "./engine/playbackLength.js"
import * as resolve from "./engine/resolve.js"
import * as select from "./engine/select.js"
import { isRandomOrder, wireKindForSet } from "./kind.js"
import type { QueueAccess } from "./nativeAccess.js"
import {
  firstWindow,
  nextShownOrder,
  rememberShownSeed,
} from "./nativeLineup.js"
import {
  artworkFor,
  expandEntry,
  type FullQueueItem,
  isExhaustedAfterStart,
  itemKey,
  namedEntryOf,
  playItemFields,
} from "./nativeQueueDetail.js"
import type { PlexPlayItem } from "./types.js"

/**
 * How a sitting ends after the items the row lists.
 * - `length`: its Playback Length is reached, so it stops ("Stops after this movie").
 * - `queue`: the queue has nothing more to play ("Queue ends after 3 episodes").
 * - `infinite`: the Playback Length is infinite, so QueuePilot keeps adding items until the
 *   viewer stops ("Keeps playing until you stop").
 * - `more`: the Playback Length is longer than what one draw gives, and the queue holds more, so
 *   QueuePilot adds items as the sitting plays, up to `playbackLength`. The row cannot list
 *   those items yet, because they depend on what is watched first.
 */
export type SittingEnd =
  | "length"
  | "queue"
  | "infinite"
  | "more"

export interface GuideSitting {
  /** How many a start plays, or null for infinite. See `unit`. */
  playbackLength: number | null
  /**
   * What `playbackLength` counts: whole ENTRIES on an ordered Picks queue (one entry can be a
   * run of episodes), and ITEMS on every other queue (`engine/playbackLength.ts`).
   */
  unit: "entries" | "items"
  /** How many items the row lists. */
  count: number
  end: SittingEnd
}

export interface GuideItem extends FullQueueItem {
  /** The entry the engine drew this item from; null on a Rules queue, which has no entries. */
  entryKey: string | null
}

export interface GuideRow {
  kind: "picks" | "rules"
  /** The random lane is reshuffled every sitting, so a later start can draw another lineup. */
  isLineupShuffled: boolean
  /** Nothing is lined up and the next start begins a new round (`restart_when_exhausted`). */
  isRestartPending: boolean
  sitting: GuideSitting
  /** What a plain start plays first, in play order. */
  items: GuideItem[]
}

/**
 * The unit a queue's Playback Length counts. Only an ordered Picks queue counts entries
 * (`defaultFor` and `nextQueue`'s cap in `engine/resolve.ts`).
 */
export function lengthUnit(cfg: {
  source?: unknown
  add_as?: unknown
  kind?: unknown
}): "entries" | "items" {
  return cfg.source === "queue" && !isRandomOrder(cfg)
    ? "entries"
    : "items"
}

/**
 * How the sitting ends. It uses the session's own rule (`planForQueue` in `nativeTv.ts`): a
 * start asks for more after its first window exactly when the Playback Length is infinite or
 * longer than the number of items it was handed.
 */
export function sittingEnd(
  target: PlaybackTarget,
  count: number,
  hasMore: boolean,
): SittingEnd {
  if (!count) return "queue"
  if (target == null) return "infinite"
  if (count >= target) return "length"
  return hasMore ? "more" : "queue"
}

/**
 * True when the queue holds something to play after `lineup`, which is shorter than the
 * Playback Length. Read only for that short lineup, so the cost stays off the common rows.
 *
 * - A Rules queue draws every item its rules allow up to the length, so a short draw is the
 *   whole pool.
 * - A Picks queue has more when an unfinished entry gave nothing to the lineup (an ordered
 *   queue past its first window), or when an entry in the lineup still holds an unwatched item
 *   the lineup does not list (an entry gives only its batch of episodes per draw).
 */
async function hasMoreAfter(
  access: QueueAccess,
  drawn: { remaining?: unknown; unresolved?: unknown },
  lineup: readonly PlexPlayItem[],
): Promise<boolean> {
  const { setId, cfg, binding } = access
  if (cfg.source !== "queue") return false
  const named = new Set(
    lineup
      .map(namedEntryOf)
      .filter((key): key is string => key != null),
  )
  const unresolved = Array.isArray(drawn.unresolved)
    ? drawn.unresolved.length
    : 0
  if (
    typeof drawn.remaining !== "number" ||
    drawn.remaining - unresolved > named.size
  )
    return true
  const shown = new Set(lineup.map(itemKey))
  const watched = await select.watchedForSet(
    access.client,
    cfg,
    binding,
  )
  for (const desc of resolve.loadEntries(setId)) {
    if (!desc.key || !named.has(desc.key)) continue
    const entry = await expandEntry(access, desc, watched)
    if (
      entry.items.some(
        (item) =>
          item.state !== "watched" &&
          !shown.has(itemKey(item)),
      )
    )
      return true
  }
  return false
}

/** The row's items: the lineup in play order, with the facts one metadata read gives. */
export function guideItems(
  homeServerId: string,
  lineup: readonly PlexPlayItem[],
  facts: {
    artwork: ReadonlyMap<string, FullQueueItem["artwork"]>
    durations: ReadonlyMap<string, number>
    years: ReadonlyMap<string, number>
  },
): GuideItem[] {
  return lineup.map((raw, index) => {
    const fields = playItemFields(raw)
    const key = itemKey(raw)
    return {
      ...fields,
      durationMs:
        fields.durationMs ??
        facts.durations.get(key) ??
        null,
      position: index,
      serverId: raw.plexServer || homeServerId,
      year: facts.years.get(key) ?? null,
      lineupIndex: index,
      isNext: index === 0,
      artwork: facts.artwork.get(key) ?? {
        thumb: null,
        parentThumb: null,
        grandparentThumb: null,
        art: null,
      },
      entryKey: namedEntryOf(raw),
    }
  })
}

/**
 * One queue's guide row, for a profile `authorizeQueue` already accepted. With `deviceId`, the
 * draw runs under a seed kept for that TV, so its next plain start draws the same lineup.
 */
export async function guideRowFor(
  access: QueueAccess,
  deviceId: string | null = null,
  order: number = nextShownOrder(),
): Promise<GuideRow> {
  const { setId, cfg, binding, token } = access
  const drawn = await drawWithSeed(
    deviceId
      ? rememberShownSeed(deviceId, setId, order)
      : null,
    () =>
      access.selector.buckets({
        setName: setId,
        cfg,
        binding,
        token,
        kind: wireKindForSet(cfg),
      }),
  )
  const lineup = firstWindow(
    cfg,
    drawn.play as PlexPlayItem[],
  )
  const target = playbackLength(cfg)
  const isShort =
    lineup.length > 0 &&
    target != null &&
    lineup.length < target
  const durations = new Map<string, number>(),
    years = new Map<string, number>()
  const [artwork, hasMore] = await Promise.all([
    artworkFor(access, lineup, durations, years),
    isShort
      ? hasMoreAfter(access, drawn, lineup)
      : Promise.resolve(false),
  ])
  const isPicks = cfg.source === "queue"
  return {
    kind: isPicks ? "picks" : "rules",
    isLineupShuffled: isPicks ? isRandomOrder(cfg) : true,
    isRestartPending:
      isPicks &&
      Boolean(cfg.restart_when_exhausted) &&
      !lineup.length &&
      (await isExhaustedAfterStart(setId, cfg, drawn)),
    sitting: {
      playbackLength: target,
      unit: lengthUnit(cfg),
      count: lineup.length,
      end: sittingEnd(target, lineup.length, hasMore),
    },
    items: guideItems(access.homeServerId, lineup, {
      artwork,
      durations,
      years,
    }),
  }
}
