/** Native players consume the existing selector; they never enter the room-control path. */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto"
import {
  isSupersededTier,
  queueListNumbers,
  queueTitle,
} from "../../shared/queueTitle.js"
import { serverTimeZone } from "./bedtime.js"
import * as cache from "./cache.js"
import { chooserPosterPath } from "./chooserPosterCache.js"
import { defined } from "./defined.js"
import { drawWithSeed } from "./drawRandom.js"
import { playbackLength } from "./engine/playbackLength.js"
import * as resolve from "./engine/resolve.js"
import * as routing from "./engine/routing.js"
import * as select from "./engine/select.js"
import * as finished from "./finished.js"
import { storedGroups } from "./groups.js"
import { wireKindForSet } from "./kind.js"
import {
  authorizeQueue,
  NativeRequestError,
  playsAsKey,
  profileKeyOf,
  profileNameOf,
  queuePlayAs,
} from "./nativeAccess.js"
import {
  type GuideRow,
  guideRowFor,
} from "./nativeGuide.js"
import {
  historyFor,
  type NativeHistory,
} from "./nativeHistory.js"
import {
  firstWindow,
  lineupSeed,
  retireLineupSeed,
  SESSION_MAX_ITEMS,
  sessionWindow,
} from "./nativeLineup.js"
import {
  assertUnlocked,
  isQueueLocked,
  isUnlocked,
  type NativeDevice,
  unlock,
} from "./nativeLock.js"
import {
  endNativeSitting,
  observeNativeEvent,
  playerIdOf,
  showNativeStart,
} from "./nativeNowPlaying.js"
import {
  type NativeLanguages,
  nativeClient,
  nativeGrant,
  nativeHomeUsers,
  nativeLanguages,
  nativeScopeProof,
  nativeTimeline,
  nativeVerifiedProfile,
  verifiedFetch,
} from "./nativePlex.js"
import {
  expandEntry,
  type FullQueue,
  fullQueueFor,
  type NativeStart,
  spliceStart,
} from "./nativeQueueDetail.js"
import * as outsidePlays from "./outsidePlays.js"
import type { PlexServerAccess } from "./plexSources.js"
import * as promote from "./promote.js"
import { providerIdForSet } from "./providers/blocks.js"
import { plexProvider } from "./providers/plex.js"
import {
  addQueueItem,
  QueueAddError,
} from "./queueItemAdd.js"
import {
  queueMatchesSelection,
  type ResolvedMember,
} from "./queuePeople.js"
import * as queues from "./queues.js"
import { mapLimit } from "./routes/mapLimit.js"
import { isSetAvailable } from "./season.js"
import * as sets from "./sets.js"
import {
  bookOfRecord,
  prepareChecked,
} from "./store/db/open.js"
import {
  getPerson,
  listPeople,
  minPresentByGroup,
  rosterMembersByGroup,
} from "./store/db/people.js"
import * as queueHistory from "./store/db/queueEntryHistory.js"
import { membersByQueue } from "./store/db/queuePeople.js"
import type {
  PlexPlayItem,
  RoutingSetCfg,
} from "./types.js"
import * as watchedReset from "./watchedReset.js"

export interface NativeItem extends PlexPlayItem {
  positionKey: string
  queueEntryKey?: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field stored in SQLite
  queueOwnHistory?: boolean
  queueProviderViewCount?: number
  sectionStartMs?: number | null
  sectionEndMs?: number | null
  resumeMs: number
}
export interface NativePlan {
  id: string
  /** A rewatch sitting: each film it starts playing is remembered (`lastRewatchPick`). */
  isRewatch?: boolean
  /** A rewatch sitting's TV (`X-QueuePilot-Device`), whose last film `lastRewatchPick` keeps. */
  rewatchDevice?: string
  /**
   * The registry id of the player this sitting is on, for the web app's Now playing bar, and the
   * TV (`X-QueuePilot-Device`) that made it. Absent when the server cannot tell the player.
   */
  playerId?: string
  installId?: string
  /**
   * The client Plex sees this sitting as: the TV's own `X-QueuePilot-Device`, the identifier the
   * app itself gives Plex when it plays from the library. Absent when the app sent none, and on a
   * plan written before 2026-12-31.
   */
  plexClientId?: string
  /** Epoch ms. Absent on a plan written before 2026-10-22; read `expiresAt - 24h` then. */
  createdAt?: number
  setId: string
  profileName: string
  profileUuid: string | null
  expiresAt: number
  items: NativeItem[]
  led: string[]
  /** Handed-off item ratingKeys per led entry (`QueueResult.ledItems`), for pending-lead settling. */
  ledItems?: Record<string, string[]>
  /** Led entries already recorded with `promote.recordHandoffLeads` during this sitting. */
  recordedLeads?: string[]
  /**
   * The lineup seed this start drew under (`nativeLineup.ts`), retired when it starts playing.
   * Null on a refill, and absent on a plan written before 2026-12-22: neither retires one.
   */
  drawnSeed?: number | null
  cursor: number
  sequence: number
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field stored in SQLite
  started: boolean
  homeServerId: string | null
  target: number | null
  handed: number
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field stored in SQLite
  refill: boolean
  seen: string[]
  binding: {
    plex_user: string | null
    account_id: number | null
    user_uuid: string | null
    allowed_ratings: string[] | null
    movie_ratings: string[] | null
    watch_count_accounts: number[] | null
    movie_excludes: string[]
  }
  startedPositions: number[]
}
/**
 * The QUEUE profile's grant for one server, handed to the TV with a new plan so it streams the
 * items as the profile the queue plays as — a TV signed in as a restricted profile could not
 * otherwise open an owner queue's items. In the RESPONSE only: never in `native_tv_sessions`,
 * never in `GET /native/sessions/:id`. The TV keeps them in memory for the sitting.
 */
export interface NativePlaybackGrant {
  serverId: string
  baseUrl: string
  token: string
}
export type NativePlanResponse = NativePlan & {
  sessionKey: string
  /** See `SESSION_REFUSAL_SUPPORT`. Response only, never saved with the plan. */
  hasSessionRefusalField: true
  grants: NativePlaybackGrant[]
  /**
   * The queue profile's plex.tv language settings, read with its own proof, for the TV to apply
   * when Plex selects no stream. Response only, like `grants`; null when plex.tv did not answer.
   */
  languages: NativeLanguages | null
}

export interface NativeEvent {
  id: string
  sequence: number
  index: number
  state:
    | "playing"
    | "paused"
    | "stopped"
    | "ended"
    | "skip"
    | "section-end"
    | "error"
  positionMs: number
  durationMs: number
}
/**
 * QueuePilot's own answer that a session's playback event can never be accepted, so sending it
 * again changes nothing. `POST /native/sessions/:id/events` marks only this one with
 * `isSessionRefusal: true`. Every other failure (Plex, plex.tv, the database) can end, and a
 * reverse proxy's JSON 4xx has no such field, so the TV keeps the event and sends it again.
 */
export class NativeSessionRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409,
  ) {
    super(message)
    this.name = "NativeSessionRefusal"
  }
}
/**
 * Sent with every session plan. It tells the TV that this server marks its refusals with
 * `isSessionRefusal`, so an unmarked 4xx is not one. A plan without it came from an older server.
 */
export const SESSION_REFUSAL_SUPPORT = {
  hasSessionRefusalField: true,
} as const
const hash = (text: string): string =>
  createHash("sha256").update(text).digest("hex")

/**
 * What a native request presents, read from its headers by the route. `proof` is the TV's Plex
 * token (`X-Plex-Profile-Token`); it identifies a HOUSEHOLD DEVICE and nothing more — a queue
 * never plays with it (see `nativeAccess.ts`). A bare string is the proof alone.
 */
export interface NativeCaller {
  proof: string
  /** `X-QueuePilot-Device`. */
  deviceId?: string
  /** `X-QueuePilot-Unlock`. */
  unlockToken?: string
  /** Not a header: the player the start's ticket was sent to (null: the default one). */
  playerId?: string | null
}

/** Verify the caller as a household device. Throws (403) for anybody outside the Plex Home. */
export async function nativeDevice(
  caller: NativeCaller | string,
): Promise<NativeDevice> {
  const nativeCaller =
    typeof caller === "string" ? { proof: caller } : caller
  return {
    account: await nativeVerifiedProfile(
      nativeCaller.proof,
    ),
    deviceId: nativeCaller.deviceId ?? "",
    unlockToken: nativeCaller.unlockToken ?? "",
    ...(nativeCaller.playerId === undefined
      ? {}
      : { playerId: nativeCaller.playerId }),
  }
}

/**
 * The player a TV install is, learned from the last start this server sent it: its ticket names
 * the player, and the TV answers with its own install id. A sitting the person starts on the TV
 * itself is then shown for the same player. Read from the saved sessions once per install.
 */
const playerOfInstall = new Map<string, string | null>()
function playerFor(
  device: NativeDevice | null,
  previous: NativePlan | undefined,
): string | undefined {
  if (!device) return previous?.playerId
  const installId = device.deviceId
  if (device.playerId !== undefined) {
    const playerId = playerIdOf(device.playerId)
    if (installId) playerOfInstall.set(installId, playerId)
    return playerId
  }
  if (!installId) return undefined
  if (!playerOfInstall.has(installId))
    playerOfInstall.set(
      installId,
      prepareChecked<{ player: string }>(
        bookOfRecord(),
        "SELECT json_extract(data,'$.playerId') AS player FROM native_tv_sessions WHERE json_extract(data,'$.installId')=:install AND json_extract(data,'$.playerId') IS NOT NULL ORDER BY json_extract(data,'$.createdAt') DESC LIMIT 1",
      ).get({ install: installId })?.player ?? null,
    )
  return playerOfInstall.get(installId) ?? undefined
}
/** Tests only: a restarted server remembers no install. */
export function _resetPlayerOfInstall(): void {
  playerOfInstall.clear()
}

/** A plan as the Now playing bar names it, or null when its player is unknown. */
function sittingOf(plan: NativePlan) {
  return plan.playerId == null
    ? null
    : {
        playerId: plan.playerId,
        setId: plan.setId,
        startedAt:
          plan.createdAt ?? plan.expiresAt - 24 * 3600_000,
      }
}

/** `POST /api/native/unlock`: trade the household TV PIN for an unlock on this device. */
export async function nativeUnlock(
  caller: NativeCaller,
  pin: unknown,
): Promise<{ unlockToken: string; expiresAt: number }> {
  const device = await nativeDevice(caller)
  return unlock(device.account, device.deviceId, pin)
}

/**
 * The audience line the web prints beside a queue (`queuePeopleLabel` in
 * `web/src/lib/people.ts`): the REQUIRED members by name, three at most and then `+n`, and
 * "Anybody" when nobody is required. Optional members are faces, not text.
 */
export function audienceText(
  members: readonly {
    kind: string
    id: string
    role: string
  }[],
  nameOf: (member: { kind: string; id: string }) => string,
): string {
  const names = members
    .filter((member) => member.role === "required")
    .map(nameOf)
  if (!names.length) return "Anybody"
  return names.length <= 3
    ? names.join(", ")
    : `${names.slice(0, 3).join(", ")} +${names.length - 3}`
}

export function nativeAudience(
  members: readonly {
    kind: string
    id: string
    role: string
    position?: number
  }[],
): ResolvedMember[] {
  const rosters = rosterMembersByGroup(),
    minimums = minPresentByGroup()
  return members.map((member) => {
    const roster =
      member.kind === "group"
        ? (rosters.get(member.id) ?? [])
        : []
    const required =
      member.kind === "person"
        ? [member.id]
        : roster
            .filter(
              (rosterMember) =>
                rosterMember.role === "required",
            )
            .map((rosterMember) => rosterMember.personId)
    return {
      ...member,
      position: member.position ?? 0,
      kind: member.kind as "person" | "group",
      role: member.role as "required" | "optional",
      people:
        member.kind === "person"
          ? [member.id]
          : roster.map(
              (rosterMember) => rosterMember.personId,
            ),
      requiredPeople: required,
      minPresent:
        member.kind === "person"
          ? 1
          : (minimums.get(member.id) ?? required.length),
    }
  })
}

/**
 * Every queue's title, as the web Queues page prints it. `queueTitle` and `queueListNumbers`
 * are the web's own functions (`shared/queueTitle.ts`), called over the WHOLE registry in
 * registry order — every provider, not only Plex — because that is the list the page numbers.
 * A filtered queue is numbered with its parent's people, the alias `/api/queue-people` makes.
 * The catalog, the full queue and the history all name a queue through this.
 */
export async function nativeQueueTitles(): Promise<
  Map<string, string>
> {
  const registry = await sets.getRegistry(),
    audiences = membersByQueue()
  const numbers = queueListNumbers(
    registry.sets,
    Object.fromEntries(
      registry.sets.map((set) => [
        set.id,
        audiences.get(set.filtered_from || set.id) ?? [],
      ]),
    ),
  )
  return new Map(
    registry.sets.map((set) => [
      set.id,
      queueTitle(set, numbers.get(set.id) ?? null),
    ]),
  )
}

/** One queue on the TV, as `GET /api/native/queues` lists it. */
export interface NativeQueueSummary {
  id: string
  activity: "watching"
  title: string
  kind: string
  people: string[]
  audience: string
  playsAs: string | null
  isLocked: boolean
  artworkPath: string
}

export interface NativeCatalog {
  queues: NativeQueueSummary[]
  people: {
    id: string
    displayName: string
    avatar: string
    /**
     * The person's bedtime, `HH:MM` (24-hour) on the wall clock of `timeZone`, or null for
     * none. Display only: the TV guide draws it for the people being watched for, and it never
     * blocks, delays, or locks playback. Added 2026-12-09; older servers omit it.
     */
    bedtime: string | null
  }[]
  /**
   * The IANA time zone a bedtime is read in: the server's own (`TZ`). Added 2026-12-09; older
   * servers omit it.
   */
  timeZone: string
}

export async function nativeQueues(
  selected: readonly string[],
): Promise<NativeCatalog> {
  const registry = await sets.getRegistry(),
    audiences = membersByQueue()
  // THE SAME TITLE THE WEB QUEUES PAGE PRINTS. This used to print "Movies & Shows · N" for
  // every Plex queue, named or not.
  const titles = await nativeQueueTitles()
  const homeUsers = await nativeHomeUsers()
  const routingSets = routing.loadSets()?.sets || {}
  // WHOM EACH QUEUE PLAYS AS, for display only. The TV never gates on it any more: the server
  // plays each queue as this profile whoever is signed in (`nativeAccess.authorizeQueue`).
  const playsAs = (
    id: string,
    required?: string | null,
  ): string | null => {
    const cfg = routingSets[id]
    const user = cfg ? queuePlayAs(cfg, homeUsers) : null
    return user
      ? user.name || profileNameOf(user)
      : required || null
  }
  const people = listPeople()
  const groups = storedGroups()
  const nameOf = (member: {
    kind: string
    id: string
  }): string =>
    member.kind === "group"
      ? (groups.find((group) => group.id === member.id)
          ?.label ?? member.id)
      : (people.find((person) => person.id === member.id)
          ?.displayName ?? member.id)
  const queues = registry.sets
    // A superseded legacy tier is out of every web picker, so it is out of this one too. Its id
    // still plays through `createNativePlan` — hiding it from the catalog is not refusing it.
    .filter(
      (set) =>
        (set.provider_kind ||
          providerIdForSet({ ...set })) === "plex" &&
        isSetAvailable(set) &&
        !isSupersededTier(set),
    )
    .map((set) => ({
      s: set,
      members: nativeAudience(
        audiences.get(set.filtered_from || set.id) ?? [],
      ),
    }))
    .filter(({ members }) =>
      queueMatchesSelection(members, selected),
    )
    .map(({ s, members }) => ({
      id: s.id,
      activity: "watching" as const,
      title: titles.get(s.id) ?? s.id,
      kind: wireKindForSet(s),
      people: [
        ...new Set(
          members.flatMap((member) => member.people),
        ),
      ],
      audience: audienceText(members, nameOf),
      playsAs: playsAs(s.id, s.requires_profile),
      isLocked: isQueueLocked(s),
      // The SAME poster path the display chooser gets, so the TV and the chooser show one
      // picture for one queue. A 404 there means the queue has no art anywhere.
      artworkPath: chooserPosterPath(s),
    }))
  return {
    queues,
    people: people.map((person) => ({
      id: person.id,
      displayName: person.displayName,
      avatar: `/api/native/people/${encodeURIComponent(person.id)}/avatar`,
      bedtime: person.bedtime ?? null,
    })),
    timeZone: serverTimeZone(),
  }
}

const grants = new Map<
  string,
  { proof: string; servers: Map<string, PlexServerAccess> }
>()
/**
 * The plan's grant for one server, for its QUEUE'S profile. After a restart the grant is minted
 * again from the owner's token (`nativeScopeProof`) and checked against the plan's profile. The
 * TV's own token is deliberately not an input: it names the device, and a queue playing as
 * somebody else must never scrobble to the device's account.
 */
async function grantForPlan(
  plan: NativePlan,
  serverId: string,
): Promise<PlexServerAccess> {
  let cached = grants.get(plan.id)
  if (!cached) {
    const credential = await nativeScopeProof(
      plan.profileUuid,
    )
    const profile = await nativeVerifiedProfile(credential)
    if (profile.uuid !== plan.profileUuid)
      throw new NativeSessionRefusal(
        "Native session authorization failed",
        403,
      )
    cached = { proof: credential, servers: new Map() }
    grants.set(plan.id, cached)
  }
  const existing = cached.servers.get(serverId)
  if (existing) return existing
  const server = await nativeGrant(cached.proof, serverId)
  cached.servers.set(serverId, server)
  return server
}

/**
 * `isRemoteStart`: a card, chooser, or remote start (`POST /api/native/remote-starts`). Only such a
 * start leaves out the rewatch film the queue's last new sitting began with: a second scan should
 * not start the film that is still playing, but a person who chooses the queue on the TV, such as
 * its Resume card, gets the draw they had before this rule.
 */
/** The sitting item a TV has on its screen when a remote start reaches it. */
export interface NativeOnScreen {
  sessionId: string
  index: number
}

/**
 * A queue's saved settings as one comparable string. The routing loader keeps rating limits as
 * Sets, which `JSON.stringify` alone writes as `{}`, so Sets and Maps are written as their sorted
 * contents.
 */
export function settingsFingerprint(
  cfg: RoutingSetCfg,
): string {
  return JSON.stringify(cfg, (_key, value: unknown) =>
    value instanceof Set
      ? { set: [...value].map(String).sort() }
      : value instanceof Map
        ? {
            map: [...value.entries()]
              .map(([key, entry]) => [String(key), entry])
              .sort(([left], [right]) =>
                String(left).localeCompare(String(right)),
              ),
          }
        : value,
  )
}

/** A start the server withholds before it writes its session (`tvAppStart.startTicketRefusal`). */
export class StartWithheldError extends Error {}

export async function createNativePlan(
  setId: string,
  caller: NativeCaller | string,
  start?: NativeStart | null,
  isRemoteStart = false,
  onScreen?: NativeOnScreen | null,
  // Asked with the identity of the profile the queue plays as (`nativeAccess.profileKey`; null
  // once the queue was rebound since its access was read): before the seasonal reset, after the
  // draw before the queue's history is written, and before the session is written. A reason throws
  // `StartWithheldError` and writes no session; a seasonal reset or a history write that already
  // began stays.
  withhold?: (
    profileKey: string | null,
    cfg: RoutingSetCfg,
    isHandoff: boolean,
  ) => string | null,
): Promise<NativePlanResponse> {
  return planForQueue(
    setId,
    await nativeDevice(caller),
    undefined,
    start,
    isRemoteStart,
    onScreen,
    withhold,
  )
}

/**
 * The film a TV says it has on its screen, from the rewatch sitting the server made for that
 * TV and queue, or null. It needs no "playing" report, so it holds while the TV's reports cannot
 * reach the server. Anything else (another queue, another TV, an expired sitting, an index the
 * sitting does not have) names nothing.
 */
function filmOnScreen(
  setId: string,
  deviceId: string,
  onScreen: NativeOnScreen | null | undefined,
): string | null {
  if (!onScreen || !deviceId) return null
  const row = prepareChecked<{ data: string }>(
    bookOfRecord(),
    "SELECT data FROM native_tv_sessions WHERE id=:id",
  ).get({ id: onScreen.sessionId })
  if (!row) return null
  const plan = JSON.parse(row.data) as NativePlan
  const item = plan.items[onScreen.index]
  return plan.setId === setId &&
    plan.isRewatch &&
    (plan.rewatchDevice ?? "") === deviceId &&
    plan.expiresAt > Date.now() &&
    item
    ? String(item.ratingKey)
    : null
}
/**
 * The film each rewatch queue last started playing on each TV. A new sitting has no previous
 * plan to name its last film, so this keeps a second card scan from drawing the film that is
 * still playing, as `SESSION.lastMovieRk` does on the Plex path. It is remembered when a film
 * first reports "playing" (`nativeEvent`), not when a plan is made: the TV plays only its newest
 * start, so a superseded or failed start, which never plays, never replaces it, whatever order
 * the requests arrived in. Kept per TV, so another TV's report, which can arrive late from its
 * outbox, never replaces this TV's film. In memory, like `SESSION.lastMovieRk`.
 */
const lastRewatchPick = new Map<string, string>()
const rewatchKey = (setId: string, deviceId: string) =>
  `${setId}\n${deviceId}`
/**
 * When each sitting's item (`<session id>:<index>`) first reported "playing". The plan's
 * `startedPositions` is saved only after the Plex calls succeed, so a retry of a "playing" whose
 * Plex call failed would otherwise count as a first play again and replace a newer sitting's film.
 * Kept a day past a session's longest life, then dropped.
 */
const firstPlaying = new Map<string, number>()
const FIRST_PLAYING_KEPT_MS = 48 * 60 * 60 * 1000
function isFirstPlaying(
  sessionId: string,
  index: number,
): boolean {
  const now = Date.now()
  for (const [key, at] of firstPlaying)
    if (now - at > FIRST_PLAYING_KEPT_MS)
      firstPlaying.delete(key)
  const key = `${sessionId}:${index}`
  if (firstPlaying.has(key)) return false
  firstPlaying.set(key, now)
  return true
}
export function _resetLastRewatchPicks(): void {
  lastRewatchPick.clear()
  firstPlaying.clear()
}

/**
 * `device` null: a continuation of a sitting its session key already authorized.
 * `isRemoteStart`: see `createNativePlan`.
 */
async function planForQueue(
  setId: string,
  device: NativeDevice | null,
  previous?: NativePlan,
  start?: NativeStart | null,
  isRemoteStart = false,
  onScreen?: NativeOnScreen | null,
  withhold?: (
    profileKey: string | null,
    cfg: RoutingSetCfg,
    isHandoff: boolean,
  ) => string | null,
): Promise<NativePlanResponse> {
  const queueAccess = await authorizeQueue(setId, device)
  // Asked with the queue's settings as saved now, since authorization read them before its Plex
  // calls: before the seasonal reset, after the draw before the queue's history is written, and
  // before the session is written. A queue deleted meanwhile is unavailable. A queue rebound to another profile meanwhile
  // is asked with no profile, so its start is withheld.
  const authorizedSettings = settingsFingerprint(
    queueAccess.cfg,
  )
  // `isHandoff`: the last check, right before the session is written. It also asks `withhold`
  // to hand the start over (a ticket is used up there), so nothing can refuse it between.
  const recheck = (isHandoff = false) => {
    const saved = routing.loadSets()?.sets
    // Unreadable now: nothing can be checked, so nothing more is written.
    if (!saved)
      throw new NativeRequestError(
        "This queue's settings could not be read. Start it again.",
        409,
      )
    const current = saved[setId]
    if (!current)
      throw new Error("This queue is unavailable")
    const approvedKey =
      playsAsKey(current) === playsAsKey(queueAccess.cfg)
        ? profileKeyOf(queueAccess.profile)
        : null
    const withheld = withhold?.(approvedKey, current, false)
    if (withheld) throw new StartWithheldError(withheld)
    // Any other change since authorization read the settings (its provider, a profile binding,
    // its rules): the access and the draw used the old ones. `loadSets` parses afresh, so the
    // authorized object kept what authorization read.
    if (settingsFingerprint(current) !== authorizedSettings)
      throw new NativeRequestError(
        "This queue's settings changed while it started. Start it again.",
        409,
      )
    if (isHandoff) {
      const late = withhold?.(approvedKey, current, true)
      if (late) throw new StartWithheldError(late)
    }
  }
  // A queue disabled or out of season since its access was read plays nothing more, and one
  // locked on the TV since then, or whose unlock ended with a new PIN, asks for the PIN (423).
  // The registry read awaits, so each later `recheck()` runs after it, next to its write.
  const recheckAvailable = async () => {
    const set = await sets.getSet(setId)
    if (!set || !isSetAvailable(set))
      throw new Error("This queue is unavailable")
    if (device) assertUnlocked(set, device)
  }
  // Authorization waited on Plex after it read the lock and availability: asked again before
  // the seasonal reset, the first write.
  await recheckAvailable()
  recheck()
  const {
    cfg,
    binding,
    profile,
    profileName,
    credential,
    home,
    servers,
    selector,
    serverFor,
  } = queueAccess
  const identity = {
    machineIdentifier: queueAccess.homeServerId,
  }
  // Read while the lineup is chosen. Never fails the plan: null leaves Plex's selection alone.
  const languages = nativeLanguages(credential)
  const token = home.token
  if (cfg.source === "queue") {
    await watchedReset.applySeasonalReset(setId, cfg)
    // After the reset and before the draw — see `session.startSession`.
    await outsidePlays.countOutsidePlays(setId, cfg)
  }
  // The film the TV has on its screen, else the film it last reported playing. A TV that sent
  // no device id is not told apart from another, so its start leaves nothing out.
  const remembered =
    previous || !isRemoteStart || !device?.deviceId
      ? null
      : (filmOnScreen(
          setId,
          device?.deviceId ?? "",
          onScreen,
        ) ??
        lastRewatchPick.get(
          rewatchKey(setId, device?.deviceId ?? ""),
        ) ??
        null)
  // A first start draws under the queue's lineup seed, the one its guide row and full queue
  // drew under, so it plays what they showed when nothing has changed since: Continue plays Up
  // next, and a start from a chosen item plays the window and the rest of the lineup the row
  // showed (nativeLineup.ts). The seed is retired when the sitting starts playing. A refill
  // draws afresh.
  const seed = previous ? null : lineupSeed(setId)
  const draw = (lastMovieRk: string | null) =>
    drawWithSeed(seed, () =>
      selector.buckets({
        setName: setId,
        cfg,
        binding,
        token,
        kind: wireKindForSet(cfg),
        lastMovieRk,
      }),
    )
  let result = await draw(
    previous
      ? previous.items.at(-1)?.ratingKey
        ? String(previous.items.at(-1)?.ratingKey)
        : null
      : remembered,
  )
  // A rewatch queue with one film left to draw plays it again rather than nothing.
  if (remembered && result.isRewatch && !result.play.length)
    result = await draw(null)
  if (cfg.source === "queue") {
    // The draw waited on Plex: Stop may have been pressed meanwhile.
    await recheckAvailable()
    recheck()
    await finished.applyQueueWriteSide(setId, cfg, result)
    if (!result.play.length && cfg.restart_when_exhausted)
      result = await selector.buckets({
        setName: setId,
        cfg,
        binding,
        token,
        kind: wireKindForSet(cfg),
      })
  }
  let lineup = result.play as PlexPlayItem[]
  let led = result.led || []
  let ledItems = result.ledItems || {}
  let headOffset = result.offset || 0
  if (start) {
    // A picked item replaces the head of the lineup; nothing before it is marked or skipped.
    if (cfg.source !== "queue")
      throw new NativeRequestError(
        "Only a Picks queue can start from an item",
        409,
      )
    const desc = resolve
      .loadEntries(setId)
      .find((entry) => entry.key === start.entryKey)
    if (!desc)
      throw new NativeRequestError(
        "That entry is not in this queue",
        404,
      )
    const watched = await select.watchedForSet(
      queueAccess.client,
      cfg,
      binding,
    )
    lineup = spliceStart(
      await expandEntry(queueAccess, desc, watched),
      start,
      lineup,
      firstWindow(cfg, lineup),
    )
    // The queue did not LEAD this sitting, the viewer chose. No lead window is spent.
    led = []
    ledItems = {}
    headOffset = 0
  }
  if (!lineup.length)
    throw new Error("This queue has nothing left to play")
  const target = previous
    ? previous.target
    : playbackLength(cfg)
  const remaining =
    !previous || target == null
      ? SESSION_MAX_ITEMS
      : Math.max(0, target - previous.handed)
  const seen = new Set(previous?.seen || [])
  const selection = lineup
    .filter((raw) => {
      const item = raw as PlexPlayItem
      return (
        !previous ||
        !seen.has(
          `${item.plexServer || ""}:${item.ratingKey}`,
        )
      )
    })
    .slice(0, remaining)
  if (!selection.length)
    throw new Error(
      "There is no new eligible material to continue",
    )
  const play = sessionWindow(cfg, selection)
  if (play.length > 2000)
    throw new Error(
      "This preview supports lineups up to 2000 items",
    )
  const items: NativeItem[] = []
  for (const [index, raw] of play.entries()) {
    const item = raw as NativeItem
    if (!/^[0-9]+$/.test(String(item.ratingKey)))
      throw new Error("Unsupported media identity")
    const access = item.plexServer
      ? await serverFor(item.plexServer)
      : null
    if (item.plexServer && !access)
      throw new Error("A media server is unavailable")
    const metadata = await nativeClient(
      access || home,
    ).container(
      `/library/metadata/${item.ratingKey}`,
      access?.token ?? token,
    )
    const md = metadata.Metadata?.[0]
    if (!md)
      throw new Error(
        "A queued item is unavailable to this profile",
      )
    items.push({
      ratingKey: String(item.ratingKey),
      plexServer: item.plexServer,
      title: item.title,
      show: item.show,
      season: item.season,
      episode: item.episode,
      type: item.type,
      duration: item.duration,
      queueEntryKey: item.queueEntryKey,
      queueOwnHistory: item.queueOwnHistory,
      sectionStartMs: item.sectionStartMs,
      sectionEndMs: item.sectionEndMs,
      positionKey: `${index}:${item.plexServer || "home"}:${item.ratingKey}`,
      queueProviderViewCount: Math.max(
        0,
        Number(md.viewCount) || 0,
      ),
      resumeMs:
        item.sectionStartMs ??
        (item.queueOwnHistory && item.queueEntryKey
          ? (queueHistory
              .progressFor(setId, item.queueEntryKey)
              .get(String(item.ratingKey))?.positionMs ?? 0)
          : index === 0
            ? headOffset || Number(md.viewOffset) || 0
            : Number(md.viewOffset) || 0),
    })
  }
  const playerId = playerFor(device, previous)
  const installId = device?.deviceId || previous?.installId
  const plexClientId =
    device?.deviceId || previous?.plexClientId
  const plan: NativePlan = {
    id: randomUUID(),
    setId,
    ...(playerId ? { playerId } : {}),
    ...(playerId && installId ? { installId } : {}),
    ...(plexClientId ? { plexClientId } : {}),
    profileName,
    profileUuid: profile.uuid,
    expiresAt: Date.now() + 24 * 3600000,
    items,
    led,
    ledItems,
    recordedLeads: [],
    drawnSeed: seed,
    cursor: 0,
    sequence: 0,
    started: false,
    startedPositions: [],
    // Its films are remembered as they start playing (nativeEvent): a start that fails or never
    // plays keeps the film that last played.
    ...(result.isRewatch
      ? {
          isRewatch: true,
          rewatchDevice:
            device?.deviceId ??
            previous?.rewatchDevice ??
            "",
        }
      : {}),
    binding: {
      ...binding,
      allowed_ratings: binding.allowed_ratings
        ? [...binding.allowed_ratings]
        : null,
      movie_ratings: binding.movie_ratings
        ? [...binding.movie_ratings]
        : null,
    },
    homeServerId: identity.machineIdentifier || null,
    seen: [
      ...new Set([
        ...seen,
        ...items.map(
          (item) =>
            `${item.plexServer || ""}:${item.ratingKey}`,
        ),
      ]),
    ],
    target,
    handed: (previous?.handed || 0) + items.length,
    refill:
      start?.mode !== "only" &&
      (target === null ||
        (previous?.handed || 0) + items.length < target),
    createdAt: Date.now(),
  }
  const playback: NativePlaybackGrant[] = []
  for (const serverId of new Set([
    home.id,
    ...items.map((item) => item.plexServer || home.id),
  ])) {
    const access = await serverFor(serverId)
    playback.push({
      serverId,
      baseUrl: access.baseUrl,
      token: access.token,
    })
  }
  const planLanguages = await languages
  await recheckAvailable()
  // The last wait is over: the start is handed over here, and the session written next.
  recheck(true)
  const sessionKey = randomBytes(32).toString("base64url")
  prepareChecked(
    bookOfRecord(),
    "INSERT INTO native_tv_sessions (id, key_hash, data) VALUES (:id, :key_hash, :data)",
  ).run({
    id: plan.id,
    key_hash: hash(sessionKey),
    data: JSON.stringify(plan),
  })
  grants.set(plan.id, { proof: credential, servers })
  const sitting = sittingOf(plan)
  if (sitting) showNativeStart(sitting, plan.profileUuid)
  return {
    ...plan,
    ...SESSION_REFUSAL_SUPPORT,
    sessionKey,
    grants: playback,
    languages: planLanguages,
  }
}

export function readNativePlan(
  id: string,
  key: string,
): NativePlan {
  const row = prepareChecked<{
    key_hash: string
    data: string
  }>(
    bookOfRecord(),
    "SELECT key_hash,data FROM native_tv_sessions WHERE id=:id",
  ).get({ id })
  if (
    !row ||
    !key ||
    !timingSafeEqual(
      Buffer.from(row.key_hash, "hex"),
      Buffer.from(hash(key), "hex"),
    )
  )
    throw new NativeSessionRefusal(
      "Native session authorization failed",
      403,
    )
  const plan = JSON.parse(row.data) as NativePlan
  if (plan.expiresAt < Date.now())
    throw new NativeSessionRefusal(
      "This native session has expired",
      403,
    )
  return plan
}
export function validateNativeEvent(
  plan: NativePlan,
  event: NativeEvent,
): void {
  if (
    !/^[a-zA-Z0-9-]{8,80}$/.test(event.id) ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence <= plan.sequence ||
    event.index !== plan.cursor
  )
    throw new NativeSessionRefusal(
      "Stale or out-of-order playback event",
      409,
    )
  if (
    ![
      "playing",
      "paused",
      "stopped",
      "ended",
      "skip",
      "section-end",
      "error",
    ].includes(event.state)
  )
    throw new NativeSessionRefusal(
      "Unknown playback event",
      400,
    )
  if (
    ![event.positionMs, event.durationMs].every(
      (milliseconds) =>
        Number.isFinite(milliseconds) &&
        milliseconds >= 0 &&
        milliseconds <= 7 * 24 * 3600000,
    )
  )
    throw new NativeSessionRefusal(
      "Invalid playback position",
      400,
    )
  if (!plan.items[event.index])
    throw new NativeSessionRefusal(
      "Playback position is outside this session",
      400,
    )
  if (
    event.state === "section-end" &&
    (plan.items[event.index]?.sectionEndMs == null ||
      event.positionMs <
        Number(plan.items[event.index]?.sectionEndMs) - 500)
  )
    throw new NativeSessionRefusal(
      "This item has no section boundary",
      400,
    )
}
const events = new Map<string, Promise<unknown>>()
export async function nativeEvent(
  id: string,
  key: string,
  event: NativeEvent,
): Promise<{
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  ok: true
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  duplicate?: boolean
  cursor: number
}> {
  const previous = events.get(id) || Promise.resolve()
  const pending = previous
    .catch(() => {})
    .then(async () => {
      const plan = readNativePlan(id, key)
      const duplicate = prepareChecked<{ id: string }>(
        bookOfRecord(),
        "SELECT id FROM native_tv_events WHERE session_id=:session_id AND id=:id",
      ).get({ session_id: id, id: event.id })
      if (duplicate)
        return {
          ok: true as const,
          duplicate: true,
          cursor: plan.cursor,
        }
      validateNativeEvent(plan, event)
      const item = defined(plan.items[event.index])
      const sitting = sittingOf(plan)
      if (sitting)
        observeNativeEvent(
          {
            ...sitting,
            items: plan.items.map((planItem) => ({
              ratingKey: String(planItem.ratingKey),
              // A home item names no server, as its queue tile does.
              plexServer:
                planItem.plexServer === plan.homeServerId
                  ? null
                  : (planItem.plexServer ?? null),
              title: planItem.title ?? null,
              show: planItem.show ?? null,
              durationMs: Number(planItem.duration) || null,
            })),
            startedPositions: plan.startedPositions,
            hasMore: plan.refill,
            profileUuid: plan.profileUuid,
          },
          event,
        )
      // Remembered before any Plex call, so the film counts as playing whatever Plex answers;
      // the item that reports playing, so a film skipped before it played never counts; and
      // only at its first report, so a retried report never replaces a newer sitting's film.
      if (
        plan.isRewatch &&
        plan.rewatchDevice &&
        event.state === "playing" &&
        !plan.startedPositions.includes(event.index) &&
        isFirstPlaying(id, event.index)
      )
        lastRewatchPick.set(
          rewatchKey(plan.setId, plan.rewatchDevice ?? ""),
          String(item.ratingKey),
        )
      const access = await grantForPlan(
        plan,
        item.plexServer || plan.homeServerId || "",
      )
      const state = [
        "ended",
        "skip",
        "section-end",
        "error",
      ].includes(event.state)
        ? "stopped"
        : event.state
      const itemDurationMs =
        typeof item.duration === "number" &&
        Number.isFinite(item.duration) &&
        item.duration > 0
          ? Math.round(item.duration)
          : 0
      const durationMs =
        Math.round(event.durationMs) || itemDurationMs
      const rawTimeMs = Math.round(event.positionMs)
      // ExoPlayer can report a final position a few milliseconds past the container's
      // duration at STATE_ENDED; Plex answers HTTP 400 to /:/timeline when time > duration,
      // stalling the TV's FIFO event outbox and letting Plex time out the next stream.
      const timeMs =
        durationMs > 0
          ? Math.min(rawTimeMs, durationMs)
          : rawTimeMs
      const query = new URLSearchParams({
        type: "video",
        ratingKey: String(item.ratingKey),
        key: `/library/metadata/${item.ratingKey}`,
        state,
        time: String(timeMs),
        duration: String(durationMs),
        // One TV is one Plex client, sitting after sitting. An identifier of the sitting's own made
        // Plex, and everything that reads its sessions, see a new device at every start.
        "X-Plex-Client-Identifier":
          plan.plexClientId ?? `queuepilot-native-${id}`,
        "X-Plex-Product": "QueuePilot TV",
        "X-Plex-Platform": "Android",
      })
      if (
        event.state === "playing" &&
        !plan.startedPositions.includes(event.index)
      ) {
        const mc = await nativeClient(access).container(
          `/library/metadata/${item.ratingKey}`,
          access.token,
        )
        item.queueProviderViewCount = Math.max(
          0,
          Number(mc.Metadata?.[0]?.viewCount) || 0,
        )
        plan.startedPositions.push(event.index)
      }
      await nativeTimeline(access, query)
      if (event.state === "playing") {
        // The queue's shown lineup has started playing, so the next guide row, full queue, and
        // start draw a new order. Retired at the sitting's first "playing" only: backing out of
        // a start before anything plays keeps the lineup the TV showed.
        if (!plan.started)
          retireLineupSeed(plan.setId, plan.drawnSeed)
        plan.started = true
        const entryKey = item.queueEntryKey
        const recorded = plan.recordedLeads ?? []
        if (
          entryKey &&
          plan.led.includes(entryKey) &&
          !recorded.includes(entryKey)
        ) {
          // Record a pending lead only for the Priority entry that actually started playing.
          // A later scan stamps `lead_cooldown` only once a handed-off item is watched, so
          // backing out early never spends the window and unplayed Priority entries behind it
          // keep their rank. Section and shuffled entries stay out of `ledItems` and stamp here.
          const itemLedMap =
            plan.ledItems ??
            (item.sectionStartMs == null &&
            item.sectionEndMs == null
              ? { [entryKey]: [String(item.ratingKey)] }
              : {})
          await promote.recordHandoffLeads(
            plan.setId,
            [entryKey],
            itemLedMap,
            new Date(),
          )
          recorded.push(entryKey)
          plan.recordedLeads = recorded
        }
      }
      if (
        item.queueOwnHistory &&
        item.queueEntryKey &&
        item.sectionStartMs == null &&
        item.sectionEndMs == null
      )
        queueHistory.savePosition(
          plan.setId,
          item.queueEntryKey,
          String(item.ratingKey),
          event.positionMs,
          event.durationMs,
        )
      if (
        [
          "stopped",
          "ended",
          "skip",
          "section-end",
          "error",
        ].includes(event.state)
      ) {
        if (
          event.state === "section-end" &&
          item.queueOwnHistory &&
          item.queueEntryKey
        )
          queueHistory.markCompleted(
            plan.setId,
            item.queueEntryKey,
            String(item.ratingKey),
          )
        else
          await finished.finalizeQueueProgress(
            plan.setId,
            plan.profileName,
            { ...item, ratingKey: String(item.ratingKey) },
            event.durationMs,
            {
              client: nativeClient(access),
              token: access.token,
            },
          )
        const home = await grantForPlan(
          plan,
          plan.homeServerId || "",
        )
        const scoped = plexProvider({
          client: nativeClient(home),
          clientForServer: async (id) =>
            nativeClient(await grantForPlan(plan, id)),
        })
        await finished.reconcileQueue(
          plan.setId,
          plan.profileName,
          {
            provider: scoped,
            binding: {
              ...plan.binding,
              allowed_ratings: plan.binding.allowed_ratings
                ? new Set(plan.binding.allowed_ratings)
                : null,
              movie_ratings: plan.binding.movie_ratings
                ? new Set(plan.binding.movie_ratings)
                : null,
            },
            token: home.token,
          },
        )
      }
      if (
        ["ended", "skip", "section-end"].includes(
          event.state,
        )
      )
        plan.cursor++
      plan.sequence = event.sequence
      const db = bookOfRecord()
      db.exec("BEGIN IMMEDIATE")
      try {
        prepareChecked(
          db,
          "INSERT INTO native_tv_events(session_id,id,sequence,data,recorded_at) VALUES(:session_id,:id,:sequence,:data,:recorded_at)",
        ).run({
          session_id: id,
          id: event.id,
          sequence: event.sequence,
          data: JSON.stringify(event),
          recorded_at: Date.now(),
        })
        prepareChecked(
          db,
          "UPDATE native_tv_sessions SET data=:data WHERE id=:id",
        ).run({
          id,
          data: JSON.stringify(plan),
        })
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
      return { ok: true as const, cursor: plan.cursor }
    })
  events.set(id, pending)
  try {
    return await pending
  } finally {
    if (events.get(id) === pending) events.delete(id)
  }
}

export async function nativeAvatar(
  personId: string,
): Promise<string | null> {
  const person = getPerson(personId),
    accounts = person?.accounts.plex || []
  if (accounts.length !== 1) return null
  const account = defined(accounts[0])
  const users = await nativeHomeUsers()
  const matches = users.filter((user) =>
    [user.name, user.username].includes(account),
  )
  const thumb =
    matches.length === 1 ? matches[0]?.thumb : null
  if (!thumb) return null
  const url = new URL(thumb, "https://plex.tv")
  return safeAvatarUrl(url.href) ? url.href : null
}

export function safeAvatarUrl(address: string): boolean {
  try {
    const url = new URL(address)
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      (url.hostname === "plex.tv" ||
        url.hostname.endsWith(".plex.tv") ||
        url.hostname === "secure.gravatar.com" ||
        url.hostname === "www.gravatar.com")
    )
  } catch {
    return false
  }
}
export async function avatarBytes(
  address: string,
): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  let url = address
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!safeAvatarUrl(url)) return null
    if (new URL(url).hostname.endsWith("gravatar.com")) {
      const image = new URL(url)
      image.searchParams.set("s", "512")
      url = image.href
    }
    const response = await verifiedFetch(url, {
      signal: AbortSignal.timeout(8000),
      redirect: "manual",
    })
    if (response.status >= 300 && response.status < 400) {
      const target = response.headers.get("location")
      await response.body?.cancel()
      if (!target) return null
      url = new URL(target, url).href
      continue
    }
    const contentType = response.headers.get("content-type")
    if (
      !response.ok ||
      !contentType?.startsWith("image/")
    ) {
      await response.body?.cancel()
      return null
    }
    const reader = response.body?.getReader()
    if (!reader) return null
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > 4 * 1024 * 1024) {
        await reader.cancel()
        return null
      }
      chunks.push(part.value)
    }
    const bytes = new Uint8Array(size)
    let at = 0
    for (const chunk of chunks) {
      bytes.set(chunk, at)
      at += chunk.length
    }
    return {
      bytes: bytes.buffer,
      type: contentType,
    }
  }
  return null
}

export async function continueNativePlan(
  id: string,
  key: string,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
): Promise<NativePlanResponse | { complete: true }> {
  const previous = readNativePlan(id, key)
  if (previous.cursor !== previous.items.length)
    throw new Error("The current lineup has not finished")
  // Nothing follows the last item: the web app stops showing this sitting.
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  const complete = (): { complete: true } => {
    const sitting = sittingOf(previous)
    if (sitting) endNativeSitting(sitting)
    return { complete: true }
  }
  if (!previous.refill) return complete()
  try {
    // The session key is the authorization; the queue is resolved again, so the refill plays
    // as whatever profile the queue is configured for now.
    return await planForQueue(
      previous.setId,
      null,
      previous,
    )
  } catch (error) {
    if (
      error instanceof Error &&
      /nothing left|no new eligible/i.test(error.message)
    )
      return complete()
    throw error
  }
}

/**
 * The WHOLE ordered queue, read as the queue's own profile: every entry, every item, watched
 * ones included, with where tonight's lineup ends. Same authorization as starting a session.
 */
export async function nativeFullQueue(
  setId: string,
  caller: NativeCaller | string,
): Promise<FullQueue> {
  const device = await nativeDevice(caller)
  const access = await authorizeQueue(setId, device)
  // A due seasonal reset runs here, as at a start, so Up next shows what Continue plays. It is
  // due either way; the first read of the queue settles it, which is what a start would do.
  if (access.cfg.source === "queue") {
    await watchedReset.applySeasonalReset(setId, access.cfg)
    await outsidePlays.countOutsidePlays(setId, access.cfg)
  }
  const titles = await nativeQueueTitles()
  return fullQueueFor(access, titles.get(setId) ?? setId)
}

/**
 * How many queues the guide reads at once. Each one waits on Plex, not on this process. Measured
 * on a household server, Plex answered no faster with more than two or three draws at once, so
 * a higher limit only slows every row down.
 */
export const GUIDE_CONCURRENCY = 3

/** One guide row: the queue as the catalog lists it, and its sitting, or why it has none. */
export type NativeGuideQueue = NativeQueueSummary & {
  guide: GuideRow | null
  /** Why this queue has no row (it is locked, unavailable, or Plex failed); null otherwise. */
  error: string | null
}

export interface NativeGuide {
  queues: NativeGuideQueue[]
  people: NativeCatalog["people"]
  timeZone: NativeCatalog["timeZone"]
}

/** One queue's row alone: `GET /api/native/guide/:setId`. */
export interface NativeGuideRow {
  id: string
  guide: GuideRow | null
  /** Why this queue has no row (it is locked, unavailable, or Plex failed); null otherwise. */
  error: string | null
}

/**
 * One queue's sitting, read as the queue's own profile, as a start reads it. A queue that fails
 * gives its reason instead of throwing, so one row never fails the others.
 */
async function guideRowOf(
  setId: string,
  device: NativeDevice,
): Promise<Pick<NativeGuideRow, "guide" | "error">> {
  try {
    const access = await authorizeQueue(setId, device, {
      isSnapshot: true,
    })
    // A due seasonal reset runs before the draw, as the full queue and a start run it.
    if (access.cfg.source === "queue") {
      await watchedReset.applySeasonalReset(
        setId,
        access.cfg,
      )
      await outsidePlays.countOutsidePlays(
        setId,
        access.cfg,
      )
    }
    return {
      guide: await guideRowFor(access),
      error: null,
    }
  } catch (error) {
    return {
      guide: null,
      error:
        error instanceof Error
          ? error.message
          : "This queue could not be read",
    }
  }
}

/**
 * `GET /api/native/guide?people=`: the TV's Home in one call. The same queues, in the same
 * order, that `nativeQueues` lists for those people (the server keeps the people rule), each
 * with the items a plain start plays first and how that sitting ends. Each queue is read as its
 * own profile, as a start reads it; one queue that fails gives that row an `error` and leaves
 * the others. Each draw runs under the queue's lineup seed (`nativeLineup.ts`), so Continue from
 * a row plays what the row showed.
 */
export async function nativeGuide(
  selected: readonly string[],
  caller: NativeCaller | string,
): Promise<NativeGuide> {
  const device = await nativeDevice(caller)
  const catalog = await nativeQueues(selected)
  const queues = await mapLimit(
    catalog.queues,
    GUIDE_CONCURRENCY,
    async (queue): Promise<NativeGuideQueue> => ({
      ...queue,
      ...(await guideRowOf(queue.id, device)),
    }),
  )
  return {
    queues,
    people: catalog.people,
    timeZone: catalog.timeZone,
  }
}

/**
 * `GET /api/native/guide/:setId`: one queue's guide row, the same `guide` and `error` the whole
 * guide gives that queue. The TV draws Home's queues from `GET /api/native/queues?people=`, then
 * asks for each row in screen order, so the first rows appear while later ones are still read.
 * The draw runs under the queue's lineup seed, as the whole guide's does.
 */
export async function nativeGuideRow(
  setId: string,
  caller: NativeCaller | string,
): Promise<NativeGuideRow> {
  const device = await nativeDevice(caller)
  return {
    id: setId,
    ...(await guideRowOf(setId, device)),
  }
}

/**
 * The household's watch history, queue → sitting → items, for EVERY queue — not one profile's.
 * A queue locked on the TV is left out unless this device holds a valid unlock, and the count
 * left out is returned so the TV can say so rather than show a silently short list.
 */
export async function nativeWatchHistory(
  caller: NativeCaller | string,
  days: number,
): Promise<NativeHistory> {
  const device = await nativeDevice(caller)
  const titles = await nativeQueueTitles()
  const registry = await sets.getRegistry()
  const isUnlockedHere = isUnlocked(device)
  const hidden = new Set(
    registry.sets
      .filter(
        (set) => isQueueLocked(set) && !isUnlockedHere,
      )
      .map((set) => set.id),
  )
  return historyFor(
    device.account,
    days,
    (setId) => titles.get(setId) ?? setId,
    {
      isHidden: (setId) => hidden.has(setId),
    },
  )
}

export interface NativeWatchedMark {
  entryKey: string
  ratingKey: string
  plexServer?: string | null
  isWatched: boolean
}

/**
 * Mark one item of a queue-owned (`watch_history: queue`) entry watched or unwatched.
 *
 * The queue's private ledger is the only watched state QueuePilot writes, so a provider-history
 * entry is refused: its watched mark lives in Plex, and nothing here scrobbles to Plex. Marking
 * watched is the web's "complete one leaf"; marking unwatched forgets that item's row (its
 * position too) and clears the entry's `done`, so the engine offers the item again. Either way
 * the ordinary reconcile then decides whether the entry as a whole is finished.
 */
export async function nativeMarkWatched(
  setId: string,
  caller: NativeCaller | string,
  mark: NativeWatchedMark,
): Promise<{
  entryKey: string
  ratingKey: string
  state: "watched" | "unwatched"
}> {
  const access = await authorizeQueue(
    setId,
    await nativeDevice(caller),
  )
  if (access.cfg.source !== "queue")
    throw new NativeRequestError(
      "Only a Picks queue item can be marked watched",
      409,
    )
  const desc = resolve
    .loadEntries(setId)
    .find((entry) => entry.key === mark.entryKey)
  if (!desc?.key)
    throw new NativeRequestError(
      "That entry is not in this queue",
      404,
    )
  // A queue-owned entry reads its state from the ledger, so no Plex watched set is needed.
  const entry = await expandEntry(access, desc, new Set())
  if (entry.watchHistory !== "queue")
    throw new NativeRequestError(
      "This entry uses Plex's watch history. Mark it watched in Plex.",
      409,
    )
  const ratingKey = String(mark.ratingKey)
  if (
    !entry.items.some(
      (item) =>
        item.ratingKey === ratingKey &&
        (item.plexServer || null) ===
          (mark.plexServer || null),
    )
  )
    throw new NativeRequestError(
      "That item is not in this queue entry",
      404,
    )
  if (mark.isWatched)
    queueHistory.markCompleted(setId, desc.key, ratingKey)
  else {
    queueHistory.clearItem(setId, desc.key, ratingKey)
    await queues.clearDone(setId, [desc.key])
  }
  await finished.reconcileQueue(setId, access.profileName, {
    provider: access.selector,
    binding: access.binding,
    token: access.token,
  })
  await cache.bumpGeneration()
  return {
    entryKey: desc.key,
    ratingKey,
    state: mark.isWatched ? "watched" : "unwatched",
  }
}

export interface NativeQueueAdd {
  ratingKey: string
  /** The TV's own server; the home server's id, or none, adds a home-server item. */
  plexServer?: string | null
}

/**
 * Add one movie or show to a Picks queue, from the TV's title screen.
 *
 * Same authorization as starting the queue: any household device, plus the TV PIN for a locked
 * queue. The item is read through the QUEUE'S profile grant first, so a title the queue's
 * profile cannot see is never written; the add itself is the web route's (`addQueueItem`): remote-server check, duplicate
 * guard, then `queues.addItem` at the top, where the web's search adds it. A Rules queue picks
 * its own titles and refuses with 409.
 */
export async function nativeAddToQueue(
  setId: string,
  caller: NativeCaller | string,
  add: NativeQueueAdd,
): Promise<{
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  added: boolean
  key: string
  duplicateOf?: string
  title: string
}> {
  const access = await authorizeQueue(
    setId,
    await nativeDevice(caller),
  )
  if (access.cfg.source !== "queue")
    throw new NativeRequestError(
      "A Rules queue chooses its own titles. Add this to a Picks queue.",
      409,
    )
  const ratingKey = String(add.ratingKey)
  if (!/^[0-9]+$/.test(ratingKey))
    throw new NativeRequestError(
      "Send a numeric ratingKey",
      400,
    )
  const remote =
    add.plexServer && add.plexServer !== access.homeServerId
      ? add.plexServer
      : null
  const server = remote
    ? await access.serverFor(remote)
    : access.home
  const metadata = await nativeClient(server).container(
    `/library/metadata/${ratingKey}`,
    server.token,
  )
  const item = metadata.Metadata?.[0] as
    | { type?: string; title?: string }
    | undefined
  if (!item)
    throw new NativeRequestError(
      "That title is not available to this profile",
      404,
    )
  if (item.type !== "movie" && item.type !== "show")
    throw new NativeRequestError(
      "Only a movie or a show can be added to a queue",
      400,
    )
  const title = String(item.title || ratingKey)
  try {
    const result = await addQueueItem(
      setId,
      {
        ratingKey,
        title,
        ...(remote ? { plex_server: remote } : {}),
      },
      "top",
    )
    return { ...result, title }
  } catch (error) {
    // A stated 400 keeps its status; the 403 (the queue profile cannot reach that server) and
    // anything else fall through to the 403 every native refusal answers.
    if (
      error instanceof QueueAddError &&
      error.status === 400
    )
      throw new NativeRequestError(error.message, 400)
    throw error
  }
}
