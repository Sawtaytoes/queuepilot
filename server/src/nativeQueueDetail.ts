/**
 * The native TV's FULL QUEUE and its per-item actions — decision
 * `2026-10-22-the-native-full-queue-history-and-watched-api`.
 *
 * A session plays the engine's lineup WINDOW. This module answers the wider question the TV's
 * queue page asks: every item the queue still holds, in entry order, with what has been
 * watched, what is half-watched, what plays next, and where tonight's lineup ends.
 *
 * It reads; it never writes. The lineup it reports comes from the same `buckets()` call a
 * session makes, and every entry is expanded by the engine's own `resolveMember()` with the
 * batch cap and the shuffle taken off — so an item appears here exactly when the engine would
 * consider it, and nowhere does this file decide on its own what a queue contains.
 */

import { defined } from "./defined.js"
import { drawWithSeed } from "./drawRandom.js"
import { playableIdentity } from "./engine/playableIdentity.js"
import * as resolve from "./engine/resolve.js"
import * as select from "./engine/select.js"
import {
  isRandomOrder,
  normalizeAddAs,
  normalizePlacement,
  wireKindForSet,
} from "./kind.js"
import {
  NativeRequestError,
  type QueueAccess,
} from "./nativeAccess.js"
import { firstWindow, lineupSeed } from "./nativeLineup.js"
import * as queues from "./queues.js"
import * as queueHistory from "./store/db/queueEntryHistory.js"
import type { PlexClient, PlexPlayItem } from "./types.js"
import { normalizeWatchHistory } from "./watchHistory.js"

/** Where a TV session starts when the viewer picks an item rather than the queue. */
export interface NativeStart {
  entryKey: string
  ratingKey: string
  plexServer?: string | null
  /** `continue`: this item, then the rest of the queue. `only`: this item and nothing else. */
  mode: "continue" | "only"
}

export type NativeItemState =
  | "watched"
  | "in_progress"
  | "unwatched"

/** Raw Plex image paths, relative to `serverId`. Fetch them with that server's grant. */
export interface NativeArtwork {
  thumb: string | null
  parentThumb: string | null
  grandparentThumb: string | null
  art: string | null
}

export interface FullQueueItem {
  /** Index in the flattened response, entry by entry. */
  position: number
  ratingKey: string
  /** The machine identifier the item and its artwork live on. */
  serverId: string
  /** Set only for an item on a SHARED server; null for the home server. */
  plexServer: string | null
  title: string | null
  type: "movie" | "episode" | string
  show: string | null
  season: number | null
  episode: number | null
  /** A season-0 episode the queue plays inline (an OVA, a special). */
  isSpecial: boolean
  durationMs: number | null
  /**
   * The release year from the same Plex metadata read that gives the artwork: the film's year,
   * or the episode's (its air date's year when Plex has no year). Null when Plex has none.
   */
  year: number | null
  state: NativeItemState
  /** Resume point for `in_progress`; 0 otherwise. */
  offsetMs: number
  /** The authored window, on the entry's next unit only — the one the engine stamps. */
  section: {
    startMs: number | null
    endMs: number | null
  } | null
  /** Index in the current lineup, or null when this sitting's lineup does not include it. */
  lineupIndex: number | null
  /** The item a plain "play this queue" starts with. */
  isNext: boolean
  /** True when `POST …/watched` can change this item (queue-owned history only). */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  canMarkWatched: boolean
  artwork: NativeArtwork
}

export interface FullQueueEntry {
  /** The entry key a start or a watched mark names. Null for a Rules queue's lineup group. */
  entryKey: string | null
  title: string
  type: "movie" | "show" | "collection" | "lineup"
  lane: "priority" | "random" | null
  watchHistory: "provider" | "queue"
  /** The engine plays this entry's items in a random order; `items` are listed in Plex order. */
  isShuffled: boolean
  /** The entry could not be found in Plex this read. */
  isUnresolved: boolean
  items: FullQueueItem[]
}

export interface FullQueue {
  setId: string
  kind: "picks" | "rules"
  /** `grid` when more items are movies than episodes; otherwise `list` (a tie is `list`). */
  layout: "grid" | "list"
  /** False for a Rules queue: its eligible pool has no fixed order, so only the lineup shows. */
  isWholeQueue: boolean
  /** The random lane is reshuffled every sitting, so a later session can pick another lineup. */
  isLineupShuffled: boolean
  /**
   * Nothing is lined up and the queue restarts when it runs out (`restart_when_exhausted`), so
   * the next start begins a new round. A start does that write; this read only reports it.
   */
  isRestartPending: boolean
  lineup: { count: number; endPosition: number | null }
  isTruncated: boolean
  entries: FullQueueEntry[]
}

/** The cap on items a full-queue read returns, matching a session's own lineup cap. */
export const FULL_QUEUE_MAX_ITEMS = 2000

export const itemKey = (item: {
  plexServer?: string | null
  ratingKey: string | number
}): string => `${item.plexServer || ""}:${item.ratingKey}`

/** Count item types over the whole queue: more movies than episodes is a grid. */
export function layoutFor(
  items: readonly { type: string }[],
): "grid" | "list" {
  let movies = 0,
    episodes = 0
  for (const item of items) {
    if (item.type === "movie") movies++
    else if (item.type === "episode") episodes++
  }
  return movies > episodes ? "grid" : "list"
}

const emptyArtwork = (): NativeArtwork => ({
  thumb: null,
  parentThumb: null,
  grandparentThumb: null,
  art: null,
})

/** One entry expanded, before positions and lineup marks are assigned. */
export interface ExpandedEntry {
  desc: resolve.EntryDescriptor
  title: string
  type: "movie" | "show" | "collection"
  /** Null only for the group that lists lineup items no entry holds. */
  lane: "priority" | "random" | null
  watchHistory: "provider" | "queue"
  isUnresolved: boolean
  items: Omit<
    FullQueueItem,
    | "position"
    | "lineupIndex"
    | "isNext"
    | "serverId"
    | "artwork"
    | "year"
  >[]
}

/**
 * Every item one entry holds, watched ones included, with the state the engine would read.
 *
 * `resolveMember()` is called with an EMPTY watched set, no batch cap and no shuffle, which is
 * the engine's own way of listing an entry whole. The state is then read the way `nextQueue()`
 * reads it: the queue's private ledger for a `watch_history: queue` entry, otherwise the
 * profile's Plex history (home server) or the item's play count (shared server). A shuffled
 * entry keeps its watched episodes on a shared server too, because its shuffle draws from them.
 */
export async function expandEntry(
  access: Pick<
    QueueAccess,
    "setId" | "cfg" | "client" | "clientForServer" | "token"
  >,
  desc: resolve.EntryDescriptor,
  watched: ReadonlySet<string>,
): Promise<ExpandedEntry> {
  const { cfg } = access
  const addAs = normalizeAddAs(cfg.add_as, {
    kind: cfg.kind,
    source: cfg.source,
  })
  const lane =
    normalizePlacement(desc.placement, addAs) === "priority"
      ? "priority"
      : "random"
  const watchHistory =
    (desc.watchHistory ??
      normalizeWatchHistory(
        (cfg as { watch_history?: unknown }).watch_history,
      ) ??
      "provider") === "queue"
      ? "queue"
      : "provider"
  const base = {
    desc,
    lane,
    watchHistory,
    title: desc.title || desc.collection || desc.key || "",
  } as const
  // A queue-owned entry's ledger goes to the engine, as `nextQueue()` passes it. Without it a
  // shared-server listing drops an episode by its Plex play count that the queue has not
  // played, and that the lineup can pick.
  // A shuffled entry draws from its watched episodes too, so its listing keeps them. Without
  // that, a shared-server listing drops an episode by its Plex play count that the shuffle can
  // still pick, and the pick loses its entry key and its start actions. The engine is told to
  // keep them rather than handed an empty ledger, because an empty ledger also drops the
  // provider resume offset the engine adds to a film only when it has no ledger.
  const own =
    watchHistory === "queue" && desc.key
      ? queueHistory.progressFor(access.setId, desc.key)
      : null
  let client: PlexClient | null = access.client
  if (desc.plexServer)
    client = await access
      .clientForServer(desc.plexServer)
      .catch(() => null)
  const res = client
    ? await resolve.resolveMember(
        client,
        { ...desc, itemOrder: "in-order", episodes: null },
        cfg as resolve.ResolveCfg,
        new Set(),
        access.token,
        null,
        true,
        null,
        own,
        desc.itemOrder === "shuffle",
      )
    : null
  if (!res)
    return {
      ...base,
      type: "show",
      isUnresolved: true,
      items: [],
    }
  let raw: resolve.ResolvedItem[] = res.items
  // A shared-server film counts as watched off its own play count, so the empty watched set
  // above does not keep a WATCHED one. List it anyway; its state is read below.
  if (res.type === "movie" && !raw.length && res.ratingKey)
    raw = [
      {
        ratingKey: res.ratingKey,
        title: res.title,
        season: null,
        episode: null,
        viewCount: 1,
      },
    ]
  const section = resolve.sectionOf(desc)
  let isSectionPlaced = false
  const items = raw.map((item) => {
    const rk = String(item.ratingKey)
    const ledger = own?.get(rk)
    let state: NativeItemState = "unwatched"
    let offsetMs = 0
    if (own) {
      if (ledger?.isCompleted) state = "watched"
      else if (ledger && ledger.positionMs > 0) {
        state = "in_progress"
        offsetMs = ledger.positionMs
      }
    } else if (
      resolve.inProgress(item.viewOffset, item.viewCount)
    ) {
      state = "in_progress"
      offsetMs = Number(item.viewOffset) || 0
    } else if (
      desc.plexServer
        ? Number(item.viewCount) > 0
        : watched.has(rk)
    ) {
      state = "watched"
    }
    // The engine stamps the window on the first unit the entry CONTRIBUTES, which is its first
    // item that is not finished.
    const isSectionUnit =
      Boolean(section) &&
      !isSectionPlaced &&
      state !== "watched"
    if (isSectionUnit) isSectionPlaced = true
    const type =
      res.type === "movie"
        ? "movie"
        : item.type ||
          (item.season != null ? "episode" : "movie")
    return {
      ratingKey: rk,
      plexServer: desc.plexServer || null,
      title: item.title ?? null,
      type,
      show: item.show ?? null,
      season: item.season ?? null,
      episode: item.episode ?? null,
      isSpecial: type === "episode" && item.season === 0,
      durationMs: item.duration ?? null,
      state,
      offsetMs,
      section:
        isSectionUnit && section
          ? {
              startMs: section.sectionStartMs,
              endMs: section.sectionEndMs,
            }
          : null,
      canMarkWatched:
        watchHistory === "queue" && Boolean(desc.key),
    }
  })
  return {
    ...base,
    title: res.title || base.title,
    type: res.type,
    isUnresolved: false,
    items,
  }
}

/**
 * Turn expanded entries plus the current lineup into the response.
 *
 * Pure, so the ordering rules are tested without Plex: entries that the lineup draws from come
 * first, in lineup order; then the rest of the Priority lane, then the rest of the pool, each in
 * file order. A lineup item is matched to an entry holding that item that has not already
 * claimed it, which is what keeps one file listed twice (an entry `id`) apart. Lineup items
 * that name their entry (`queueEntryKey`) take that entry first, so an unnamed copy cannot take
 * a slot a later item names. An unnamed item then takes the first copy left that is not watched,
 * which is the one the engine can have chosen, else the first copy left.
 *
 * A lineup item that no listed copy holds is listed too, in one lineup group with no entry key,
 * so the TV's Up next is never short of what plays. An item named for an entry that does not
 * list it goes there too, never onto another entry's copy. A shuffled entry lists its watched episodes (`expandEntry`), so a shuffled
 * rewatch stays on its own entry.
 *
 * The item cap never drops a lineup item: the lineup is listed whole, and the other items fill
 * what is left of `FULL_QUEUE_MAX_ITEMS`, so the TV's Up next is whole when the list is cut.
 */
export function assembleFullQueue(
  setId: string,
  homeServerId: string,
  given: readonly ExpandedEntry[],
  lineup: readonly PlexPlayItem[],
  options: {
    isLineupShuffled: boolean
    isRestartPending?: boolean
  },
  artwork: ReadonlyMap<string, NativeArtwork> = new Map(),
): FullQueue {
  const expanded: ExpandedEntry[] = given.map((entry) => ({
    ...entry,
    items: [...entry.items],
  }))
  const claims = new Map<
    string,
    { entry: number; item: number }[]
  >()
  expanded.forEach((entry, index) => {
    entry.items.forEach((item, position) => {
      const key = itemKey(item)
      claims.set(key, [
        ...(claims.get(key) ?? []),
        { entry: index, item: position },
      ])
    })
  })
  const lineupOf = new Map<string, number>()
  const firstLineupOfEntry = new Map<number, number>()
  const placed = new Set<number>()
  const place = (
    entry: number,
    item: number,
    index: number,
  ): void => {
    lineupOf.set(`${entry}/${item}`, index)
    placed.add(index)
    const first = firstLineupOfEntry.get(entry)
    if (first == null || index < first)
      firstLineupOfEntry.set(entry, index)
  }
  const isWatchedSlot = (slot: {
    entry: number
    item: number
  }): boolean =>
    expanded[slot.entry]?.items[slot.item]?.state ===
    "watched"
  const assign = (
    slots: { entry: number; item: number }[],
    at: number,
    index: number,
  ): void => {
    const [slot] = slots.splice(Math.max(0, at), 1)
    if (slot) place(slot.entry, slot.item, index)
  }
  const unnamed: number[] = []
  lineup.forEach((raw, index) => {
    const slots = claims.get(itemKey(raw))
    if (!slots?.length) return
    const named = namedEntryOf(raw)
    const at =
      typeof named === "string"
        ? slots.findIndex(
            (slot) =>
              expanded[slot.entry]?.desc.key === named,
          )
        : -1
    if (at >= 0) assign(slots, at, index)
    // An item named for an entry that does not list it is not another entry's copy.
    else if (
      typeof named !== "string" ||
      !expanded.some((entry) => entry.desc.key === named)
    )
      unnamed.push(index)
  })
  for (const index of unnamed) {
    const slots = claims.get(
      itemKey(defined(lineup[index])),
    )
    if (slots?.length)
      assign(
        slots,
        slots.findIndex((slot) => !isWatchedSlot(slot)),
        index,
      )
  }
  // The rest go in one lineup group with no entry key. A start from a chosen item re-expands
  // the named entry and would not find them, and with no entry key the TV offers no start.
  let looseEntry = -1
  lineup.forEach((raw, index) => {
    if (placed.has(index)) return
    if (looseEntry < 0)
      looseEntry =
        expanded.push({
          desc: {
            key: null,
            itemOrder: "shuffle",
          } as resolve.EntryDescriptor,
          title: "Also in tonight's lineup",
          type: "show",
          lane: null,
          watchHistory: "provider",
          isUnresolved: false,
          items: [],
        }) - 1
    const entry = defined(expanded[looseEntry])
    entry.items.push(playItemFields(raw))
    place(looseEntry, entry.items.length - 1, index)
  })
  const order = expanded
    .map((_, index) => index)
    .sort((left, right) => {
      const la = firstLineupOfEntry.get(left),
        lb = firstLineupOfEntry.get(right)
      if (la != null || lb != null)
        return (
          (la ?? Infinity) - (lb ?? Infinity) ||
          left - right
        )
      const pa =
          defined(expanded[left]).lane === "priority"
            ? 0
            : 1,
        pb =
          defined(expanded[right]).lane === "priority"
            ? 0
            : 1
      return pa - pb || left - right
    })
  const nextKey = lineup[0] ? itemKey(lineup[0]) : null
  let position = 0,
    others = 0,
    endPosition: number | null = null,
    isTruncated = false,
    isNextPlaced = false
  const entries: FullQueueEntry[] = []
  for (const entryIndex of order) {
    const entry = defined(expanded[entryIndex])
    const items: FullQueueItem[] = []
    entry.items.forEach((item, index) => {
      const lineupIndex =
        lineupOf.get(`${entryIndex}/${index}`) ?? null
      if (lineupIndex == null) {
        if (
          others + lineupOf.size >=
          FULL_QUEUE_MAX_ITEMS
        ) {
          isTruncated = true
          return
        }
        others++
      }
      const isNext =
        !isNextPlaced &&
        lineupIndex === 0 &&
        itemKey(item) === nextKey
      if (isNext) isNextPlaced = true
      if (lineupIndex != null) endPosition = position
      items.push({
        ...item,
        // The engine stamps the window on the first unit an entry contributes; the listing can
        // only guess which one that is, so a lineup item takes the engine's own stamp.
        section:
          lineupIndex != null
            ? sectionOfPlay(defined(lineup[lineupIndex]))
            : firstLineupOfEntry.has(entryIndex)
              ? null
              : item.section,
        position,
        serverId: item.plexServer || homeServerId,
        year: null,
        lineupIndex,
        isNext,
        artwork:
          artwork.get(itemKey(item)) ?? emptyArtwork(),
      })
      position++
    })
    entries.push({
      entryKey: entry.desc.key,
      title: entry.title,
      type:
        entryIndex === looseEntry ? "lineup" : entry.type,
      lane: entry.lane,
      watchHistory: entry.watchHistory,
      isShuffled: entry.desc.itemOrder === "shuffle",
      isUnresolved: entry.isUnresolved,
      items,
    })
  }
  return {
    setId,
    kind: "picks",
    // The whole content picks the layout, not only what fits under the cap.
    layout: layoutFor(
      expanded.flatMap((entry) => entry.items),
    ),
    isWholeQueue: true,
    isLineupShuffled: options.isLineupShuffled,
    isRestartPending: options.isRestartPending ?? false,
    lineup: { count: lineup.length, endPosition },
    isTruncated,
    entries,
  }
}

/** The entry a lineup item came from: the engine's stamp, else its queue-history key. */
export function namedEntryOf(
  item: PlexPlayItem,
): string | null {
  const { lineupEntryKey, queueEntryKey } = item as {
    lineupEntryKey?: unknown
    queueEntryKey?: unknown
  }
  if (typeof lineupEntryKey === "string")
    return lineupEntryKey
  return typeof queueEntryKey === "string"
    ? queueEntryKey
    : null
}

/**
 * The window the full queue shows on `item` of `entry` for the lineup `shown`: the engine's
 * stamp on the item's own pick; none for the entry's other items when the lineup draws from the
 * entry; otherwise the listing's own (the entry's next unit).
 */
export function shownSection(
  entry: ExpandedEntry,
  item: ExpandedEntry["items"][number],
  shown: readonly PlexPlayItem[],
): FullQueueItem["section"] {
  const picks = shown.filter(
    (raw) =>
      entry.desc.key != null &&
      namedEntryOf(raw) === entry.desc.key,
  )
  if (!picks.length) return item.section
  const own = picks.find(
    (raw) => itemKey(raw) === itemKey(item),
  )
  return own ? sectionOfPlay(own) : null
}

/** The window the engine stamped on a lineup item, or null. */
export function sectionOfPlay(
  item: PlexPlayItem,
): FullQueueItem["section"] {
  const { sectionStartMs = null, sectionEndMs = null } =
    item as {
      sectionStartMs?: number | null
      sectionEndMs?: number | null
    }
  return sectionStartMs == null && sectionEndMs == null
    ? null
    : { startMs: sectionStartMs, endMs: sectionEndMs }
}

/** A lineup item's own fields: the engine's play item, as a listed item reads. */
export function playItemFields(
  item: PlexPlayItem,
): ExpandedEntry["items"][number] {
  const type =
    item.type || (item.season != null ? "episode" : "movie")
  return {
    ratingKey: String(item.ratingKey),
    plexServer: item.plexServer || null,
    title: item.title ?? null,
    type,
    show: item.show ?? null,
    season: item.season ?? null,
    episode: item.episode ?? null,
    isSpecial: type === "episode" && item.season === 0,
    durationMs: item.duration ?? null,
    state: resolve.inProgress(item.viewOffset, 0)
      ? "in_progress"
      : "unwatched",
    offsetMs: Number(item.viewOffset) || 0,
    section: sectionOfPlay(item),
    // A watched mark finds its item in the entry's listing, which does not hold this one.
    canMarkWatched: false,
  }
}

/** A Rules queue has no stored order to list: its whole answer is the lineup. */
export function assembleRulesLineup(
  setId: string,
  homeServerId: string,
  title: string,
  lineup: readonly PlexPlayItem[],
  artwork: ReadonlyMap<string, NativeArtwork> = new Map(),
): FullQueue {
  const items: FullQueueItem[] = lineup
    .slice(0, FULL_QUEUE_MAX_ITEMS)
    .map((item, index) => ({
      ...playItemFields(item),
      position: index,
      serverId: item.plexServer || homeServerId,
      year: null,
      lineupIndex: index,
      isNext: index === 0,
      artwork: artwork.get(itemKey(item)) ?? emptyArtwork(),
    }))
  return {
    setId,
    kind: "rules",
    layout: layoutFor(items),
    isWholeQueue: false,
    isLineupShuffled: true,
    isRestartPending: false,
    lineup: {
      count: items.length,
      endPosition: items.length ? items.length - 1 : null,
    },
    isTruncated: lineup.length > FULL_QUEUE_MAX_ITEMS,
    entries: [
      {
        entryKey: null,
        title,
        type: "lineup",
        lane: null,
        watchHistory: "provider",
        isShuffled: true,
        isUnresolved: false,
        items,
      },
    ],
  }
}

/** Plex image paths for many items at once, one batched metadata read per server. */
export async function artworkFor(
  access: Pick<
    QueueAccess,
    "client" | "clientForServer" | "token"
  >,
  items: readonly {
    ratingKey: string | number
    plexServer?: string | null
  }[],
  durations: Map<string, number> | null = null,
  years: Map<string, number> | null = null,
): Promise<Map<string, NativeArtwork>> {
  const out = new Map<string, NativeArtwork>()
  const byServer = new Map<string, string[]>()
  for (const item of items) {
    const server = item.plexServer || ""
    byServer.set(server, [
      ...(byServer.get(server) ?? []),
      String(item.ratingKey),
    ])
  }
  for (const [server, keys] of byServer) {
    const client = server
      ? await access
          .clientForServer(server)
          .catch(() => null)
      : access.client
    if (!client) continue
    const unique = [...new Set(keys)]
    for (let at = 0; at < unique.length; at += 100) {
      try {
        const mc = await client.container(
          `/library/metadata/${unique.slice(at, at + 100).join(",")}`,
          access.token,
        )
        for (const md of (mc.Metadata || []) as Record<
          string,
          unknown
        >[]) {
          const text = (field: string): string | null =>
            typeof md[field] === "string"
              ? (md[field] as string)
              : null
          // The same read carries each item's length, which a film's listing lacks.
          if (
            durations &&
            typeof md.duration === "number" &&
            md.duration > 0
          )
            durations.set(
              `${server}:${String(md.ratingKey)}`,
              md.duration,
            )
          const year = yearOf(md)
          if (years && year != null)
            years.set(
              `${server}:${String(md.ratingKey)}`,
              year,
            )
          out.set(`${server}:${String(md.ratingKey)}`, {
            thumb: text("thumb"),
            parentThumb: text("parentThumb"),
            grandparentThumb: text("grandparentThumb"),
            art: text("art") ?? text("grandparentArt"),
          })
        }
      } catch {
        // Artwork is decoration. A failed read leaves these items without pictures.
      }
    }
  }
  return out
}

/**
 * True when a start's write side would leave every stored entry done, which is when
 * `exhaustion.restartIfExhausted` starts a new round. It reads the same decisions the start
 * writes: the entries the draw revives, and the entries it finds newly done.
 */
export async function isExhaustedAfterStart(
  setId: string,
  cfg: { keep_completed?: unknown },
  drawn: { revived?: string[]; newlyDone?: string[] },
): Promise<boolean> {
  const entries = await queues.listSet(setId)
  const revived = new Set(drawn.revived ?? [])
  const newlyDone = new Set(
    cfg.keep_completed ? [] : (drawn.newlyDone ?? []),
  )
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        (entry.done && !revived.has(entry.key)) ||
        newlyDone.has(entry.key),
    )
  )
}

/**
 * The full queue for a profile that `authorizeQueue` already accepted. The lineup is drawn under
 * the queue's lineup seed, so it is the lineup the guide row showed and a start plays.
 */
export async function fullQueueFor(
  access: QueueAccess,
  title: string,
): Promise<FullQueue> {
  const { setId, cfg, binding, token } = access
  const drawn = await drawWithSeed(lineupSeed(setId), () =>
    access.selector.buckets({
      setName: setId,
      cfg,
      binding,
      token,
      kind: wireKindForSet(cfg),
    }),
  )
  // Tonight's lineup is what a start plays first.
  const lineup = firstWindow(
    cfg,
    drawn.play as PlexPlayItem[],
  )
  if (cfg.source !== "queue") {
    const durations = new Map<string, number>(),
      years = new Map<string, number>()
    const rules = assembleRulesLineup(
      setId,
      access.homeServerId,
      title,
      lineup,
      await artworkFor(access, lineup, durations, years),
    )
    fillDurations(rules, durations)
    fillYears(rules, years)
    return rules
  }
  const watched = await select.watchedForSet(
    access.client,
    cfg,
    binding,
  )
  const expanded: ExpandedEntry[] = []
  for (const desc of resolve.loadEntries(setId))
    expanded.push(await expandEntry(access, desc, watched))
  const shaped = assembleFullQueue(
    setId,
    access.homeServerId,
    expanded,
    lineup,
    {
      isLineupShuffled: isRandomOrder(cfg),
      isRestartPending:
        Boolean(cfg.restart_when_exhausted) &&
        !lineup.length &&
        (await isExhaustedAfterStart(setId, cfg, drawn)),
    },
  )
  const durations = new Map<string, number>(),
    years = new Map<string, number>()
  const art = await artworkFor(
    access,
    shaped.entries.flatMap((entry) => entry.items),
    durations,
    years,
  )
  for (const entry of shaped.entries)
    for (const item of entry.items)
      item.artwork = art.get(itemKey(item)) ?? item.artwork
  fillDurations(shaped, durations)
  fillYears(shaped, years)
  return shaped
}

/**
 * Give an item without a length the one Plex's metadata read returned. A film's listing has
 * none, and the TV's time estimates would count it as zero.
 */
export function fillDurations(
  full: FullQueue,
  durations: ReadonlyMap<string, number>,
): void {
  for (const entry of full.entries)
    for (const item of entry.items)
      if (item.durationMs == null)
        item.durationMs =
          durations.get(
            itemKey({
              ratingKey: item.ratingKey,
              plexServer: item.plexServer,
            }),
          ) ?? null
}

/** Give each item the release year Plex's metadata read returned. */
export function fillYears(
  full: FullQueue,
  years: ReadonlyMap<string, number>,
): void {
  for (const entry of full.entries)
    for (const item of entry.items)
      item.year =
        years.get(
          itemKey({
            ratingKey: item.ratingKey,
            plexServer: item.plexServer,
          }),
        ) ?? item.year
}

/**
 * The release year in one Plex metadata record: its `year`, else the year of its
 * `originallyAvailableAt` (an episode often has only its air date).
 */
export function yearOf(
  md: Record<string, unknown>,
): number | null {
  if (
    typeof md.year === "number" &&
    Number.isInteger(md.year) &&
    md.year > 0
  )
    return md.year
  const aired =
    typeof md.originallyAvailableAt === "string"
      ? /^(\d{4})-/.exec(md.originallyAvailableAt)
      : null
  return aired ? Number(aired[1]) : null
}

/**
 * The lineup a picked item starts: the item, then (for `continue`) the rest of ITS entry that is
 * not finished, then the engine's own lineup without anything already taken and without this
 * entry's items that come before the pick.
 *
 * Items before the picked one are NOT marked and NOT skipped. They keep their state and stay in
 * the queue, so the next sitting the engine builds offers them again (private decision
 * "Start here leaves earlier unwatched items unwatched").
 */
export function spliceStart(
  entry: ExpandedEntry,
  start: NativeStart,
  lineup: readonly PlexPlayItem[],
  shown: readonly PlexPlayItem[] = lineup,
): PlexPlayItem[] {
  const index = entry.items.findIndex(
    (item) =>
      item.ratingKey === String(start.ratingKey) &&
      (item.plexServer || null) ===
        (start.plexServer || null),
  )
  if (index < 0)
    throw new NativeRequestError(
      "That item is not in this queue entry",
      404,
    )
  const picked = [
    defined(entry.items[index]),
    ...(start.mode === "continue"
      ? entry.items
          .slice(index + 1)
          .filter((item) => item.state !== "watched")
      : []),
  ].map((item) => {
    const play: PlexPlayItem & Record<string, unknown> = {
      ratingKey: item.ratingKey,
      title: item.title ?? undefined,
      show: item.show ?? undefined,
      season: item.season,
      episode: item.episode,
      type: item.type,
      ...(item.durationMs != null
        ? { duration: item.durationMs }
        : {}),
      ...(item.plexServer
        ? { plexServer: item.plexServer }
        : {}),
    }
    // The window the full queue showed on this item, so the start plays what the row said.
    const section = shownSection(entry, item, shown)
    if (section) {
      play.sectionStartMs = section.startMs
      play.sectionEndMs = section.endMs
    }
    if (entry.watchHistory === "queue" && entry.desc.key) {
      play.queueEntryKey = entry.desc.key
      play.queueOwnHistory = true
    }
    return play
  })
  if (start.mode === "only") return picked
  // The engine's lineup may open with this entry's EARLIER items. They are left for a later
  // sitting rather than played straight after the pick, which would undo the choice.
  // Two tests, because the lineup names each item for ONE entry, and an overlapping entry (a show
  // and a Collection that holds it) can be the one named:
  //   * this entry's own copies go, whatever window the engine stamped on them;
  //   * another entry's copy goes when it is the same playable item. Its own window makes it a
  //     different item, and that one still plays.
  // An earlier item this entry has WATCHED is not waiting for anything, so another entry that
  // replays it (a shuffled one, or one with its own ledger) keeps its pick.
  const earlier = entry.items.slice(0, index)
  const taken = new Set(
    [...picked, ...earlier].map(itemKey),
  )
  const takenItems = new Set(
    [
      ...picked,
      ...earlier.filter((item) => item.state !== "watched"),
    ].map((item) => playableIdentity(item)),
  )
  return [
    ...picked,
    ...lineup.filter(
      (item) =>
        !takenItems.has(playableIdentity(item)) &&
        (!taken.has(itemKey(item)) ||
          (namedEntryOf(item) ?? entry.desc.key) !==
            entry.desc.key),
    ),
  ]
}
