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
  initialQueueSize,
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
  sectionOfPlay,
} from "./nativeQueueDetail.js"
import { isCountingProfile } from "./outsidePlays.js"
import type { PlexPlayItem } from "./types.js"
import { normalizeWatchHistory } from "./watchHistory.js"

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
 *
 * `isShortOfLength` is true when the draw holds fewer than the Playback Length in its own unit.
 * An ordered queue counts entries, so its draw can hand over enough items to stop while holding
 * fewer entries than its length: the sitting stops either way, and `hasMore` says whether that
 * is the length or the end of the queue.
 */
export function sittingEnd(
  target: PlaybackTarget,
  count: number,
  hasMore: boolean,
  isShortOfLength: boolean = target != null &&
    count < target,
): SittingEnd {
  if (!count) return "queue"
  if (target == null) return "infinite"
  if (count >= target)
    return isShortOfLength && !hasMore ? "queue" : "length"
  return hasMore ? "more" : "queue"
}

/** The entries a draw's items came from. */
const entriesOf = (
  lineup: readonly PlexPlayItem[],
): Set<string> =>
  new Set(
    lineup
      .map(namedEntryOf)
      .filter((key): key is string => key != null),
  )

/**
 * True when the queue holds something to play after `lineup`, which is shorter than the
 * Playback Length. Read only for that short lineup, so the cost stays off the common rows.
 *
 * - Any queue has more when `max_items` cut items off the draw.
 * - A Rules queue draws at most one window (`initialQueueSize`). A draw that filled it may
 *   leave more in the pool; a draw short of it is the whole pool.
 * - A Picks queue has more when an unfinished entry gave nothing to the lineup (an ordered
 *   queue past its first window), or when an entry in the lineup still holds an unwatched item
 *   the lineup does not list (an entry gives only its batch of episodes per draw). An entry
 *   whose items the lineup already took from another entry (`shadowed`) is read the second way.
 * - A Picks queue with `restart_when_exhausted` that has nothing left starts a new round inside
 *   the sitting: the restart clears the done flags and the queue's own ledger
 *   (`exhaustion.ts`), so a queue-owned item this sitting does not play comes back. A Plex
 *   history entry stays watched in Plex, so it does not. An entry that did not resolve is not
 *   done, so it holds the restart back. So does a queue-owned entry when its item plays from
 *   another entry, because its own ledger still owes it — unless the queue counts the plays of
 *   the profile it plays as (`watch_history_profiles`), which completes the item for both.
 */
async function hasMoreAfter(
  access: QueueAccess,
  drawn: {
    play: readonly unknown[]
    remaining?: unknown
    unresolved?: unknown
    shadowed?: readonly string[]
  },
  lineup: readonly PlexPlayItem[],
  target: number,
): Promise<boolean> {
  const { setId, cfg, binding } = access
  if (drawn.play.length > lineup.length) return true
  if (cfg.source !== "queue")
    return drawn.play.length >= initialQueueSize(target)
  const shadowed = new Set(drawn.shadowed ?? [])
  const listed = new Set([
    ...entriesOf(lineup),
    ...shadowed,
  ])
  const unresolved = Array.isArray(drawn.unresolved)
    ? drawn.unresolved.length
    : 0
  if (
    typeof drawn.remaining !== "number" ||
    drawn.remaining - unresolved > listed.size
  )
    return true
  const shown = new Set(lineup.map(itemKey))
  const watched = await select.watchedForSet(
    access.client,
    cfg,
    binding,
  )
  // `nextQueue`'s own rule for a queue-owned entry.
  const isQueueOwned = (desc: resolve.EntryDescriptor) =>
    (desc.watchHistory ??
      normalizeWatchHistory(cfg.watch_history) ??
      "provider") === "queue"
  const entries = resolve.loadEntries(setId)
  // An entry that did not resolve is not done, and it holds the restart back (`isExhausted`).
  const isRestarting =
    Boolean(cfg.restart_when_exhausted) && unresolved === 0
  let isReplayedAfterRestart = false
  // A queue-owned entry whose unwatched item plays from ANOTHER entry: its ledger still owes the
  // item after this sitting, so it is not done and no round starts.
  let isRestartHeld = false
  // What this sitting completes for EVERY entry that owns it. Not an item that stops at a
  // section end: Plex records no finished play for one.
  const countedForAll = new Set(
    isCountingProfile(cfg, access.profile)
      ? lineup
          .filter(
            (item) => sectionOfPlay(item)?.endMs == null,
          )
          .map(itemKey)
      : [],
  )
  const playsFrom = new Set(
    lineup.map(
      (item) => `${namedEntryOf(item)}\n${itemKey(item)}`,
    ),
  )
  for (const desc of entries) {
    if (!desc.key) continue
    if (!listed.has(desc.key)) {
      isReplayedAfterRestart ||=
        isRestarting && isQueueOwned(desc)
      continue
    }
    const entry = await expandEntry(access, desc, watched)
    if (
      entry.items.some(
        (item) =>
          item.state !== "watched" &&
          !shown.has(itemKey(item)),
      )
    )
      return true
    isReplayedAfterRestart ||=
      isRestarting &&
      entry.watchHistory === "queue" &&
      entry.items.some((item) => !shown.has(itemKey(item)))
    // The entries `outsidePlays.ts` can count toward.
    const isCountable =
      !desc.plexServer &&
      Boolean(desc.ratingKey || desc.collection)
    isRestartHeld ||=
      entry.watchHistory === "queue" &&
      entry.items.some(
        (item) =>
          item.state !== "watched" &&
          !playsFrom.has(`${desc.key}\n${itemKey(item)}`) &&
          !(
            isCountable && countedForAll.has(itemKey(item))
          ),
      )
  }
  return isReplayedAfterRestart && !isRestartHeld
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
    // A queue-owned entry resumes from the queue's own ledger, as a start does, not from Plex.
    const own = raw as {
      queueOwnHistory?: unknown
      queueEntryKey?: unknown
      queueResumeOffset?: unknown
    }
    const isOwn =
      own.queueOwnHistory === true &&
      typeof own.queueEntryKey === "string"
    const ownOffset = Number(own.queueResumeOffset) || 0
    return {
      ...fields,
      ...(isOwn
        ? {
            state:
              ownOffset > 0
                ? ("in_progress" as const)
                : ("unwatched" as const),
            offsetMs: ownOffset,
            canMarkWatched: true,
          }
        : {}),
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
  const unit = lengthUnit(cfg)
  const isShortOfLength =
    lineup.length > 0 &&
    target != null &&
    (unit === "entries"
      ? entriesOf(lineup).size < target
      : lineup.length < target)
  const durations = new Map<string, number>(),
    years = new Map<string, number>()
  const [artwork, hasMore] = await Promise.all([
    artworkFor(access, lineup, durations, years),
    isShortOfLength && target != null
      ? hasMoreAfter(access, drawn, lineup, target)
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
      unit,
      count: lineup.length,
      end: sittingEnd(
        target,
        lineup.length,
        hasMore,
        isShortOfLength,
      ),
    },
    items: guideItems(access.homeServerId, lineup, {
      artwork,
      durations,
      years,
    }),
  }
}
