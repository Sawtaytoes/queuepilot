import * as adb from "./adb.js"
import { defined } from "./defined.js"
import {
  deviceOperationCancelled,
  invalidateDeviceOperations,
  withCancellation,
  withDevice,
} from "./deviceScope.js"
import * as devices from "./devices.js"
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
  RESUME_ON_ADVANCE,
  RESUME_PUSH_TRIGGER,
} from "./env.js"
import { errMessage, isCancelled } from "./errors.js"
import * as finished from "./finished.js"
import { isAutoRewatch, wireKindForSet } from "./kind.js"
import * as mqttc from "./mqttc.js"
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
      set: string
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

/** Whether this start has yet to send a command that can change playback. */
interface PlaybackBoundary {
  isBeforePlayback: boolean
}

/** Best-effort: bring Plex forward over ADB. Never force-stops; see `ensurePlexOpen`. */
async function openPlex(
  playbackBoundary: PlaybackBoundary,
): Promise<void> {
  if (!ADB_ENABLED) return
  // The call can replace the app on screen. A failure after this is not a
  // verified pre-playback failure, even when Plex does not come forward.
  playbackBoundary.isBeforePlayback = false
  try {
    await adb.ensurePlexOpen()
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
  playbackBoundary: PlaybackBoundary,
): Promise<SessionResult> {
  const label = cfg.label || setName
  console.log(
    `[session] ${setName}: starting in QueuePilot TV as '${playsAs}'`,
  )
  // Published before the dispatch: a Stop with no target during the wake or the foreground
  // wait resolves to this player, not the one the last sitting played on.
  SESSION.device = target
  _publishState({
    awaiting: "queuepilot-tv",
    ...SESSION.asDict(),
  })
  let started: tvAppStart.TvAppStartResult
  try {
    started = await tvAppStart.startInTvApp(
      setName,
      isSuperseded,
      stopMark,
      profileKey,
    )
  } catch (error) {
    // A throw is not a verified pre-playback return. The intent may already
    // have been sent, so the sitting on screen is not put back.
    playbackBoundary.isBeforePlayback = false
    throw error
  }
  if (started.isBeforePlayback !== true)
    playbackBoundary.isBeforePlayback = false
  if (isSuperseded()) return { cancelled: true }
  if (!started.ok) {
    _publishState({
      error: `'${label}' could not start in QueuePilot TV: ${started.error}`,
      ...SESSION.asDict(),
    })
    return { error: "queuepilot tv start" }
  }
  resume.disarm()
  section.disarm()
  section.forgetBoundaries()
  Object.assign(SESSION, {
    // Kept: the state names the player, so the web app's controls and a power-off reach the
    // TV that plays the queue, also when it is not the default one.
    device: target,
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
  const playback: HandoffResult = {
    isDispatched: true,
    app: "queuepilot-tv",
    queue: setName,
  }
  _publishState({ playback, ...SESSION.asDict() })
  return { ok: true, playback, set: setName, count: 0 }
}

/**
 * Start a session from an MQTT/API payload.
 */
async function startSessionOnDevice(
  payload: SessionStartPayload = {},
  opts: { cancel?: CancelFlag } = {},
  playbackBoundary: PlaybackBoundary,
): Promise<SessionResult> {
  // `defined` rather than `.set?.()`: a flag without `set` is a caller error and threw here
  // before, and swallowing it would leave the previous start running.
  if (_activeCancel)
    defined(
      _activeCancel.set,
      "the cancel flag's set()",
    ).call(_activeCancel)
  const cancel = opts.cancel || cancelFlag()
  _activeCancel = cancel
  const isSuperseded = (): boolean =>
    isCancelled(cancel) || deviceOperationCancelled()

  if (isSuperseded()) return { cancelled: true }
  let setName: string | null = payload.set || "auto"
  const cardProfile = payload.profile || null
  // "Play THIS entry" — an entry key from the web grid's per-tile ▶, narrowing the lineup to
  // one member of a curated queue/channel. Everything else about the start is unchanged: the
  // same profile gate, the same device, the same resume/mark-done bookkeeping. A physical
  // card never sends it; it only ever arrives from the UI.
  const only = payload.only ? String(payload.only) : null
  const isAuto =
    setName === "auto" || setName === "" || setName == null
  const isRewatchWanted = isAutoRewatch({
    kind: payload.kind,
    behavior: payload.behavior,
    mode: payload.mode,
  })
  let profileTitle: string | null = null
  let detectedProfile: string | null = null
  // Plex comes forward before anything else on the auto path, which reads its signed-in
  // profile. A named queue decides its app first (below): it may play in QueuePilot TV.
  if (isAuto) {
    await openPlex(playbackBoundary)
    if (isSuperseded()) return { cancelled: true }
  }

  // NOTE (found, not fixed): `loadSets()` returns null for "keep the current sets" — the file
  // was absent, unreadable or empty — and this function has never handled that; it reads
  // `reg.sets` straight away and throws. `defined` keeps that throw rather than inventing
  // an error path that mqttd would then publish differently.
  // Read here only on the auto path, after Plex came forward, as before. A named start reads it
  // below, where a read that fails sends it the Plex way.
  const reg = isAuto ? routing.loadSets() : null

  if (isAuto) {
    _publishState({
      awaiting: "profile",
      ...SESSION.asDict(),
    })
    const active = await playback.currentAccount({
      device:
        typeof payload.target === "object"
          ? payload.target
          : null,
      timeoutMs: 1_000,
    })
    const title =
      active?.title ??
      (await profiles.waitForProfile({
        cancel,
        match: null,
      }))
    if (isCancelled(cancel)) return { cancelled: true }
    if (!title) {
      _publishState({
        error:
          "no profile is signed in on the Shield. Open Plex and pick one.",
        ...SESSION.asDict(),
      })
      return { error: "no profile" }
    }
    profileTitle = detectedProfile = title
    setName =
      routing.channelFor(
        payload.kind,
        title,
        defined(reg, "the sets registry"),
        isRewatchWanted,
      ) || profiles.setForProfile(title)
    if (!setName) {
      _publishState({
        error: `profile '${title}' has no set mapped`,
        ...SESSION.asDict(),
      })
      return { error: "no set" }
    }
    console.log(
      `[session] '${title}' + auto(rewatch=${isRewatchWanted}) -> set '${setName}'`,
    )
  } else {
    profileTitle = cardProfile
  }

  const queueName = setName
  // The queue's settings, its availability, and the profile it requires. Read again after Plex
  // comes forward on a named start that plays in Plex, since that waits on the Shield.
  const readQueue = (
    registry: typeof reg,
  ):
    | { cfg: RoutingSetCfg; required: string | null }
    | { refused: SessionResult; message: string } => {
    const cfg = defined(registry, "the sets registry").sets[
      queueName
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
          ? `set '${queueName}' is out of season — it returns ${returns}`
          : `set '${queueName}' not enabled`,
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
      cardProfile !== required &&
      !isAuto
    ) {
      return {
        message: `card asks for profile '${cardProfile}' but set '${cfg.label || queueName}' requires '${required}'`,
        refused: { error: "profile mismatch" },
      }
    }
    if (!required && !isAuto) required = cardProfile
    return { cfg, required }
  }
  // A named start reads the registry here to choose its app, before Plex comes forward. A
  // registry absent, unreadable, or malformed now goes the Plex way, as on main: Plex comes
  // forward, and the read after that decides, its errors included.
  const firstRead = isAuto
    ? null
    : (() => {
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
  let queue: ReturnType<typeof readQueue>

  if (isAuto) queue = readQueue(reg)
  else {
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
        isAuto,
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
          playbackBoundary,
        )
      console.log(
        `[session] ${setName}: playing in Plex (${route.reason})`,
      )
    }
    await openPlex(playbackBoundary)
    if (isSuperseded()) return { cancelled: true }
    // The queue as saved now: it may have been disabled, enabled, or given another profile
    // while the Shield woke.
    queue = readQueue(routing.loadSets())
  }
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
  } else if (required && detectedProfile !== required) {
    _publishState({
      awaiting: `profile:${required}`,
      ...SESSION.asDict(),
    })
    // Best-effort ADB switch in background + log wait
    const switchP = ADB_ENABLED
      ? adb
          .switchTo(required, cancel, null)
          .catch((error: unknown) => [
            false,
            errMessage(error),
          ])
      : Promise.resolve([false, "ADB off"])
    const title = await profiles.waitForProfile({
      cancel,
      match: required,
    })
    if (isCancelled(cancel)) return { cancelled: true }
    if (!title) {
      const [, why] = await switchP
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
    profileTitle = detectedProfile = title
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
  SESSION.device =
    typeof payload.target === "object"
      ? (payload.target ?? null)
      : null
  SESSION.kind = kind
  SESSION.set = setName
  SESSION.profile = profileTitle
  SESSION.cursor = 0
  SESSION.userUuid = binding.user_uuid || null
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

  if (isSuperseded()) return { cancelled: true }
  const res = await provider.buckets({
    setName,
    cfg,
    binding,
    token: tok,
    kind,
    lastMovieRk: SESSION.lastMovieRk,
    only,
  })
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
    SESSION.lastMovieRk = (
      playItems[0] as Partial<PlexPlayItem>
    ).ratingKey as unknown as string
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
              SESSION.userUuid,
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
  SESSION.queue = playItems.map((item) => {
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

  // A scan STARTS a sitting, so the running total restarts with it — a top-up adds to this,
  // and a finite playback length is met when it reaches the target.
  SESSION.queuedTotal = SESSION.queue.length
  SESSION.target = playbackLength(cfg)

  const ratingKeys = SESSION.queue.map(
    (queueItem) => queueItem.ratingKey,
  )
  // LATENT BUG (types.ts `SessionStartPayload.target`): this is EITHER a resolved device (the
  // MQTT path, where mqttd.js swapped the id for the announced entry) OR a bare registry-id
  // string (any caller that skips mqttd), and playback/driver read `.uri`/`.mode`/`.name` off
  // it either way. The union is the honest type; resolving it here would be the fix, and the
  // fix is a behaviour change.
  const device: string | Device | null =
    payload.target || null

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

  // Arm resume-on-advance for THIS lineup before playing: playMedia resumes only the head, so
  // every other episode needs a seek once the player reaches it. Re-arming replaces any plan
  // left over from the previous scan.
  //
  // Two plans, ONE watcher (see `section.ts`). The section plan is keyed by playQueue INDEX
  // because one queue can hold the same file twice; the resume plan stays keyed by ratingKey,
  // which is all an inferred marker has ever needed.
  //
  // `ResumeCandidate` is an index-signature shape, which an interface is never implicitly
  // assignable to — the cast is that rule. `device` is the `SessionStartPayload.target` union
  // noted above: resume/playback/driver all read `.uri`/`.mode`/`.name` off it, and a string
  // id reaching them is the latent bug, not something to normalise here.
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
      client = await playback.findClient(
        device as Device | null,
      )
    } catch {
      client = null
    }
  }
  if (isSuperseded()) return { cancelled: true }
  resume.arm({
    plan,
    device: device as Device | null,
    setName,
    client,
  })
  section.arm({ plan: sections, setName })
  section.forgetBoundaries() // a new sitting never inherits the last one's stop-and-advance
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
          device: device as Device | null,
          client,
          playQueueID: SESSION.playQueueID,
          userUuid: SESSION.userUuid,
        }),
      seek: (ms: number) =>
        playback.seekTo(ms, {
          device: device as Device | null,
          client,
          setName,
          userUuid: SESSION.userUuid,
          playQueueID: SESSION.playQueueID,
        }),
      // WHICH OCCURRENCE is playing. Read lazily off the session because the playQueue does
      // not exist yet — `handoff()` below is what creates it — and called by the watcher only
      // when two pending windows name the same file, which is the only case it can settle.
      fetchPlace: async () => {
        const pqId = SESSION.playQueueID
        if (pqId == null) return null
        const live = await playback.readPlayQueue(pqId, {
          token: tok,
        })
        return live
          ? {
              index: live.selectedOffset,
              ratingKeys: live.ratingKeys,
            }
          : null
      },
      // The stop-at. Companion `skipNext`, NOT `advanceSession()` — that rebuilds the whole
      // playQueue and restarts playback, which `topup.ts` names as the thing to avoid.
      advance: () =>
        playback.transport("next", device as Device | null),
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
  } else {
    resume.disarm()
    section.disarm()
  }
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
  // eslint-disable-next-line @typescript-eslint/naming-convention -- one arm of a result whose other arm is the MQTT `playback` payload
  let result: HandoffResult & { cancelled?: boolean }
  // The moment of DISPATCH, taken before the handoff rather than when it returns, so a
  // pending lead that a later scan settles is stamped as of the dispatch it names.
  const dispatchedAt = new Date()
  if (PLAYBACK_FSM) {
    result = await provider.handoff(artifact, {
      isFsmUsed: true,
      requiredProfile: required,
      device: device as Device | null,
      cancel,
      setLabel,
    })
  } else {
    // Legacy: join ADB switch then play
    if (required && ADB_ENABLED) {
      try {
        await adb.switchTo(required, cancel, null)
      } catch (error) {
        console.log(
          `[session] adb switch: ${errMessage(error)}`,
        )
      }
    }
    if (isCancelled(cancel)) return { cancelled: true }
    result = await provider.handoff(artifact, {
      isFsmUsed: false,
      device: device as Device | null,
    })
  }

  if (isSuperseded()) return { cancelled: true }
  if (result?.cancelled) return result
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
  SESSION.playQueueID =
    (result as { playQueueID?: number | string | null })
      .playQueueID ?? null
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
  if (isSuperseded()) return { cancelled: true }
  _publishState({ playback: result, ...SESSION.asDict() })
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
  invalidateDeviceOperations()
  resume.stopWatch()
  const sittingId = ++SESSION.sittingId
  SESSION.isPreparing = true
  _preparationError = undefined
  // The sitting already published. Taken before this start changes it.
  const keptSitting = {
    device: SESSION.device,
    kind: SESSION.kind,
    set: SESSION.set,
    profile: SESSION.profile,
    queue: SESSION.queue.slice(),
    cursor: SESSION.cursor,
    userUuid: SESSION.userUuid,
    playQueueID: SESSION.playQueueID,
    queuedTotal: SESSION.queuedTotal,
    target: SESSION.target,
  }
  // Stays true until Plex is brought forward or the TV start intent is sent.
  // A wakeup key and the read-only routing checks do not clear it.
  const playbackBoundary: PlaybackBoundary = {
    isBeforePlayback: true,
  }
  const settleFailedPreparation = (): void => {
    if (SESSION.sittingId !== sittingId) return
    if (playbackBoundary.isBeforePlayback) {
      Object.assign(SESSION, keptSitting)
      return
    }
    resume.disarm()
    section.disarm()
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
        const result = await startSessionOnDevice(
          { ...payload, target: device },
          opts,
          playbackBoundary,
        )
        if (
          SESSION.sittingId === sittingId &&
          !("ok" in result && result.ok)
        ) {
          settleFailedPreparation()
          _publishState({
            ...("error" in result
              ? { error: _preparationError ?? result.error }
              : {}),
            ...SESSION.asDict(),
          })
        }
        return result
      } catch (error) {
        settleFailedPreparation()
        throw error
      } finally {
        if (SESSION.sittingId === sittingId)
          SESSION.isPreparing = false
      }
    },
    true,
  )
}
