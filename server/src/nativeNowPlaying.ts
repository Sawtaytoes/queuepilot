/**
 * What the web app's Now playing bar shows for a sitting in QueuePilot TV.
 *
 * Decision `2026-12-22-the-now-playing-bar-shows-a-queuepilot-tv-sitting`. The Plex session feed
 * never names such a sitting, so its own playback events (`nativeTv.nativeEvent`) say what is on
 * the TV, one sitting per player. This is display state only, in memory: nothing here reaches
 * `mqttc`'s now-playing listeners, whose job is to write watched state from a PLEX sitting.
 *
 * The TV sends an event every 10 seconds while it has a player, playing or not, and it keeps
 * sending "paused" while the app waits behind Home. So silence alone never ends a sitting that
 * somebody left, and each rule below hides one the bar must not keep.
 */
import type { NowPlaying } from "./types.js"

/** A TV that sends nothing for this long (six missed reports) is no longer shown. */
export const EVENT_SILENCE_MS = 60_000
/** How long a sitting that does not play, paused or still loading, stays in the bar. */
export const NOT_PLAYING_SHOWN_MS = 30 * 60_000
/** A "playing" sent just before a Stop can arrive after it. It does not bring the bar back. */
export const STOP_GRACE_MS = 5_000
/** A hidden sitting is remembered as long as its session can last, so its reports stay hidden. */
const HIDDEN_KEPT_MS = 24 * 60 * 60_000
/** The registry's default player (`devices.DEFAULT_ID`), which an untargeted start plays on. */
const DEFAULT_PLAYER_ID = "shield"

export const TV_APP = "queuepilot-tv"
/** Before anything plays: the start is on its way, or its item is loading. */
export const STATE_STARTING = "starting"
/** The TV asks for the TV PIN before it starts the queue. */
export const STATE_AWAITING_PIN = "awaiting-pin"

/** One start or session, as the callers know it. */
export interface NativeSittingRef {
  /** The player's registry id; null is the default player. */
  playerId: string | null | undefined
  setId: string
  /** Epoch ms. The newest start or session on a player is the one shown. */
  startedAt: number
}

export interface NativeSittingEvent {
  id: string
  state: string
  index: number
  positionMs: number
  durationMs: number
}

export interface NativeSittingItem {
  ratingKey: string
  plexServer?: string | null
  title?: string | null
  show?: string | null
  durationMs?: number | null
}

/** A shown sitting: the payload, its queue, and the profile that can read a shared item. */
export interface NativeNow {
  now: NowPlaying
  set: string
  profileUuid: string | null
}

interface Sitting extends NativeNow {
  startedAt: number
  expiresAt: number
  notPlayingSince: number | null
  isHidden: boolean
  playingIgnoredUntil: number
  lastEventId: string | null
  /** The item this process saw playing, so a pause is told from an item still loading. */
  playedIndex: number | null
  timer: NodeJS.Timeout
}

const sittings = new Map<string, Sitting>()
const listeners = new Set<(playerId: string) => void>()

export const playerIdOf = (
  playerId: string | null | undefined,
): string => playerId || DEFAULT_PLAYER_ID

/** Told the player's id whenever what the bar shows for it may have changed. */
export function onNativeNow(
  listener: (playerId: string) => void,
): void {
  listeners.add(listener)
}

const notify = (playerId: string): void => {
  for (const listener of listeners) listener(playerId)
}

function remove(playerId: string): void {
  const sitting = sittings.get(playerId)
  if (!sitting) return
  clearTimeout(sitting.timer)
  sittings.delete(playerId)
  if (!sitting.isHidden) notify(playerId)
}

function put(
  playerId: string,
  sitting: Omit<Sitting, "timer">,
): void {
  const previous = sittings.get(playerId)
  if (previous) clearTimeout(previous.timer)
  const timer = setTimeout(
    () => remove(playerId),
    Math.max(0, sitting.expiresAt - Date.now()),
  )
  timer.unref()
  sittings.set(playerId, { ...sitting, timer })
  if (!sitting.isHidden || previous?.isHidden === false)
    notify(playerId)
}

/** The sitting the bar shows for this player, or null. */
export function nativeNow(
  playerId: string | null | undefined,
): NativeNow | null {
  const sitting = sittings.get(playerIdOf(playerId))
  return sitting &&
    !sitting.isHidden &&
    sitting.expiresAt > Date.now()
    ? sitting
    : null
}

/** A newer start or session on this player already owns its place in the bar. */
const isOlder = (
  { startedAt }: { startedAt: number },
  current: Sitting | undefined,
): boolean =>
  current != null && current.startedAt > startedAt

/** A sitting with nothing playing yet: a start on its way, or a session before its first item. */
function showLoading(
  ref: NativeSittingRef,
  state: string,
  expiresAt: number,
  profileUuid: string | null = null,
): void {
  const playerId = playerIdOf(ref.playerId)
  if (isOlder(ref, sittings.get(playerId))) return
  put(playerId, {
    now: { app: TV_APP, deviceId: playerId, state },
    set: ref.setId,
    profileUuid,
    startedAt: ref.startedAt,
    expiresAt,
    notPlayingSince: Date.now(),
    isHidden: false,
    playingIgnoredUntil: 0,
    lastEventId: null,
    playedIndex: null,
  })
}

/** The start is being sent to the TV, or its session was made and its first item loads. */
export function showNativeStart(
  ref: NativeSittingRef,
  profileUuid: string | null = null,
): void {
  showLoading(
    ref,
    STATE_STARTING,
    Date.now() + EVENT_SILENCE_MS,
    profileUuid,
  )
}

/**
 * The TV asks for the TV PIN. The start can be retried until its ticket expires. A start that
 * something else already took the TV from stays hidden: its request can be answered later.
 */
export function showNativePinWait(
  ref: NativeSittingRef,
  expiresAt: number,
): void {
  const current = sittings.get(playerIdOf(ref.playerId))
  if (
    current?.isHidden &&
    current.startedAt === ref.startedAt
  )
    return
  showLoading(ref, STATE_AWAITING_PIN, expiresAt)
}

/** This start or session ended or failed. A newer one on the same player stays. */
export function endNativeSitting(
  ref: Pick<NativeSittingRef, "playerId" | "startedAt">,
): void {
  const playerId = playerIdOf(ref.playerId)
  if (!isOlder(ref, sittings.get(playerId)))
    remove(playerId)
}

/**
 * Stop, Power Off, or another start took the TV from this sitting. It stays hidden until it plays
 * again, because the TV app keeps the sitting to resume and goes on reporting it as paused.
 * `startedBy` is when the command was given: a start newer than a slow Stop is not what it stopped.
 */
export function hideNativeSitting(
  id: string | null | undefined,
  startedBy = Number.POSITIVE_INFINITY,
): void {
  const playerId = playerIdOf(id)
  const sitting = sittings.get(playerId)
  if (!sitting || sitting.startedAt > startedBy) return
  put(playerId, {
    ...sitting,
    isHidden: true,
    playingIgnoredUntil: Date.now() + STOP_GRACE_MS,
    expiresAt: Date.now() + HIDDEN_KEPT_MS,
  })
}

/** Plex began to play on this player, so a sitting that is not playing is no longer on it. */
export function plexBeganPlaying(
  id: string | null | undefined,
): void {
  const shown = nativeNow(id)
  if (shown && shown.now.state !== "playing")
    hideNativeSitting(id)
}

/**
 * One playback event the server accepted as the session's next, before Plex is asked anything, so
 * a Plex failure never hides a sitting. `items` and `hasMore` say what follows an item that ends.
 */
export function observeNativeEvent(
  ref: NativeSittingRef & {
    items: readonly NativeSittingItem[]
    /** The items that played before this process saw the session. */
    startedPositions: readonly number[]
    /** The queue can add items after the last one. */
    hasMore: boolean
    profileUuid: string | null
  },
  event: NativeSittingEvent,
): void {
  const playerId = playerIdOf(ref.playerId)
  const current = sittings.get(playerId)
  if (isOlder(ref, current)) return
  const own =
    current?.startedAt === ref.startedAt
      ? current
      : undefined
  // The same event sent again (Plex could not take it) is no newer news of the TV.
  if (own?.lastEventId === event.id) return
  if (
    event.state === "stopped" ||
    event.state === "error"
  ) {
    remove(playerId)
    return
  }

  const now = Date.now()
  const isOver = ["ended", "skip", "section-end"].includes(
    event.state,
  )
  const index = isOver ? event.index + 1 : event.index
  const item = ref.items[index]
  if (!item && !ref.hasMore) {
    remove(playerId)
    return
  }

  const isPlaying = event.state === "playing"
  if (
    own?.isHidden &&
    (!isPlaying || now < own.playingIgnoredUntil)
  )
    return
  const hasPlayed =
    own?.playedIndex === index ||
    ref.startedPositions.includes(index)
  const notPlayingSince = isPlaying
    ? null
    : (own?.notPlayingSince ?? now)
  const isLeft =
    notPlayingSince != null &&
    now - notPlayingSince >= NOT_PLAYING_SHOWN_MS
  const durationMs =
    (isOver ? 0 : event.durationMs) || item?.durationMs || 0
  put(playerId, {
    now: {
      app: TV_APP,
      deviceId: playerId,
      state: isPlaying
        ? "playing"
        : hasPlayed && !isOver
          ? "paused"
          : STATE_STARTING,
      ...(item
        ? {
            ratingKey: item.ratingKey,
            plexServer: item.plexServer || null,
            title: item.title || "",
            show: item.show || "",
            showTitle: item.show || "",
            position: isOver ? 0 : event.positionMs / 1_000,
            duration: durationMs / 1_000,
            positionAt: now / 1_000,
          }
        : {}),
    },
    set: ref.setId,
    profileUuid: ref.profileUuid,
    startedAt: ref.startedAt,
    expiresAt:
      now + (isLeft ? HIDDEN_KEPT_MS : EVENT_SILENCE_MS),
    notPlayingSince,
    isHidden: isLeft,
    playingIgnoredUntil: 0,
    lastEventId: event.id,
    playedIndex: isPlaying
      ? index
      : (own?.playedIndex ?? null),
  })
}

/** Tests only. */
export function _resetNativeNow(): void {
  for (const sitting of sittings.values())
    clearTimeout(sitting.timer)
  sittings.clear()
}
