import * as adb from "./adb.js"
import { defined } from "./defined.js"
import {
  deviceKey,
  deviceOperationCancelled,
  invalidateDeviceOperations,
  withCancellation,
  withDevice,
} from "./deviceScope.js"
import * as devices from "./devices.js"
import { drawWithSeed } from "./drawRandom.js"
import * as driver from "./driver.js"
import { playbackLength } from "./engine/playbackLength.js"
import { liveClient } from "./engine/plex-live.js"
// In-process session start: the sole implementation since Python was removed (2026-08-12).
//
// Selection and delivery both go through a PROVIDER (./providers) rather than a Plex client:
// buckets() produces the lineup, materialize() builds the runtime artifact, handoff() starts
// it — pushing a playQueue at the Shield on Plex, or returning a URL to open on a pull
// provider like Kavita. Nothing in this file may branch on which backend it is talking to.
//
// The queue write-side (markDone/clearDone/sweepCompleted) is provider-neutral — it is about
// entries in the shared queues.yaml recipe store being finished, not about Plex — and it now
// lives in finished.js, which runs it from here on a session START and again when PLAYBACK
// ENDS. This file still owns WHEN a scan happens; it no longer owns the rule.
import * as routing from "./engine/routing.js"
import {
  ADB_ENABLED,
  PLAYBACK_FSM,
  PLAYBACK_MODE,
  RESUME_ON_ADVANCE,
  RESUME_PUSH_TRIGGER,
} from "./env.js"
import { errMessage, isCancelled } from "./errors.js"
import * as finished from "./finished.js"
import { wireKindForSet } from "./kind.js"
import * as mqttc from "./mqttc.js"
import { NO_QUEUE_NAMED, namedSet } from "./namedSet.js"
import {
  keptLineupSeed,
  retireLineupSeed,
} from "./nativeLineup.js"
import { hideNativeSitting } from "./nativeNowPlaying.js"
import * as outsidePlays from "./outsidePlays.js"
import * as playback from "./playback.js"
import {
  plexServerAccessForProfile,
  plexServerClient,
} from "./plexSources.js"
import * as profiles from "./profiles.js"
import * as promote from "./promote.js"
import {
  type BlockSourceCfg,
  providerIdForSet,
} from "./providers/blocks.js"
import { providerFor } from "./providers/index.js"
import { profileTokenOf } from "./providers/profileToken.js"
import * as resume from "./resume.js"
import {
  isSetAvailable,
  seasonReturnLabel,
} from "./season.js"
import * as section from "./section.js"
import {
  type TitleRequest,
  titleLineup,
  titleRequest,
} from "./titleStart.js"
import * as tvAppStart from "./tvAppStart.js"
import type {
  CancelFlag,
  Device,
  HandoffResult,
  NowPlaying,
  PlayItem,
  PlexPlayItem,
  ProviderArtifact,
  PublishedStateExtra,
  RoutingSetCfg,
  SessionStartPayload,
  SessionState,
} from "./types.js"
import * as watchedReset from "./watchedReset.js"

/**
 * One lineup item as the SESSION holds it, once the play items have been flattened.
 *
 * LATENT BUG, encoded rather than fixed (see `PlayItem` in types.ts): this shape is
 * Plex-only. It is built with `String(it.ratingKey)` and `it.season`/`it.episode`, and a
 * Kavita play item has none of the three — so a pull-provider lineup would land here as
 * `ratingKey: 'undefined'` with the rest missing. Unreachable today because the pull path
 * never runs through `startSession`; the optional fields are what keep the gap visible.
 */
interface SessionQueueItem {
  ratingKey: string
  plexServer?: string | undefined
  title?: string | undefined
  season?: number | null | undefined
  episode?: number | null | undefined
  queueEntryKey?: string | undefined
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches `queueOwnHistory` in the stored native plan, which other types share by name
  queueOwnHistory?: boolean | undefined
  queueProviderViewCount?: number | undefined
}

/** The mutable module-level singleton. Declared as an interface so `this` inside `asDict()`
 * is the session itself — it is a real method, NOT an arrow function, and typing it as one
 * would break the `this` it reads. */
interface SessionSingleton {
  sittingId: number
  isPreparing: boolean
  device: Device | null
  kind: string | null
  set: string | null
  profile: string | null
  queue: SessionQueueItem[]
  cursor: number
  lastMovieRk: string | null
  userUuid: string | null
  /**
   * The LIVE playQueue this session pushed, so a later top-up can extend the queue the
   * viewer is actually in rather than building a second one.
   *
   * Set from the handoff result, which is the only place the id exists — `materialize()`
   * returns a descriptor and `createPlayQueue` runs inside the fused handoff. Null on a pull
   * provider (Kavita has no playQueue; its artifact is a reading list) and null before the
   * first scan.
   */
  playQueueID: number | string | null
  /**
   * How many items this session has handed the viewer in total — the initial lineup plus every
   * top-up since. The counter a FINITE playback length is measured against.
   *
   * Counted rather than read off the live playQueue, because those answer different questions:
   * the playQueue is what is still THERE, and a viewer who skipped four shorts has been given
   * four items the queue no longer holds. "Plays 8 and stops" means eight handed over, not
   * eight surviving.
   */
  queuedTotal: number
  /**
   * The playback length this session started under, so the finish event can say whether the
   * sitting reached its end or merely ran out of material. Null = infinite.
   */
  target: number | null
  asDict(this: SessionSingleton): SessionState
}

/** The retained `queuepilot/resp/last-played` payload — `lastPlayedFromItem()`'s return, and
 * what `mqttd.js publishLastPlayed()` puts on the wire. Exported so that publisher's
 * parameter is this type rather than a second hand-written copy of it. */
export interface LastPlayed {
  title: string | null
  type: string
  ratingKey: string | null
}

/** The `extra` half of a state publish: everything a caller may merge on top of `asDict()`.
 * `engine` is stamped by the publisher, and `boot` is mqttd's own connect marker.
 *
 * An alias of the shared `PublishedStateExtra` (types.ts) — it was an identical hand-written
 * copy, as were mqttd's and driver's, which is what let the driver's copy grow an argument
 * the publisher never took. The name stays because the e2e harnesses import it. */
export type SessionStateExtra = PublishedStateExtra

export type PublishState = (
  extra: SessionStateExtra,
) => void
export type PublishLastPlayed = (
  item: LastPlayed | null,
) => void

/**
 * What `startSession()` hands back: one of its own early-outs, or the handoff result
 * verbatim (which is how a cancelled/failed play propagates without being re-wrapped).
 */
export type SessionResult =
  // eslint-disable-next-line @typescript-eslint/naming-convention -- one arm of a result whose other arm is the MQTT `playback` payload
  | { cancelled: true }
  | { error: string }
  | {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- one arm of a result whose other arm is the MQTT `playback` payload
      ok: true
      playback: HandoffResult
      /** Null for one title, which belongs to no queue. */
      set: string | null
      count: number
    }
  | HandoffResult

// Mutable session (mirrors service.Session) for advance + last-played.
export const SESSION: SessionSingleton = {
  sittingId: 0,
  isPreparing: false,
  device: null,
  kind: null,
  set: null,
  profile: null,
  queue: [],
  cursor: 0,
  lastMovieRk: null,
  // The active binding's managed-user uuid, so the LATER calls on this session (resume seek,
  // advance) drive playback as the same account the lineup was selected as.
  userUuid: null,
  playQueueID: null,
  queuedTotal: 0,
  target: null,
  asDict() {
    return {
      kind: this.kind,
      set: this.set,
      profile: this.profile,
      queue_len: this.queue.length,
      cursor: this.cursor,
      deviceId: this.device?.id ?? null,
    }
  },
}

let _statePublisher: PublishState = () => {}
let _preparationError: string | undefined
function _publishState(extra: SessionStateExtra): void {
  if (
    SESSION.isPreparing &&
    !deviceOperationCancelled() &&
    typeof extra.error === "string"
  ) {
    _preparationError = extra.error
  }
  _statePublisher(extra)
}
let _publishLastPlayed: PublishLastPlayed = () => {}
export function setPublishers({
  state,
  lastPlayed,
}: {
  state?: PublishState
  lastPlayed?: PublishLastPlayed
} = {}): void {
  if (state) _statePublisher = state
  if (lastPlayed) _publishLastPlayed = lastPlayed
  // The SAME publisher the session uses, handed to the driver so the FSM path's mid-flight
  // "awaiting" reaches the state topic. `?? null` only because driver's setter is typed
  // `PublishStateFn | null`; it stored the undefined before and guards with a truthiness test
  // either way, so nothing changes. No cast: both sides are `PublishedStateExtra` now, which
  // is what makes an arity slip here a compile error rather than a silent dropped payload.
  driver.setPublishState?.(state ? _publishState : null)
}

function cancelFlag(): Required<CancelFlag> {
  let isRaised = false
  return {
    is_set: () => isRaised,
    isSet: () => isRaised,
    set: () => {
      isRaised = true
    },
    clear: () => {
      isRaised = false
    },
  }
}

// Only one start in flight; a newer start cancels the prior.
let _activeCancel: CancelFlag | null = null
let preparationId = 0
/** The player the start in `_activeCancel` goes to. */
let _activePlayer: string | null = null
/** When each player's latest start was made, so a cancel can tell a newer one from its own. */
const latestStarts = new Map<string, number>()

const playerOf = (device: Device | null): string =>
  withDevice(device, deviceKey)

/**
 * Stop the start that is still on its way to `device`, or to any player with `isEveryStart`.
 * What already plays is left alone.
 *
 * `minAgeMs` protects a start made after the event the caller reports: a room that has been off
 * for two seconds must not take away the card somebody tapped one second ago. That answer is
 * `newer`, and the caller must then stop nothing else for this player either.
 */
export function cancelPendingStart(
  device: Device | null,
  {
    isEveryStart = false,
    minAgeMs = 0,
  }: { isEveryStart?: boolean; minAgeMs?: number } = {},
): "cancelled" | "newer" | "none" {
  const player = isEveryStart
    ? _activePlayer
    : playerOf(device)
  const startedAt =
    player == null ? undefined : latestStarts.get(player)
  if (startedAt == null) return "none"
  if (Date.now() - startedAt < minAgeMs) return "newer"
  if (
    !SESSION.isPreparing ||
    !_activeCancel ||
    player !== _activePlayer
  )
    return "none"
  defined(
    _activeCancel.set,
    "the cancel flag's set()",
  ).call(_activeCancel)
  return "cancelled"
}

function lastPlayedFromItem(
  item: PlayItem | null | undefined,
): LastPlayed | null {
  if (!item) return null
  // A Plex-shaped VIEW of a lineup item, every field optional: `show`, `type`, `season` and
  // `ratingKey` exist on `PlexPlayItem` only, and reading them off a Kavita item yields
  // undefined at runtime — which is exactly what the original expression did. See `PlayItem`.
  const it = item as Partial<PlexPlayItem>
  return {
    title: it.title || it.show || null,
    type:
      it.type || (it.season != null ? "episode" : "movie"),
    ratingKey:
      it.ratingKey != null ? String(it.ratingKey) : null,
  }
}

type BeginPlaybackChange = () => void

/** Best-effort: bring Plex forward over ADB. Never force-stops; see `ensurePlexOpen`. */
async function openPlex(
  cancel: CancelFlag,
  beginPlaybackChange: BeginPlaybackChange,
): Promise<void> {
  if (!ADB_ENABLED) return
  beginPlaybackChange()
  try {
    await withCancellation(
      () => isCancelled(cancel),
      () => adb.ensurePlexOpen(),
    )
  } catch (error) {
    console.log(
      `[session] ensurePlexOpen: ${errMessage(error)}`,
    )
  }
}

/**
 * Hand a named queue to QueuePilot TV (`tvAppStart.ts`). The app starts its own native session,
 * so this server keeps NO Plex sitting for it: no set, playQueue, lineup, resume plan or section
 * plan. It keeps only the player the start was sent to, so the web app's controls reach it. Advance and top-up have nothing to extend, and the Plex completion watcher
 * (`finished.ts`) has no sitting to announce or reconcile; the app continues the queue itself.
 *
 * The result says the start was DISPATCHED, never that it played: the app can still ask for the
 * TV PIN, ask for sign-in, or find the queue empty, and it reports those on its own screen.
 */
async function startInQueuePilotTv(
  setName: string,
  cfg: RoutingSetCfg,
  // The route's answer: whom the queue plays as, and the approved profile the ticket binds.
  {
    playsAs,
    profileKey,
  }: { playsAs: string; profileKey: string },
  isSuperseded: () => boolean,
  // The player the start was sent to (null: the default one).
  target: Device | null,
  // `tvAppStart.stopMark()` from before the routing check.
  stopMark: number,
  beginPlaybackChange: BeginPlaybackChange,
): Promise<SessionResult> {
  const label = cfg.label || setName
  console.log(
    `[session] ${setName}: starting in QueuePilot TV as '${playsAs}'`,
  )
  // Published before the dispatch: a Stop with no target during the wake or the foreground
  // wait resolves to this player, not the one the last sitting played on.
  _publishState({
    awaiting: "queuepilot-tv",
    ...SESSION.asDict(),
    deviceId: target?.id ?? null,
  })
  const started = await tvAppStart.startInTvApp(
    setName,
    isSuperseded,
    stopMark,
    profileKey,
    beginPlaybackChange,
  )
  if (isSuperseded()) return { cancelled: true }
  if (!started.ok) {
    _publishState({
      error: `'${label}' could not start in QueuePilot TV: ${started.error}`,
      ...SESSION.asDict(),
    })
    return { error: "queuepilot tv start" }
  }
  SESSION.device = target
  const playback: HandoffResult = {
    isDispatched: true,
    app: "queuepilot-tv",
    queue: setName,
  }
  _publishState({ playback, ...SESSION.asDict() })
  return { ok: true, playback, set: setName, count: 0 }
}

/**
 * Start one title in Plex, as the profile the start names (`titleStart.ts`).
 *
 * Like a QueuePilot TV start, this keeps no sitting: no set, lineup, or playQueue. Advance and
 * top-up have nothing to extend, and the completion watcher has no queue to reconcile. It keeps
 * the player and the account, so the controls reach what is playing.
 */
async function startOneTitle(
  { ratingKey, profile }: TitleRequest,
  device: Device | null,
  cancel: CancelFlag,
  isSuperseded: () => boolean,
  beginPlaybackChange: BeginPlaybackChange,
): Promise<SessionResult> {
  // Read before Plex comes forward: a title that cannot play leaves the screen alone.
  const lineup = await titleLineup(ratingKey, profile)
  if (isSuperseded()) return { cancelled: true }
  if ("error" in lineup) {
    _publishState({
      error: lineup.error,
      ...SESSION.asDict(),
    })
    return { error: "title" }
  }
  const { label, items, offsetMs, userUuid, accountId } =
    lineup
  console.log(
    `[session] title ${ratingKey}: playing ${items.length} item(s) as '${profile}'`,
  )
  await openPlex(cancel, beginPlaybackChange)
  if (isSuperseded()) return { cancelled: true }

  const provider = providerFor("plex")
  const artifact = provider.materialize(items, {
    offset: offsetMs,
    setName: null,
    setLabel: label,
    binding: {
      plex_user: profile,
      account_id: accountId,
      user_uuid: userUuid,
      allowed_ratings: null,
      movie_ratings: null,
      watch_count_accounts: null,
      movie_excludes: [],
    },
  }) as ProviderArtifact
  // As for a queue: the push can go out with ADB off, so the old sitting ends before it.
  beginPlaybackChange()
  // Always the driver, whatever `PLAYBACK_FSM` says: it is what gates and audits the profile.
  const result = await withCancellation(
    () => isCancelled(cancel),
    () =>
      provider.handoff(artifact, {
        isFsmUsed: true,
        device,
        requiredProfile: profile,
        cancel,
        setLabel: label,
      }),
  )
  if (isSuperseded()) return { cancelled: true }
  if (result && "cancelled" in result && result.cancelled)
    return result
  if (result?.error) {
    _publishState({
      error: result.error,
      playback: result,
      ...SESSION.asDict(),
    })
    return result
  }
  Object.assign(SESSION, { device, profile, userUuid })
  _publishLastPlayed(lastPlayedFromItem(items[0]))
  _publishState({ playback: result, ...SESSION.asDict() })
  return {
    ok: true,
    playback: result,
    set: null,
    count: items.length,
  }
}

/**
 * Start a session from an MQTT/API payload.
 */
async function startSessionOnDevice(
  setId: string,
  payload: SessionStartPayload,
  cancel: CancelFlag,
  isSuperseded: () => boolean,
  beginPlaybackChange: BeginPlaybackChange,
): Promise<SessionResult> {
  if (isSuperseded()) return { cancelled: true }
  const setName = setId
  const cardProfile = payload.profile || null
  // "Play THIS entry" — an entry key from the web grid's per-tile ▶, narrowing the lineup to
  // one member of a curated queue/channel. Everything else about the start is unchanged: the
  // same profile gate, the same device, the same resume/mark-done bookkeeping. A physical
  // card never sends it; it only ever arrives from the UI.
  const only = payload.only ? String(payload.only) : null
  let profileTitle: string | null = cardProfile

  // NOTE (found, not fixed): `loadSets()` returns null for "keep the current sets" — the file
  // was absent, unreadable or empty — and this function has never handled that; it reads
  // `reg.sets` straight away and throws. `defined` keeps that throw rather than inventing
  // an error path that mqttd would then publish differently.
  // The queue's settings, its availability, and the profile it requires. Read again after Plex
  // comes forward on a named start that plays in Plex, since that waits on the Shield.
  const readQueue = (
    registry: ReturnType<typeof routing.loadSets>,
  ):
    | { cfg: RoutingSetCfg; required: string | null }
    | { refused: SessionResult; message: string } => {
    const cfg = defined(registry, "the sets registry").sets[
      setName
    ]
    // AVAILABLE, which is `enabled` AND in season — one predicate, shared with the five other
    // places that used to ask `cfg.enabled === false` on its own. The season half is evaluated
    // HERE, on this read, because a card tapped in June must be refused in June
    // (decision `2026-09-08-a-season-window-gates-the-existing-enabled-flag`).
    if (!cfg || !isSetAvailable(cfg)) {
      // The two refusals are said apart on purpose. A card that stops working is the one thing
      // in this app with no screen attached to it — the theater simply does not start — so the
      // one line anybody ever reads has to name which of the two it was, and when the queue
      // comes back.
      const returns = cfg ? seasonReturnLabel(cfg) : null

      return {
        message: returns
          ? `set '${setName}' is out of season — it returns ${returns}`
          : `set '${setName}' not enabled`,
        refused: {
          error: returns ? "out of season" : "disabled",
        },
      }
    }

    let required: string | null =
      cfg.requires_profile || null
    if (
      required &&
      cardProfile &&
      cardProfile !== required
    ) {
      return {
        message: `card asks for profile '${cardProfile}' but set '${cfg.label || setName}' requires '${required}'`,
        refused: { error: "profile mismatch" },
      }
    }
    if (!required) required = cardProfile
    return { cfg, required }
  }
  // A named start reads the registry here to choose its app, before Plex comes forward. A
  // registry absent, unreadable, or malformed now goes the Plex way, as on main: Plex comes
  // forward, and the read after that decides, its errors included.
  const firstRead = (() => {
    try {
      const registry = routing.loadSets()
      return registry ? readQueue(registry) : null
    } catch (error) {
      console.log(
        `[session] ${setName}: the queue settings did not read before Plex (${errMessage(error)})`,
      )
      return null
    }
  })()

  // A queue the first read accepts may play in QueuePilot TV. One it refuses goes the Plex way
  // as on main: Plex comes forward, and only the read after that refuses it.
  if (firstRead && !("refused" in firstRead)) {
    const accepted = firstRead
    const target =
      typeof payload.target === "object"
        ? (payload.target ?? null)
        : null
    // Before the routing check, which can wait on Plex: a Stop meanwhile stops this start.
    const stopMark = tvAppStart.stopMark()
    const route = await tvAppStart.routeStart({
      setName,
      cfg: accepted.cfg,
      only,
      cardProfile,
      target,
    })
    if (isSuperseded()) return { cancelled: true }
    if (route.app === "queuepilot-tv")
      return startInQueuePilotTv(
        setName,
        accepted.cfg,
        route,
        isSuperseded,
        target,
        stopMark,
        beginPlaybackChange,
      )
    console.log(
      `[session] ${setName}: playing in Plex (${route.reason})`,
    )
  }
  await openPlex(cancel, beginPlaybackChange)
  if (isSuperseded()) return { cancelled: true }
  // The queue as saved now: it may have been disabled, enabled, or given another profile
  // while the Shield woke.
  const queue = readQueue(routing.loadSets())
  if ("refused" in queue) {
    _publishState({
      error: queue.message,
      ...SESSION.asDict(),
    })
    return queue.refused
  }
  const { cfg, required } = queue

  if (PLAYBACK_FSM) {
    if (required && !profileTitle) profileTitle = required
  } else if (required) {
    _publishState({
      awaiting: `profile:${required}`,
      ...SESSION.asDict(),
    })
    // Best-effort ADB switch in background + log wait
    // Under `withCancellation`, every adb command of a walk this scan no longer owns sends
    // nothing: the walk's dumps no longer stop the server, so a newer scan can arrive mid-walk.
    const switchP = ADB_ENABLED
      ? withCancellation(
          () => isCancelled(cancel),
          () => adb.switchTo(required, cancel, null),
        ).catch((error: unknown) => [
          false,
          errMessage(error),
        ])
      : Promise.resolve([false, "ADB off"])
    const title = await profiles.waitForProfile({
      cancel,
      match: required,
    })
    if (isSuperseded()) return { cancelled: true }
    if (!title) {
      const [, why] = await switchP
      if (isSuperseded()) return { cancelled: true }
      if (why)
        console.log(
          `[session] gate failed for '${required}' (${why})`,
        )
      _publishState({
        error: `'${cfg.label || setName}' needs the '${required}' Plex profile, and the Shield did not switch to it. Pick it on the TV.`,
        ...SESSION.asDict(),
      })
      return { error: "profile gate" }
    }
    profileTitle = title
  }

  // The engine no longer holds a Plex client — it holds a PROVIDER (decision
  // 2026-08-12-backends-are-providers-behind-a-media-neutral-seam). Everything Plex-shaped
  // (MediaContainer, ratingKeys, managed-user tokens) is now private to providers/plex.js.
  // Today every set resolves to the Plex provider, so this is a rewrap with no behaviour
  // change; the gates are what prove that.
  // A `RoutingSetCfg` IS a block source; it just isn't assignable to `BlockSourceCfg`'s
  // index signature, which an interface never gets implicitly. The cast is that rule, not a
  // shape change.
  const provider = providerFor(
    providerIdForSet(cfg as unknown as BlockSourceCfg),
  )
  // `bindingFor` can only read what the SET stores, and a curated queue stores no account —
  // just `requires_profile`, a display name. Left at that, the queue selected its lineup as
  // the OWNER (env WATCH_COUNT_ACCOUNTS + the admin token) however it was gated. The provider
  // fills the account in, because a name -> an accountID is a provider fact; a binding that
  // already names one (every rotation channel) comes back untouched.
  let binding = routing.bindingFor(cfg, profileTitle)
  if (typeof provider.profileBinding === "function") {
    binding = await provider.profileBinding(
      binding,
      profileTitle,
    )
  }
  if (isSuperseded()) return { cancelled: true }
  // Product kind on the session / retained state — never the legacy wire spellings.
  const kind = wireKindForSet(cfg)
  const device =
    typeof payload.target === "object"
      ? (payload.target ?? null)
      : null
  const userUuid = binding.user_uuid || null
  let lastMovieRk = SESSION.lastMovieRk
  let resumeMs = 0
  let playItems: PlayItem[] = []
  // Priority entries that LED this lineup on a once-per-window lead. Stamped only after the
  // handoff succeeds — see `BucketsResult.led`.
  let ledKeys: string[] = []
  let ledItems: Record<string, string[]> = {}

  // UNGUARDED on purpose, and `profileTokenOf` says so: `profileToken` is OPTIONAL on the
  // `Provider` interface (every other optional member is called behind a `typeof … ===
  // 'function'` check), but this call site has never had one. A push provider without it
  // throws right here — a latent requirement of the push path, not of the interface. Adding a
  // guard would change behaviour, so `profileTokenOf` preserves the throw instead.
  const tok = await profileTokenOf(
    provider,
    binding.user_uuid,
  )
  if (isSuperseded()) return { cancelled: true }

  // THE SEASONAL RESET, EVALUATED ON THIS READ — there is no timer anywhere in the feature
  // (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year).
  //
  // It sits HERE, immediately before `buckets()`, for one reason: the reset clears the `done`
  // flags and the queue-owned ledger that the resolver is about to read. A line below the
  // lineup build would answer the right question a scan too late — the November queue would
  // play its last October item once more, and only the sitting after that would start over.
  //
  // Curated queues only. A rotation pool owns no `done` flags, no `queue_entry_history` and no
  // lead cooldowns, which is all three of the things a reset clears; `sets.updateSet` refuses
  // the key on one for the same reason.
  //
  // Best-effort: a queue must still play if the stamp cannot be written. A reset that does not
  // happen today happens on the next read, which is what a missed day already means.
  if (cfg.source === "queue") {
    try {
      await watchedReset.applySeasonalReset(setName, cfg)
    } catch (error) {
      console.log(
        `[session] ${setName}: seasonal reset failed (${errMessage(error)})`,
      )
    }
  }
  // Plays the queue's chosen profiles made outside QueuePilot this period, counted into its own
  // history AFTER a due reset (which would clear them) and BEFORE the draw reads that history
  // (decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles).
  // Never throws; a queue without the setting returns before any read.
  if (cfg.source === "queue")
    await outsidePlays.countOutsidePlays(setName, cfg)

  if (isSuperseded()) return { cancelled: true }
  // The lineup the TV guide and full queue showed, when one did: drawn under the queue's kept
  // seed, so a card or a scan plays what the TV promised (nativeLineup.ts). Nothing shown means
  // no seed, and the draw is as random as it always was.
  const drawnSeed = keptLineupSeed(setName)
  const res = await drawWithSeed(drawnSeed, () =>
    provider.buckets({
      setName,
      cfg,
      binding,
      token: tok,
      kind,
      lastMovieRk: SESSION.lastMovieRk,
      only,
    }),
  )
  if (isSuperseded()) return { cancelled: true }

  if (cfg.source === "queue") {
    // D4 write-side: persist finished + revive stale-done + TTL sweep. This stays ABOVE the
    // seam on purpose — it is about entries in the shared queues.yaml recipe store being
    // finished, not about Plex, so a second provider reuses it verbatim.
    //
    // It now lives in finished.js because a session START is no longer the only thing that
    // runs it: the end of PLAYBACK reconciles the same set the same way, so the file agrees
    // with Plex without waiting for the next scan. One copy, so the two cannot drift.
    await finished.applyQueueWriteSide(setName, cfg, res)
    if (isSuperseded()) return { cancelled: true }
    if (res.done?.length)
      console.log(
        `[session] ${setName} finished (kept): ${res.done}`,
      )
    if (res.unresolved?.length)
      console.log(
        `[session] ${setName} unresolved: ${res.unresolved}`,
      )
    if (!res.play?.length) {
      // A one-entry start fails for its own reasons, and "add entries to queues.yaml" is the
      // wrong advice for every one of them — the queue is fine, this entry is not.
      const why = res.unknownEntry
        ? `'${setName}' has no entry ${res.unknownEntry} any more — it was removed or renamed. Reload the page.`
        : only
          ? `that entry in '${cfg.label || setName}' has nothing left to play — it is fully watched, or it no longer resolves in the library.`
          : `queue '${setName}' has nothing to play (empty, or every entry watched - add entries to queues.yaml)`
      _publishState({ error: why, ...SESSION.asDict() })
      return { error: only ? "empty entry" : "empty queue" }
    }
    playItems = res.play
    resumeMs = res.offset || 0
    ledKeys = res.led || []
    ledItems = res.ledItems || {}
    if (res.suppressed?.length) {
      console.log(
        `[session] ${setName} held back by a lead window: ${res.suppressed}`,
      )
    }
    if (res.last)
      _publishLastPlayed(lastPlayedFromItem(res.last))
  } else if (res.isRewatch) {
    if (!res.play?.length) {
      _publishState({
        error:
          "no rewatch candidate found for this profile",
        ...SESSION.asDict(),
      })
      return { error: "no rewatch" }
    }
    playItems = res.play
    // Same Plex-shaped read as everywhere else on this path (see `SessionQueueItem`):
    // `ratingKey` is `string | number` on a Plex item and absent on a Kavita one, while
    // `lastMovieRk` and `BucketsContext.lastMovieRk` are `string | null`. Assigned verbatim,
    // as before — the cast records the mismatch rather than coercing it away.
    lastMovieRk = (playItems[0] as Partial<PlexPlayItem>)
      .ratingKey as unknown as string
    _publishLastPlayed(lastPlayedFromItem(playItems[0]))
  } else {
    if (!res.play?.length) {
      _publishState({
        error: `channel '${setName}' has nothing unwatched to play`,
        ...SESSION.asDict(),
      })
      return { error: "empty rotation" }
    }
    playItems = res.play
    _publishLastPlayed(lastPlayedFromItem(playItems[0]))
  }

  // max_items cap
  const cap = cfg.max_items
  if (typeof cap === "number" && cap > 0)
    playItems = playItems.slice(0, cap)

  // A cached allLeaves row is enough to choose an episode, but not enough to baseline a
  // REWATCH completion: another device may have incremented viewCount since that row was
  // cached. Read each queue-owned head directly before handoff, so only THIS play can make
  // the final count larger than the captured count.
  const baselineAccess = new Map<
    string,
    ReturnType<typeof plexServerAccessForProfile>
  >()
  await Promise.all(
    playItems.map(async (item) => {
      const it = item as PlexPlayItem & {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches `queueOwnHistory` in the stored native plan, which other types share by name
        queueOwnHistory?: boolean
        queueProviderViewCount?: number
      }
      if (!it.queueOwnHistory) return
      try {
        if (
          it.plexServer &&
          !baselineAccess.has(it.plexServer)
        ) {
          baselineAccess.set(
            it.plexServer,
            plexServerAccessForProfile(
              userUuid,
              it.plexServer,
            ),
          )
        }
        const remote = it.plexServer
          ? await baselineAccess.get(it.plexServer)
          : null
        if (it.plexServer && !remote)
          throw new Error(
            "Shared Plex server is unavailable",
          )
        const mc = await (remote
          ? plexServerClient(remote)
          : liveClient()
        ).container(
          `/library/metadata/${it.ratingKey}`,
          remote?.token ?? tok,
        )
        it.queueProviderViewCount = Math.max(
          0,
          Number(mc.Metadata?.[0]?.viewCount) || 0,
        )
      } catch {
        // Keep the resolver's count. A failed baseline read must not block playback; the final
        // read then fails the same way and preserves the live QueuePilot position.
      }
    }),
  )

  // The Plex-only read the `PlayItem` union exists to make visible: `String(it.ratingKey)` is
  // `'undefined'` for a Kavita item and `season`/`episode` are simply absent. Left exactly as
  // it was — the pull path does not reach `startSession`, so this stays unreachable.
  if (isSuperseded()) return { cancelled: true }
  const lineup = playItems.map((item): SessionQueueItem => {
    const it = item as Partial<PlexPlayItem>
    return {
      ratingKey: String(it.ratingKey),
      plexServer: it.plexServer,
      title: it.title,
      season: it.season,
      episode: it.episode,
      queueEntryKey: (
        it as PlexPlayItem & { queueEntryKey?: string }
      ).queueEntryKey,
      queueOwnHistory:
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches `queueOwnHistory` in the stored native plan, which other types share by name
        (it as PlexPlayItem & { queueOwnHistory?: boolean })
          .queueOwnHistory,
      queueProviderViewCount: (
        it as PlexPlayItem & {
          queueProviderViewCount?: number
        }
      ).queueProviderViewCount,
    }
  })

  const ratingKeys = lineup.map((item) => item.ratingKey)

  // PLAYING A SECTION IS A PROVIDER CAPABILITY, and this is the guard. Only Plex can serve one
  // — a section is a seek plus a stop on a timeline this app can command, and every other
  // provider is `delivery: 'pull'`, so control leaves with the artifact. A backend that cannot
  // serve a section offers NO section rather than accepting one and playing the item in full
  // (decision `2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror`).
  const isSectionPlaybackSupported =
    provider.hasSectionPlayback === true

  // The head's start is FREE. Companion `playMedia` already takes an `offset` that applies to
  // the item it starts on, and that offset IS the section start — no poll, no seek, no delay.
  // An AUTHORED section start outranks the INFERRED resume marker this line used to carry,
  // including the private ledger's position on a `watch_history: queue` entry.
  const head = playItems.length
    ? section.asCandidate(playItems[0] as PlexPlayItem)
    : null
  resumeMs = section.headStartOffsetMs(head, resumeMs, {
    hasSectionPlayback: isSectionPlaybackSupported,
  })

  // playMedia resumes only the head, so later episodes need a seek once the player
  // reaches them. Prepare the plans here and arm them after the handoff succeeds.
  //
  // Two plans, ONE watcher (see `section.ts`). The section plan is keyed by playQueue INDEX
  // because one queue can hold the same file twice; the resume plan stays keyed by ratingKey,
  // which is all an inferred marker has ever needed.
  //
  // `ResumeCandidate` is an index-signature shape, which an interface is never implicitly
  // assignable to — the cast is that rule.
  const plan = RESUME_ON_ADVANCE
    ? resume.resumePlan(
        playItems as resume.ResumeCandidate[],
        { headRatingKey: ratingKeys[0] },
      )
    : new Map<string, number>()
  // `isHeadStartApplied` because the line above just put the head's start on playMedia. Its
  // END still belongs in the plan — stopping the first clip of a demo reel is the point.
  const sections = section.sectionPlan(
    playItems.map((item) =>
      section.asCandidate(item as PlexPlayItem),
    ),
    {
      isHeadStartApplied: true,
      hasSectionPlayback: isSectionPlaybackSupported,
    },
  )
  // Resolve the Companion target ONCE, here. It used to be re-derived on every poll and
  // again on every seek, and on a player advertising no connection each of those was a
  // plex.tv WAN round trip — on the exact path that has to be fast. A failure is not fatal:
  // null means the watcher resolves it per call, exactly as it always did.
  let client: playback.ClientTarget | null = null
  if (plan.size || sections.size) {
    try {
      client = await playback.findClient(device)
    } catch {
      client = null
    }
  }
  if (isSuperseded()) return { cancelled: true }
  const setLabel = cfg.label || setName

  // materialize -> handoff. Both return a DESCRIPTOR of how to start this; neither performs
  // playback itself. On Plex that is a playQueue pushed at the Shield; on a pull provider it
  // is a URL to open. Collapsing them into one play() would hard-code the push model.
  // NOT awaited — as it never was. `materialize()` is SYNC on Plex (it returns a descriptor)
  // and ASYNC on Kavita (it builds a Reading List), so on a PULL provider this hands `handoff`
  // a Promise instead of an artifact. Unreachable today for the same reason the `PlayItem`
  // mismatch is (the pull path never reaches `startSession`); adding an `await` here is a
  // behaviour change on the push path, so the cast records the gap instead.
  const artifact = provider.materialize(playItems, {
    offset: resumeMs,
    setName,
    setLabel,
    binding,
  }) as ProviderArtifact

  // `cancelled` is a PUSH-result field (a pull handoff has no device to cancel), so the read
  // below is total over both members of `HandoffResult` without widening either.
  if (isSuperseded()) return { cancelled: true }
  // The moment of DISPATCH, taken before the handoff rather than when it returns, so a
  // pending lead that a later scan settles is stamped as of the dispatch it names.
  const dispatchedAt = new Date()
  const isFsmUsed = PLAYBACK_FSM
  if (!isFsmUsed && required && ADB_ENABLED) {
    // Legacy: join the ADB switch before playing.
    try {
      // See the switch above: a newer scan's cancel stops every adb command of this walk.
      await withCancellation(
        () => isCancelled(cancel),
        () => adb.switchTo(required, cancel, null),
      )
    } catch (error) {
      console.log(
        `[session] adb switch: ${errMessage(error)}`,
      )
    }
  }
  if (isSuperseded()) return { cancelled: true }
  // The provider can send playMedia even with ADB disabled. Its failure cannot prove
  // that playback stayed intact, so retire the old sitting before entering the handoff.
  beginPlaybackChange()
  const result = await withCancellation(
    () => isCancelled(cancel),
    () =>
      provider.handoff(artifact, {
        isFsmUsed,
        device,
        ...(isFsmUsed
          ? { requiredProfile: required, cancel, setLabel }
          : {}),
      }),
  )

  if (isSuperseded()) return { cancelled: true }
  if (result && "cancelled" in result && result.cancelled)
    return result
  if (result?.error) {
    _publishState({
      error: result.error,
      playback: result,
      ...SESSION.asDict(),
    })
    return result
  }
  // Remember the queue we just pushed, so `topup` extends THIS one. Read off the handoff
  // result because that is where it is created; a pull provider has no playQueue and leaves
  // it null, which is exactly what topup's Plex branch checks for.
  const playQueueID =
    (result as { playQueueID?: number | string | null })
      .playQueueID ?? null
  Object.assign(SESSION, {
    device,
    kind,
    set: setName,
    profile: profileTitle,
    queue: lineup,
    cursor: 0,
    lastMovieRk,
    userUuid,
    playQueueID,
    queuedTotal: lineup.length,
    target: playbackLength(cfg),
  })
  resume.arm({
    plan,
    device,
    setName,
    client,
  })
  section.arm({ plan: sections, setName })
  if (plan.size) {
    console.log(
      `[resume] armed ${plan.size} queued episode(s) to resume on advance: ` +
        [...plan.entries()]
          .map(
            ([key, value]) =>
              `${key}@${Math.round(value / 1000)}s`,
          )
          .join(" "),
    )
  }
  if (sections.size) {
    console.log(
      `[section] armed ${sections.size} window(s): ` +
        [...sections.entries()]
          .map(
            ([key, row]) =>
              `#${key} rk=${row.ratingKey} ` +
              `${row.startMs == null ? "start" : `${Math.round(row.startMs / 1000)}s`}` +
              `->${row.endMs == null ? "end" : `${Math.round(row.endMs / 1000)}s`}`,
          )
          .join(" "),
    )
  }
  if (plan.size || sections.size) {
    resume.startWatch({
      fetchSession: () =>
        playback.currentSession({
          device,
          client,
          playQueueID,
          userUuid,
        }),
      seek: (ms: number) =>
        playback.seekTo(ms, {
          device,
          client,
          setName,
          userUuid,
          playQueueID,
        }),
      // Only repeated files need the live queue's selected offset.
      fetchPlace: async () => {
        if (playQueueID == null) return null
        const live = await playback.readPlayQueue(
          playQueueID,
          {
            token: tok,
          },
        )
        return live
          ? {
              index: live.selectedOffset,
              ratingKeys: live.ratingKeys,
            }
          : null
      },
      // The stop-at. Companion `skipNext`, NOT `advanceSession()` — that rebuilds the whole
      // playQueue and restarts playback, which `topup.ts` names as the thing to avoid.
      advance: () => playback.transport("next", device),
      // The now-playing wake-up. resume.js takes a subscriber rather than importing mqttc
      // itself, which is the same seam `fetchSession`/`seek` use: the watcher stays
      // drivable without a broker, a player or Plex.
      subscribePush: RESUME_PUSH_TRIGGER
        ? (onEvent) => {
            const listener = (
              nowPlaying: NowPlaying | null,
            ): void => {
              onEvent(
                nowPlaying?.ratingKey
                  ? String(nowPlaying.ratingKey)
                  : null,
              )
            }
            mqttc.onNowPlaying(listener)
            return () => {
              mqttc.offNowPlaying(listener)
            }
          }
        : null,
    })
  }
  _publishState({ playback: result, ...SESSION.asDict() })
  // The handoff succeeded. Every earlier `return` above this line is a sitting that did NOT
  // play — a profile gate that never opened, a cancel, a Plex error — and none of them may
  // consume a window. Neither may this one yet: Plex accepting a playQueue is not evidence
  // that anybody watched a frame (2026-09-23, a client that died after the handoff). So the
  // lead is PENDING, and a later scan stamps it as of `dispatchedAt` once it sees what was
  // handed off watched (decision
  // `2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched`).
  await promote.recordHandoffLeads(
    setName,
    ledKeys,
    ledItems,
    dispatchedAt,
  )
  // The shown lineup has been handed off, so the TV's next read draws a new order. A seed a TV
  // first kept during the handoff is not this sitting's, and it stays.
  retireLineupSeed(setName, drawnSeed)
  return {
    ok: true,
    playback: result,
    set: setName,
    count: ratingKeys.length,
  }
}

export async function advanceSession(): Promise<SessionResult> {
  if (SESSION.isPreparing)
    return { error: "session is preparing" }
  if (!SESSION.queue.length)
    return { error: "no active session" }
  const sittingId = SESSION.sittingId
  const cancelled = () =>
    SESSION.sittingId !== sittingId || SESSION.isPreparing
  SESSION.cursor = Math.min(
    SESSION.cursor + 1,
    SESSION.queue.length - 1,
  )
  const rest = SESSION.queue.slice(SESSION.cursor)
  if (!rest.length) {
    _publishState({
      error: "end of queue",
      ...SESSION.asDict(),
    })
    return { error: "end of queue" }
  }
  const result = await withDevice(
    SESSION.device,
    () =>
      withCancellation(cancelled, () =>
        playback.playRatingKeys(rest, {
          setName: SESSION.set,
          offset: 0,
          userUuid: SESSION.userUuid,
          device: SESSION.device,
        }),
      ),
    true,
  )
  if (cancelled()) return { cancelled: true }
  _publishLastPlayed(lastPlayedFromItem(rest[0]))
  _publishState({ playback: result, ...SESSION.asDict() })
  return result
}

/** Why a start is turned away before it replaces anything, or `null` when it may go on. */
function startRefusal(
  title: ReturnType<typeof titleRequest>,
  setId: string | null,
  device: Device | null,
): { code: string; message: string } | null {
  if (!title)
    return setId
      ? null
      : { code: "no queue named", message: NO_QUEUE_NAMED }
  if ("error" in title)
    return { code: "title", message: title.error }
  // The Cast sidecar plays a start without a queue with the server owner's token, and nothing
  // checks the account after a cast.
  if ((device?.mode || PLAYBACK_MODE) !== "client")
    return {
      code: "title",
      message:
        "One title can only start in the Plex app, not on a Cast player, so nothing was started.",
    }
  return null
}

/** Resolve wire IDs before any device action, including the initial Plex launch. */
export function startSession(
  payload: SessionStartPayload = {},
  opts: { cancel?: CancelFlag } = {},
): Promise<SessionResult> {
  let device: Device | null = null
  if (payload.target) {
    device =
      typeof payload.target === "string"
        ? (devices.known(payload.target) as Device | null)
        : payload.target
    if (!device)
      return Promise.resolve({
        error: `unknown device '${String(payload.target)}'`,
      })
  }
  // Before anything is cancelled: a start that names no queue, and no title in place of one,
  // replaces nothing, so whatever is playing or on its way stays.
  const title = titleRequest(payload)
  const setId = title ? null : namedSet(payload.set)
  const refusal = startRefusal(title, setId, device)
  if (refusal) {
    console.log(
      `[session] start refused: ${refusal.message}`,
    )
    // The state topic is retained and holds one message, so the error must not take what is
    // there away. A start on its way owns the topic: it may be the only thing that says which
    // player a Stop should reach, so then the refusal is in the log only. A settled sitting
    // keeps its own fields beside the error: what plays is read off the topic itself, because
    // not every message on it comes from here.
    if (!SESSION.isPreparing) {
      const playback = mqttc.lastState()?.playback
      _publishState({
        ...SESSION.asDict(),
        ...(playback ? { playback } : {}),
        error: refusal.message,
      })
    }
    return Promise.resolve({ error: refusal.code })
  }
  const cancel = opts.cancel || cancelFlag()
  const previous = _activeCancel
  const preparation = ++preparationId
  SESSION.isPreparing = true
  _preparationError = undefined
  const isCurrent = (): boolean =>
    preparationId === preparation
  const isSuperseded = (): boolean =>
    !isCurrent() ||
    isCancelled(cancel) ||
    deviceOperationCancelled()
  let hasRetiredSitting = false
  const beginPlaybackChange = (): void => {
    if (hasRetiredSitting) return
    hasRetiredSitting = true
    // The TV app keeps a sitting this start replaces, and goes on reporting it as paused.
    hideNativeSitting(device?.id)
    invalidateDeviceOperations({
      isCurrentOperationKept: true,
    })
    SESSION.sittingId += 1
    resume.disarm()
    section.disarm()
    section.forgetBoundaries()
    Object.assign(SESSION, {
      device: null,
      kind: null,
      set: null,
      profile: null,
      queue: [],
      cursor: 0,
      userUuid: null,
      playQueueID: null,
      queuedTotal: 0,
      target: null,
    })
  }
  return withDevice(
    device,
    async () => {
      try {
        // Cancel the previous attempt even if it is still in a read-only preflight.
        if (previous)
          defined(
            previous.set,
            "the cancel flag's set()",
          ).call(previous)
        _activeCancel = cancel
        _activePlayer = playerOf(device)
        latestStarts.set(_activePlayer, Date.now())
        const result =
          title && "ratingKey" in title
            ? await startOneTitle(
                title,
                device,
                cancel,
                isSuperseded,
                beginPlaybackChange,
              )
            : await startSessionOnDevice(
                defined(setId, "the queue a start names"),
                { ...payload, target: device },
                cancel,
                isSuperseded,
                beginPlaybackChange,
              )
        if (isCurrent() && !("ok" in result && result.ok)) {
          _publishState({
            ...("error" in result
              ? { error: _preparationError ?? result.error }
              : {}),
            ...SESSION.asDict(),
          })
        }
        return result
      } catch (error) {
        if (!isCurrent()) return { cancelled: true }
        // A device command that a cancel cut short is not a failure to announce.
        if (isCancelled(cancel)) {
          _publishState(SESSION.asDict())
          return { cancelled: true }
        }
        throw error
      } finally {
        if (isCurrent()) SESSION.isPreparing = false
      }
    },
    true,
  )
}
