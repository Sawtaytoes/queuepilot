/**
 * A card or chooser start that plays in QueuePilot TV instead of Plex.
 *
 * Decision `2026-11-28-a-card-start-plays-in-queuepilot-tv-when-the-shield-has-it-and-plex-otherwise`.
 * The rule, in order:
 *
 *  1. **Only a named Plex queue.** `set: "auto"` reads the profile Plex is signed into, and a
 *     web "play this entry" names an entry the TV's start does not take, so both stay on Plex.
 *     QueuePilot TV plays Plex-provider queues only. A queue that powers the room off when done
 *     or picks an audio language stays on Plex, which does both. So does a start to a Cast
 *     receiver, which can be another TV than the Shield ADB reaches.
 *  2. **Only on a Shield whose QueuePilot TV build accepts a remote start.** Asked of Android
 *     itself (`cmd package resolve-activity` for the start action), so an older build that would
 *     only open its Home screen is never sent one. The action must resolve to the app's
 *     `TicketedRemoteStart` entry, which only the ADB shell and the system may start. Builds with that
 *     entry also mark their Plex requests (`profiles.TV_APP_REQUEST_MARK`).
 *  3. **Only when the TV would play it, as the card asks.** The answer is the native API's own
 *     `authorizeQueue()`, so routing can never disagree with what the TV is then allowed to do.
 *     QueuePilot TV plays every queue as the queue's OWN profile. A card that names another
 *     profile for a queue with no `requires_profile` asks Plex to play it as that profile, and
 *     the TV cannot, so Plex keeps it. History lands where the card says either way.
 *
 * The server sends the queue id and a one-time ticket, and nothing else. The ticket grants
 * nothing: it only tells this server that the TV's session is the start it sent. The TV app
 * starts its own native session with its own household-device token, and a queue locked on the TV still asks for the PIN on
 * the screen. A remote start cannot do anything a person with the remote cannot.
 */

import { randomUUID } from "node:crypto"
import * as adb from "./adb.js"
import { pauseAdbLock, withAdbLock } from "./adbLock.js"
import { adbTarget, scopedDevice } from "./deviceScope.js"
import {
  ADB_ENABLED,
  PLAYBACK_MODE,
  TV_APP_START,
} from "./env.js"
import {
  authorizeQueue,
  profileKeyOf,
} from "./nativeAccess.js"
import {
  endNativeSitting,
  type NativeSittingRef,
  showNativeStart,
} from "./nativeNowPlaying.js"
import type * as plex from "./plex.js"
import { providerIdForSet } from "./providers/blocks.js"
import { providerFor } from "./providers/index.js"
import type { Device, RoutingSetCfg } from "./types.js"

export const TV_APP_PACKAGE = adb.TV_APP_PACKAGE
export const TV_APP_START_ACTION =
  "dev.queuepilot.player.action.START_QUEUE"
export const TV_APP_QUEUE_EXTRA =
  "dev.queuepilot.player.extra.QUEUE_ID"
/** The activity-alias that holds the start action. It requires `android.permission.DUMP`. */
export const TV_APP_START_ENTRY =
  "dev.queuepilot.player.TicketedRemoteStart"

/**
 * The only ids sent over `adb shell`, which joins its arguments into one remote shell line.
 * Every registry id is letters, digits and underscores today; anything else stays on Plex
 * rather than being quoted.
 */
const SAFE_QUEUE_ID = /^[A-Za-z0-9_-]{1,128}$/
/** The one-time ticket that goes with each start. The TV sends it back to its own server. */
export const TV_APP_TICKET_EXTRA =
  "dev.queuepilot.player.extra.START_TICKET"
/**
 * The category a build declares on its start action when it sends the ticket back to
 * `POST /api/native/remote-starts`. The capability check asks for it, so a build that would drop
 * the ticket is never sent a start.
 */
export const TV_APP_TICKET_CATEGORY =
  "dev.queuepilot.player.category.START_TICKET"

/**
 * Start tickets this server sent, by ticket, each for one queue. The TV app posts the ticket with
 * the native session it creates for the start, and only the server that sent it accepts it. A
 * TV connected to another QueuePilot server, which may have a queue with the same id, is then
 * refused there instead of playing that server's queue. Ten minutes leaves time for the TV PIN.
 * In memory: a restart drops pending starts, and the TV then says the start was not accepted.
 */
const START_TICKET_MS = 10 * 60 * 1000
const startTickets = new Map<
  string,
  {
    setName: string
    // The registry id of the player the start goes to (null: the default one), and when it was
    // sent: what the web app's Now playing bar shows the start as.
    playerId: string | null
    issuedAt: number
    expiresAt: number
    // A request holds it now.
    isClaimed: boolean
    // The TV has posted it at least once, so the start reached the app (a refusal such as the
    // TV PIN's 423 returns the ticket for the retry, and the start is still the TV's).
    hasReachedTv: boolean
    // Whether a newer start replaced this one: a ticket the TV has not posted is then refused.
    isSuperseded: () => boolean
    // Whether Stop was pressed for this start's Shield: the ticket is then refused always.
    isStopped: () => boolean
    // The identity of the profile routing approved (`nativeAccess.profileKey`; null: not bound).
    // A plan for another profile is not handed over: the queue was rebound after the card's
    // profile check, or another account took the profile's title.
    profileKey: string | null
  }
>()

export function issueStartTicket(
  setName: string,
  isSuperseded: () => boolean = () => false,
  isStopped: () => boolean = () => false,
  profileKey: string | null = null,
): string {
  const now = Date.now()
  // A claimed ticket's request is still being answered: it was claimed in time, so it ends with
  // that request (used, or returned and then expired), not with another start's cleanup.
  for (const [ticket, pending] of startTickets)
    if (pending.expiresAt <= now && !pending.isClaimed)
      startTickets.delete(ticket)
  const ticket = randomUUID()
  startTickets.set(ticket, {
    setName,
    playerId: scopedDevice()?.id ?? null,
    issuedAt: now,
    expiresAt: now + START_TICKET_MS,
    isClaimed: false,
    hasReachedTv: false,
    isSuperseded,
    isStopped,
    profileKey,
  })
  return ticket
}

/**
 * The web app's Stop and Power Off, by the Shield they reach (its ADB endpoint): the sequence number
 * of the last press. A start that began before a press on its own Shield is stopped, from the
 * routing check on: it sends no intent, and the server refuses its ticket from then on, also
 * one the TV already posted (a PIN retry) or one whose session is being made.
 */
let stopSequence = 0
const lastStops = new Map<string, number>()
// One Shield per ADB endpoint: two TVs can sit behind one host on separate ports.
const shieldOf = (target: string): string =>
  target.includes(":") ? target : `${target}:5555`

/** A mark taken when a start begins; a later Stop on the start's Shield stops it. */
export function stopMark(): number {
  return stopSequence
}

/** The sequence number of the last Stop or Power Off that named no player. */
let lastStopOfEvery = 0

/**
 * Stops the starts on the Shield a web-app Stop or Power Off for `device` reaches. Called in that
 * device's scope. A command for a Cast receiver or another player stops nothing here. A command
 * that names no player stops every start on its way: it is for the sitting being started,
 * wherever that goes, and the state it would read the player from can still name the last
 * sitting's player.
 */
export function stopPendingStarts(
  device: Device | null,
  { isEveryStart = false }: { isEveryStart?: boolean } = {},
): void {
  if (isEveryStart) {
    lastStopOfEvery = ++stopSequence
    return
  }
  const target = adb.tvAppPlayerTarget(device)
  if (target)
    lastStops.set(shieldOf(target), ++stopSequence)
}

function isStoppedSince(
  target: string | null,
  mark: number,
): boolean {
  return (
    lastStopOfEvery > mark ||
    (target != null &&
      (lastStops.get(shieldOf(target)) ?? 0) > mark)
  )
}

/** The start behind `ticket`, as the Now playing bar names it, or null once the ticket is gone. */
export function startOfTicket(
  ticket: string,
): (NativeSittingRef & { expiresAt: number }) | null {
  const pending = startTickets.get(ticket)
  return pending
    ? {
        playerId: pending.playerId,
        setId: pending.setName,
        startedAt: pending.issuedAt,
        expiresAt: pending.expiresAt,
      }
    : null
}

/** Whether this server sent `ticket` for `setName`, and it has not expired or been used. */
export function hasStartTicket(
  ticket: string,
  setName: string,
): boolean {
  const pending = startTickets.get(ticket)
  return (
    pending?.setName === setName &&
    pending.expiresAt > Date.now()
  )
}

/**
 * Holds a valid ticket for one session request. False when this server did not send it, it is
 * for another queue, it expired, another request holds it, or a newer start replaced its start
 * before the TV first posted it (so a slow launch never plays it).
 */
export function claimStartTicket(
  ticket: string,
  setName: string,
): boolean {
  const pending = startTickets.get(ticket)
  if (
    !pending ||
    pending.isClaimed ||
    !hasStartTicket(ticket, setName)
  )
    return false
  // Kept, not deleted: the start's own poll withdraws it, and a missing ticket there means the
  // TV took it.
  if (
    pending.isStopped() ||
    (!pending.hasReachedTv && pending.isSuperseded())
  )
    return false
  pending.isClaimed = true
  pending.hasReachedTv = true
  return true
}

/** Returns a claimed ticket after a refusal, such as the TV PIN's 423, so the retry may use it. */
export function releaseStartTicket(ticket: string): void {
  const pending = startTickets.get(ticket)
  if (pending) pending.isClaimed = false
}

/**
 * Uses a ticket up: the native plan's last check, right before its session is written, calls this
 * through the route's `withhold`, so the intent cannot start a second one. Returns
 * why the session must not be handed to the TV, or null: Stop was pressed for its Shield
 * meanwhile, or the queue now plays as another profile than the one routing approved.
 */
export function takeStartTicket(
  ticket: string,
  planProfileKey: string | null = null,
): string | null {
  const refusal = startTicketRefusal(ticket, planProfileKey)
  startTickets.delete(ticket)
  return refusal
}

/**
 * Why a session for `ticket`, playing as the profile `planProfileKey` names, must not be made or handed to the TV, or
 * null. Asked again after the queue's access is read, after the draw, and before the session is
 * written (`nativeTv.planForQueue`), so a withheld start writes no session.
 */
export function startTicketRefusal(
  ticket: string,
  planProfileKey: string | null,
): string | null {
  const pending = startTickets.get(ticket)
  if (!pending || pending.isStopped())
    return "This start was stopped from the QueuePilot web app."
  if (
    pending.profileKey != null &&
    planProfileKey !== pending.profileKey
  )
    return "This queue now plays as another profile. Start it again."
  return null
}

/**
 * Whether the TV can still play the start behind `ticket`: it was not used, withdrawn, or stopped.
 * A start the TV holds, such as one that asks for the TV PIN, outlives the start that replaced it.
 */
export function isStartTicketLive(ticket: string): boolean {
  const pending = startTickets.get(ticket)
  return pending != null && !pending.isStopped()
}

/**
 * Withdraws `ticket` unless the TV has posted or used it, and says whether it did. A start the
 * caller hears failed can then never play later; one the TV already took goes on, including one
 * waiting for the TV PIN.
 */
export function withdrawStartTicket(
  ticket: string,
): boolean {
  const pending = startTickets.get(ticket)
  if (!pending || pending.hasReachedTv) return false
  startTickets.delete(ticket)
  return true
}

export type TvAppRoute =
  | {
      app: "queuepilot-tv"
      playsAs: string
      // The identity of the profile the native API approved (`nativeAccess.profileKey`); the
      // ticket is bound to it.
      profileKey: string
    }
  | { app: "plex"; reason: string }

export interface TvAppStartRequest {
  setName: string
  cfg: RoutingSetCfg
  isAuto: boolean
  only: string | null
  cardProfile: string | null
  /** The player the start goes to (null: the default one). */
  target: Device | null
}

const plexRoute = (reason: string): TvAppRoute => ({
  app: "plex",
  reason,
})

/**
 * A queue setting only the Plex path carries out, or null. Asked when the start is routed and
 * again when the TV's session is made, in case the queue changed while the TV asked for its PIN.
 */
export function plexOnlySetting(
  cfg: Pick<
    RoutingSetCfg,
    "power_off_when_done" | "audio_language"
  >,
): string | null {
  // Its end is announced from the Plex sitting (finished.ts), which a QueuePilot TV start has not.
  if (cfg.power_off_when_done)
    return "the queue powers the room off when done, which only the Plex path announces"
  // The Plex path selects the queue's audio stream before it plays; QueuePilot TV does not yet.
  if (cfg.audio_language)
    return "the queue picks an audio language, which only the Plex path applies"
  return null
}

/** Rule 1: a start QueuePilot TV can take at all, before anything is read. Null when it can. */
export function queueRefusal(
  request: TvAppStartRequest,
): string | null {
  if (request.isAuto)
    return "set auto reads the profile Plex is signed into"
  if (request.only)
    return "a single-entry start plays in Plex"
  const plexOnly = plexOnlySetting(request.cfg)
  if (plexOnly) return plexOnly
  // A Cast start goes to a receiver that can be another TV than the Shield ADB reaches.
  if ((request.target?.mode || PLAYBACK_MODE) !== "client")
    return "the start goes to a Cast receiver, and QueuePilot TV starts only on a Plex client player"
  if (!SAFE_QUEUE_ID.test(request.setName))
    return "the queue id has characters a remote start does not send"
  let kind: string | undefined
  try {
    // The provider's KIND, as `authorizeQueue` asks it: a custom id can still be a Plex server.
    kind = providerFor(
      providerIdForSet({ ...request.cfg }),
    ).kind
  } catch {
    // A queue that mixes providers has no single handoff; Plex's path states why.
    kind = undefined
  }
  if (kind !== "plex")
    return "QueuePilot TV plays Plex queues only"
  return null
}

/**
 * Rule 3's card half: the card's profile, when it names one, is the profile the queue plays as,
 * by its title or (for the owner) its username.
 */
export function profileRoute(
  playsAs: plex.HomeUser,
  cardProfile: string | null,
  // Its identity (`nativeAccess.profileKeyOf`), which the ticket is bound to.
  profileKey: string,
): TvAppRoute {
  const name = playsAs.name || playsAs.username || ""
  if (
    cardProfile &&
    ![playsAs.name, playsAs.username].includes(cardProfile)
  )
    return plexRoute(
      `the card asks for '${cardProfile}', and QueuePilot TV plays this queue as '${name}'`,
    )
  return {
    app: "queuepilot-tv",
    playsAs: name,
    profileKey,
  }
}

/**
 * Rule 2: does the target Shield have a QueuePilot TV build that takes a remote start?
 * One `cmd package` read, about 300 ms. False whenever ADB cannot answer.
 */
export async function tvAppAcceptsRemoteStart(): Promise<boolean> {
  if (!ADB_ENABLED || !adbTarget()) return false
  const out = await withAdbLock(async () =>
    (await adb.connect())
      ? adb.run([
          "shell",
          "cmd",
          "package",
          "resolve-activity",
          "--brief",
          "-a",
          TV_APP_START_ACTION,
          "-c",
          "android.intent.category.DEFAULT",
          "-c",
          TV_APP_TICKET_CATEGORY,
          "-p",
          TV_APP_PACKAGE,
        ])
      : null,
  )
  // An earlier preview declared the action on MainActivity and sent unmarked Plex requests, so
  // only this entry counts.
  return (
    out
      ?.split(/\s+/)
      .includes(
        `${TV_APP_PACKAGE}/${TV_APP_START_ENTRY}`,
      ) === true
  )
}

/** The whole routing decision for one start, cheapest check first. */
export async function routeStart(
  request: TvAppStartRequest,
): Promise<TvAppRoute> {
  if (!TV_APP_START) return plexRoute("TV_APP_START is off")
  const refusal = queueRefusal(request)
  if (refusal) return plexRoute(refusal)
  if (!(await tvAppAcceptsRemoteStart()))
    return plexRoute(
      "the Shield has no QueuePilot TV build that takes a remote start",
    )
  let access: {
    profile: plex.HomeUser
  }
  try {
    // No device: the TV's own PIN check happens when the TV starts the queue. Everything else
    // the TV would be refused for is refused here first, and that start stays on Plex.
    access = await authorizeQueue(request.setName, null)
  } catch (error) {
    return plexRoute(
      `QueuePilot TV could not play it (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  return profileRoute(
    access.profile,
    request.cardProfile,
    profileKeyOf(access.profile),
  )
}

// Releases the device's adb lock while it waits, so a Stop's key press is not held up by it.
const sleep = (ms: number): Promise<void> =>
  pauseAdbLock(ms)

/**
 * Wake the Shield and send the start intent. Resolves once QueuePilot TV is in front.
 *
 * CLEAR_TOP with SINGLE_TOP hands the intent to the running activity (`onNewIntent`) instead of
 * stacking a second one, so a queue already playing in the app is replaced the same way a
 * person starting another queue replaces it. Notify the caller immediately before sending
 * the intent, when it can no longer assume the previous sitting will continue.
 */
export async function startInTvApp(
  setName: string,
  isCancelled: () => boolean = () => false,
  // `stopMark()` when the start began, before its routing check.
  startMark: number = stopSequence,
  // The profile routing approved (`TvAppRoute.profileKey`); the ticket is bound to it.
  profileKey: string | null = null,
  onPlaybackChange?: () => void,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result shape used across adb.ts
): Promise<{ ok: boolean; error?: string }> {
  if (!SAFE_QUEUE_ID.test(setName))
    return {
      ok: false,
      error: "the queue id cannot be sent",
    }
  // One device operation: its reads and the wake and start they guard stay together, and only
  // its pauses let other adb work on this Shield run (adbLock.ts).
  return withAdbLock(() =>
    startInTvAppLocked(
      setName,
      isCancelled,
      startMark,
      profileKey,
      onPlaybackChange,
    ),
  )
}

async function startInTvAppLocked(
  setName: string,
  isCancelled: () => boolean,
  startMark: number,
  profileKey: string | null,
  onPlaybackChange: (() => void) | undefined,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result shape used across adb.ts
): Promise<{ ok: boolean; error?: string }> {
  const target = adbTarget()
  const isStopped = (): boolean =>
    isStoppedSince(target, startMark)
  const isCancelledOrStopped = (): boolean =>
    isCancelled() || isStopped()
  const stoppedResult = () => ({
    ok: false,
    error: isStopped()
      ? "the start was stopped"
      : "the start was cancelled",
  })
  // Stopped during the routing check (a Power Off among them): the Shield is not woken.
  if (isCancelledOrStopped()) return stoppedResult()
  if (!(await adb.connect()))
    return {
      ok: false,
      error: `cannot reach ${adbTarget()} over adb`,
    }
  // Each read no longer stops the server, so a Stop, a Power Off, or a newer start can arrive
  // while it runs. None of them may wake the Shield.
  if (isCancelledOrStopped()) return stoppedResult()
  const isAwake = await adb.isAwake()
  if (isCancelledOrStopped()) return stoppedResult()
  if (isAwake !== true) {
    await adb.press("KEYCODE_WAKEUP")
    await sleep(1000)
  }
  // A start replaced, cancelled, or stopped during the wake must not open the queue on the TV.
  if (isCancelledOrStopped()) return stoppedResult()
  const ticket = issueStartTicket(
    setName,
    isCancelled,
    isStopped,
    profileKey,
  )
  const command = (shownTicket: string) => [
    "shell",
    "am",
    "start",
    "-a",
    TV_APP_START_ACTION,
    "-c",
    "android.intent.category.DEFAULT",
    "-c",
    TV_APP_TICKET_CATEGORY,
    // The entry the capability check found, by name. `-p` would resolve the action again, and a
    // build installed while the Shield woke could answer with another activity.
    "-n",
    `${TV_APP_PACKAGE}/${TV_APP_START_ENTRY}`,
    "--es",
    TV_APP_QUEUE_EXTRA,
    setName,
    "--es",
    TV_APP_TICKET_EXTRA,
    shownTicket,
    "--activity-clear-top",
    "--activity-single-top",
  ]
  // A failed command is logged; the ticket stays usable for ten minutes, so the log never shows it.
  onPlaybackChange?.()
  // The web app shows the start, with its Stop, from here: the TV can ask for the TV PIN before
  // it is seen in front. A start that fails takes itself out of the bar again, unless the TV still
  // holds it.
  const start = startOfTicket(ticket)
  if (start) showNativeStart(start)
  const result = await sendStart(ticket, command, {
    isStopped,
    isCancelledOrStopped,
    stoppedResult,
  })
  if (!result.ok && start && !isStartTicketLive(ticket))
    endNativeSitting(start)
  return result
}

/** Sends the intent and waits until QueuePilot TV is in front, or the start ends another way. */
async function sendStart(
  ticket: string,
  command: (shownTicket: string) => string[],
  {
    isStopped,
    isCancelledOrStopped,
    stoppedResult,
  }: {
    isStopped: () => boolean
    isCancelledOrStopped: () => boolean
    // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result shape used across adb.ts
    stoppedResult: () => { ok: boolean; error: string }
  },
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result shape used across adb.ts
): Promise<{ ok: boolean; error?: string }> {
  const out = await adb.run(
    command(ticket),
    null,
    command("<ticket>"),
  )
  if (out == null || /Error:|Exception/.test(out)) {
    takeStartTicket(ticket)
    return {
      ok: false,
      error: "QueuePilot TV did not accept the start",
    }
  }
  const deadline = Date.now() + 5000
  for (
    let left = deadline - Date.now();
    left > 0;
    left = deadline - Date.now()
  ) {
    // A newer start replaced this one (its ticket is refused unless the TV posted it), or Stop
    // was pressed (its ticket is refused, and a session being made is not handed over).
    if (isCancelledOrStopped()) {
      withdrawStartTicket(ticket)
      return stoppedResult()
    }
    // Each read and each pause is bounded by the time left, and a read that answers after the
    // deadline does not count, so a start the caller hears failed is one whose ticket was
    // withdrawn.
    const front = await adb.foregroundActivity(left / 1000)
    // The read no longer stops the server, so a Stop or a newer start can arrive while it is
    // in flight. That one is refused like any other stop seen before the start reports.
    if (isCancelledOrStopped()) {
      withdrawStartTicket(ticket)
      return stoppedResult()
    }
    if (
      Date.now() < deadline &&
      (front || "").startsWith(`${TV_APP_PACKAGE}/`)
    )
      return { ok: true }
    const pause = Math.min(250, deadline - Date.now())
    if (pause > 0) await sleep(pause)
  }
  // Stopped during the last pause: refused, though the TV may have posted the ticket.
  if (isStopped()) {
    withdrawStartTicket(ticket)
    return stoppedResult()
  }
  // A slow launch could still post the ticket after the caller heard the start failed, so a
  // ticket the TV has not taken is withdrawn. One it already took means the start went through.
  if (!withdrawStartTicket(ticket)) return { ok: true }
  return {
    ok: false,
    error: "QueuePilot TV did not come to the front",
  }
}
