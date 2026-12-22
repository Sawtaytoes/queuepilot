// Counting plays made OUTSIDE QueuePilot toward a queue's own watch history.
//
// decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.
//
// A queue on `watch_history: queue` keeps its own ledger so last season's Plex plays do not
// mark it watched (decision 2026-08-30-provider-watch-history-is-the-default-and-entries-can-
// opt-out). The cost of that was a gap: a title watched in Plex directly during the season
// never reached the ledger, and the queue kept offering it. `watch_history_profiles` closes
// it — an inclusive list of Plex Home profiles whose plays count — and this file is the one
// place that does the counting.
//
// ── WHAT COUNTS ─────────────────────────────────────────────────────────────────────────
//
// A play by one of the NAMED profiles, made on or after the start of the queue's current
// history period (`historyPeriod.ts`), of an item that belongs to an entry whose effective
// history is the queue's own. A provider history row is the provider's verdict that the item
// was watched, so nothing here re-judges completion. A profile that is not named — and every
// account outside the Plex Home — is never read at all.
//
// ── IT WRITES ONLY THE QUEUE'S OWN LEDGER ───────────────────────────────────────────────
//
// `queueEntryHistory.markCompleted`, the same call a QueuePilot play makes when Plex reports
// it complete. Nothing here writes to a provider. The `done` flags follow from the ordinary
// write side (`finished.applyQueueWriteSide`), which every caller runs after this, so there is
// no second path that marks an entry finished.
//
// ── IT IS EVALUATED ON A READ ───────────────────────────────────────────────────────────
//
// No timer, the way the seasonal reset has none: it runs where that reset runs — before a
// lineup is drawn — and where the write side reconciles. A counted play is settled for the entry
// it completed, and so is every play up to the moment somebody marks an item unwatched
// (`queue_outside_play`), so "unwatched" sticks until somebody watches the item again.
import * as cache from "./cache.js"
import { describe } from "./engine/resolve.js"
import { errMessage } from "./errors.js"
import { historyPeriodStart } from "./historyPeriod.js"
import {
  type BlockSourceCfg,
  providerIdForSet,
} from "./providers/blocks.js"
import { providerFor } from "./providers/index.js"
import * as queues from "./queues.js"
import { isResetDue } from "./seasonalReset.js"
import * as queueEntryHistory from "./store/db/queueEntryHistory.js"
import * as queueOutsidePlay from "./store/db/queueOutsidePlay.js"
import * as queueWatchedReset from "./store/db/queueWatchedReset.js"
import type {
  OutsidePlaysResult,
  Provider,
  ProviderPlay,
  QueueEntry,
} from "./types.js"
import {
  effectiveWatchHistory,
  normalizeWatchHistoryProfiles,
} from "./watchHistory.js"

/** The ENGINE cfg fields this reads. Not a registry row: that spells its libraries `sections`,
 * and a collection is looked up in the libraries the engine resolves from. */
export interface OutsidePlaysCfg {
  queue_sections?: readonly number[] | null
  queue_section?: number | undefined
  episodic_sections?: readonly number[] | null
  item_sections?: readonly number[] | null
  source?: unknown
  watch_history?: unknown
  watch_history_profiles?: unknown
  reset_watched_on?: unknown
  season_start?: unknown
  season_end?: unknown
}

/**
 * True when this queue counts the plays of `profile`, matched as `plex.profileUser` matches a
 * stored name. Asked about the profile the queue PLAYS AS, it says that an item played to its
 * end is completed for every home-server entry that owns it, not only for the one it played
 * from: the play's own history row is counted like any other.
 */
export function isCountingProfile(
  cfg: { watch_history_profiles?: unknown },
  profile: { name: string; username?: string | null },
): boolean {
  return normalizeWatchHistoryProfiles(
    cfg.watch_history_profiles,
  ).some(
    (name) =>
      name === profile.name || name === profile.username,
  )
}

export interface OutsidePlaysOutcome {
  /** Ledger completions written by this read. */
  counted: number
  /** Why nothing was read, when nothing was. */
  skipped?:
    | "off"
    | "not-a-queue"
    | "reset-due"
    | "reset-during-read"
    | "no-entries"
    | "unsupported"
    | "failed"
}

/**
 * How long one provider history read is reused. The TV guide reads every queue, and a guide,
 * a full queue and a start can all arrive in the same minute; a play made in Plex in that
 * minute is counted on the next read after it. The end of a play asks for a fresh read
 * (`isFresh`), because that play is the one the queue's next draw depends on.
 */
const PLAYS_TTL_MS = 60 * 1000

interface PlaysMemo {
  at: number
  value: Promise<OutsidePlaysResult>
}

const _plays = new Map<string, PlaysMemo>()

type Members = ReadonlyMap<string, ReadonlySet<string>>

/** The queue's collection members, reused for as long as a history read is. */
const _members = new Map<
  string,
  { at: number; value: Promise<Members> }
>()

/** Drop every memoized provider read. For tests. */
export function forgetOutsidePlays(): void {
  _plays.clear()
  _members.clear()
}

/**
 * What the queue's collection entries hold. A failure answers nothing, so a collection that
 * cannot be read costs its own entries a count and never the movies and shows beside them.
 */
function membersFor(
  provider: Provider,
  setId: string,
  cfg: OutsidePlaysCfg,
  entries: readonly CountableEntry[],
): Promise<Members> {
  const names = [
    ...new Set(
      entries.flatMap((entry) => entry.collection ?? []),
    ),
  ].sort()
  if (!names.length || !provider.collectionMembers)
    return Promise.resolve(new Map())
  // The libraries are in the key, so an edit to them is read at once.
  const key = JSON.stringify([
    provider.id,
    cfg.queue_sections,
    cfg.queue_section,
    cfg.episodic_sections,
    cfg.item_sections,
    names,
  ])
  const memo = _members.get(key)
  if (memo && Date.now() - memo.at < PLAYS_TTL_MS)
    return memo.value
  const value = provider
    .collectionMembers({
      cfg: { ...cfg },
      names,
    })
    .catch((error: unknown) => {
      _members.delete(key)
      console.log(
        `[outside-plays] ${setId}: collections not read (${errMessage(error)})`,
      )
      return new Map()
    })
  _members.set(key, { at: Date.now(), value })
  return value
}

function playsFor(
  provider: Provider,
  profiles: readonly string[],
  sinceSec: number,
  isFresh: boolean,
): Promise<OutsidePlaysResult> {
  const key = `${provider.id}|${[...profiles].sort().join("\u0000")}|${sinceSec}`
  const memo = _plays.get(key)
  if (
    memo &&
    !isFresh &&
    Date.now() - memo.at < PLAYS_TTL_MS
  )
    return memo.value
  const read = provider.outsidePlays
  if (!read)
    return Promise.resolve({
      plays: [],
      unknownProfiles: [],
    })
  const value = read
    .call(provider, { profiles, sinceSec })
    .then((result) => {
      if (result.unknownProfiles.length)
        console.log(
          `[outside-plays] no account for ${result.unknownProfiles.map((name) => JSON.stringify(name)).join(", ")} — ` +
            "those profiles count nothing until the name matches a Plex Home profile",
        )
      return result
    })
    .catch((error: unknown) => {
      // A failed read must not stick: the next read retries.
      if (_plays.get(key)?.value === value)
        _plays.delete(key)
      throw error
    })
  _plays.set(key, { at: Date.now(), value })
  return value
}

/** An entry this feature can count a play toward, with the keys a play is matched on. */
interface CountableEntry {
  key: string
  ratingKey: string | null
  collection: string | null
}

function countableEntries(
  entries: readonly QueueEntry[],
  queueDefault: unknown,
): CountableEntry[] {
  const out: CountableEntry[] = []
  for (const entry of entries) {
    const value = entry.value
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      continue
    // A shared-server item's plays are in THAT server's history, which this does not read.
    if (value.plex_server) continue
    if (
      effectiveWatchHistory(value, queueDefault) !== "queue"
    )
      continue
    // The engine's own reading of the line, so a collection written in the title is one here.
    const desc = describe(value)
    const ratingKey = desc.ratingKey?.trim() || null
    const collection = desc.collection || null
    if (!ratingKey && !collection) continue
    out.push({ key: entry.key, ratingKey, collection })
  }
  return out
}

/**
 * EVERY entry a play belongs to: its own item, its season or show, and each collection that
 * holds any of those. A film queued by itself and inside a collection counts toward both.
 */
function ownersOf(
  play: ProviderPlay,
  entries: readonly CountableEntry[],
  members: Members,
): CountableEntry[] {
  const keys = [play.itemKey, ...play.parentKeys]
  return entries.filter((entry) => {
    const held = entry.collection
      ? members.get(entry.collection)
      : null
    return keys.some(
      (key) => entry.ratingKey === key || held?.has(key),
    )
  })
}

interface CountOptions {
  now?: Date
  provider?: Provider
  isFresh?: boolean
}

/** The count each queue is running now, so two callers never both write it. */
const running = new Map<
  string,
  Promise<OutsidePlaysOutcome>
>()

/**
 * Count the named profiles' outside plays toward this queue's own history. Never throws: a
 * failure is logged and the queue plays as it would have without the setting.
 *
 * `isFresh` is for the end of a play: it reads the provider again, and it waits for a count
 * that is already running and then counts again, because that one began before the play ended.
 */
export function countOutsidePlays(
  setId: string,
  cfg: OutsidePlaysCfg | null | undefined,
  opts: CountOptions = {},
): Promise<OutsidePlaysOutcome> {
  // The cheap guard first: a queue without the setting costs one array test and no read.
  const profiles = normalizeWatchHistoryProfiles(
    cfg?.watch_history_profiles,
  )
  if (!cfg || !profiles.length)
    return Promise.resolve({ counted: 0, skipped: "off" })
  const before = running.get(setId)
  if (before && !opts.isFresh) return before
  const run = (async () => {
    // Never rejects: it is a run made here.
    await before
    return countNow(setId, cfg, profiles, opts)
  })().catch((error: unknown) => {
    console.log(
      `[outside-plays] ${setId}: not counted (${errMessage(error)})`,
    )
    return { counted: 0, skipped: "failed" as const }
  })
  running.set(setId, run)
  void run.finally(() => {
    if (running.get(setId) === run) running.delete(setId)
  })
  return run
}

async function countNow(
  setId: string,
  cfg: OutsidePlaysCfg,
  profiles: readonly string[],
  opts: CountOptions,
): Promise<OutsidePlaysOutcome> {
  if (cfg.source !== "queue")
    return { counted: 0, skipped: "not-a-queue" }
  const now = opts.now ?? new Date()
  const nowSec = Math.floor(now.getTime() / 1000)
  const settlement = queueWatchedReset.settlementFor(setId)
  // A reset that is owed but has not run yet would clear what this writes, and the rows it
  // records would then never be counted again. The play path runs the reset first; wait for it.
  if (
    settlement &&
    isResetDue({
      resetWatchedOn: cfg.reset_watched_on,
      lastResetAt: settlement.settledAt,
      now,
    }).isDue
  )
    return { counted: 0, skipped: "reset-due" }
  const periodStart = historyPeriodStart({
    resetWatchedOn: cfg.reset_watched_on,
    seasonStart: cfg.season_start,
    seasonEnd: cfg.season_end,
    lastClear: settlement,
    now,
  })
  const sinceSec = periodStart
    ? Math.floor(periodStart.getTime() / 1000)
    : queueOutsidePlay.adoptedSince(setId, nowSec)

  const entries = countableEntries(
    await queues.listSet(setId),
    cfg.watch_history,
  )
  if (!entries.length)
    return { counted: 0, skipped: "no-entries" }
  const provider =
    opts.provider ??
    providerFor(
      providerIdForSet(cfg as unknown as BlockSourceCfg),
    )
  if (!provider.outsidePlays)
    return { counted: 0, skipped: "unsupported" }

  const { plays } = await playsFor(
    provider,
    profiles,
    sinceSec,
    opts.isFresh ?? false,
  )
  const members = plays.length
    ? await membersFor(provider, setId, cfg, entries)
    : new Map<string, ReadonlySet<string>>()
  // ⚠️ NO `await` FROM HERE TO THE END OF THE LOOP. What is settled and what is complete are
  // read and written in one step, so a "Mark unwatched" that arrives during the reads above is
  // seen here and never overwritten.
  const settlementNow =
    queueWatchedReset.settlementFor(setId)
  // A reset ran during those reads, so they were asked about a period that is over. Adopting a
  // reset date also writes the row, but it clears nothing and starts no period.
  if (
    settlementNow?.reason !== "adopted" &&
    (settlementNow?.settledAt !== settlement?.settledAt ||
      settlementNow?.reason !== settlement?.reason)
  )
    return { counted: 0, skipped: "reset-during-read" }
  const isSettled = queueOutsidePlay.settledFor(setId)
  const progress = new Map<
    string,
    ReturnType<typeof queueEntryHistory.progressFor>
  >()
  const progressOf = (entryKey: string) => {
    let rows = progress.get(entryKey)
    if (!rows) {
      rows = queueEntryHistory.progressFor(setId, entryKey)
      progress.set(entryKey, rows)
    }
    return rows
  }
  let marked = 0
  // Oldest first, so each completion carries the moment of its own play and the latest one is
  // what "undo the latest completion" finds.
  const ordered = [...plays].sort(
    (left, right) => left.viewedAt - right.viewedAt,
  )
  for (const play of ordered) {
    // Nothing is settled when nothing owns it, so a title added later this period still
    // counts it.
    for (const owner of ownersOf(play, entries, members)) {
      if (isSettled(owner.key, play.itemKey, play.viewedAt))
        continue
      if (
        !progressOf(owner.key).get(play.itemKey)
          ?.isCompleted
      ) {
        queueEntryHistory.markCompleted(
          setId,
          owner.key,
          play.itemKey,
          play.viewedAt,
        )
        progressOf(owner.key).set(play.itemKey, {
          isCompleted: true,
          positionMs: 0,
          durationMs: 0,
        })
        marked += 1
        console.log(
          `[outside-plays] ${setId}: ${play.itemKey} played outside QueuePilot — complete for ${owner.key}`,
        )
      }
      queueOutsidePlay.settleItem(
        setId,
        owner.key,
        play.itemKey,
        play.viewedAt,
      )
    }
  }
  queueOutsidePlay.pruneBefore(setId, sinceSec)
  if (marked) {
    try {
      await cache.bumpGeneration()
    } catch (error) {
      console.log(
        `[outside-plays] cache generation bump failed: ${errMessage(error)}`,
      )
    }
  }
  return { counted: marked }
}
