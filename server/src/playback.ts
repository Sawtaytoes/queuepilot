import { AsyncResource } from "node:async_hooks"
import {
  deviceOperationCancelled,
  withDevice,
} from "./deviceScope.js"
// Playback: build a Plex playQueue and tell the theater Shield to play it.
//
// CLIENT mode is the live path
// (PLAYBACK_MODE=client permanent for this process half). CAST mode is delegated to the
// Python cast_sidecar via MQTT `queuepilot/cmd/cast/play` (decision
// 2026-08-03-retiring-python-except-the-cast-sidecar) — never reimplemented here.
//
// Playback runs under the set's own managed-user account (Younger Kids / Older Kids) via
// the server-scoped access token (`plex.accountToken`) — NOT admin. So watched-state
// records under that kid/older account and the owner's history stays separate. If the
// account token can't be minted it falls back to admin (degraded — attribution wrong).
//
// Everything here needs the Shield's Plex app foregrounded (advertising as a client);
// until then `playRatingKeys` degrades gracefully and reports that no client was
// reachable — the selection + last-played publish still succeed.
//
// Companion returns body "Failure: 200 OK" on success — only the HTTP status matters.

import net from "node:net"
import { Agent, request } from "undici"
import * as adb from "./adb.js"
import {
  PLEX_CLIENT_IDENTIFIER,
  PLEX_TOKEN,
  PLEX_URL,
} from "./config.js"
import { defined } from "./defined.js"
import {
  COMPANION_MISS_TTL_MS,
  COMPANION_PORT,
  MQTT_HOST,
  MQTT_PASS,
  MQTT_PORT,
  MQTT_USER,
  PLAYBACK_FSM_COMPANION_TIMEOUT,
  PLAYBACK_MODE,
  PLAYBACK_SESSION_WAIT_SECONDS,
  PLEX_LOCAL_URL,
  RESUME_POLL_TIMEOUT_MS,
  SHIELD_CAST_NAME,
  SHIELD_CLIENT_MACHINE_ID,
  SHIELD_CLIENT_NAME,
  SHIELD_CLIENT_URI,
  SHIELD_IP,
  T_CMD_CAST_PLAY,
} from "./env.js"
import {
  errMessage,
  isNodeError,
  isPlexError,
  PlexError,
} from "./errors.js"
import { accountToken, plexGet } from "./plex.js"
import { plexServerAccessForProfile } from "./plexSources.js"
import { plextv } from "./plexTv.js"
import { getSet } from "./sets.js"
import type {
  Device,
  PlexPlayItem,
  PushResult,
} from "./types.js"

const CLIENT_ID = PLEX_CLIENT_IDENTIFIER

// --- local shapes ------------------------------------------------------------- //
//
// Everything below is declared HERE rather than in types.ts because it is either (a) a
// Plex wire subset only this file reads, or (b) an extra field types.ts's `PushResult`
// does not carry. Nothing here is a second spelling of an existing shared type.

/**
 * What a play attempt actually returns.
 *
 * `PushResult` is the shared contract, but the two paths in this file each bolt on fields it
 * does not declare: the cast path adds `delegated` + `topic` (the handoff to cast_sidecar is
 * explicit in the logged state), and the client path adds `playQueueID`. Widening `PushResult`
 * itself would claim every push provider emits them, so they live here as an extension.
 */
export type PlaybackResult = PushResult & {
  /** Cast only: the play was handed to cast_sidecar, which owns played/scrobble from here. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
  delegated?: boolean
  /** Cast only: the MQTT topic the handoff went out on. */
  topic?: string
  /** Client only: the playQueue we built, even when the Companion push then failed. */
  playQueueID?: number | string | null
}

/** `seekTo()`'s result. Deliberately not a `PushResult` — nothing published reads it. */
export interface SeekResult {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the seek result that test mocks build without types
  seeked: boolean
  error?: string
  offset?: number
}

/** What `currentSession()` reports — resume.js's trigger shape. */
export interface CurrentSession {
  state?: string
  title?: string
  show?: string
  duration?: number
  ratingKey: string
  viewOffset: number
}

/**
 * The verdict of `verifyAccount()` — who Plex is ACTUALLY playing as on our client.
 *
 * Three outcomes, and the caller must treat them differently:
 *   * `isMismatch: true`  — a session exists and it belongs to somebody else. Terminal.
 *   * `isMismatch: false` with an `accountId` — confirmed correct.
 *   * `isMismatch: false` with `accountId: null` — could not tell (no session yet, Plex
 *     unreachable, or nothing to compare against). NOT a failure: a transcode can take
 *     longer to surface a session than we are willing to block a card scan for, and failing
 *     a play that is probably fine is worse than the audit occasionally abstaining.
 */
export interface AccountVerdict {
  isMismatch: boolean
  accountId: number | null
  title: string | null
  /**
   * Whether the target player had a session at all when the wait ended. This is the proof
   * that a play TOOK — `accountId` can be null on a session Plex did not stamp with a user,
   * and that is still a session. False means the push was accepted and nothing followed.
   */
  hasSession: boolean
  /** Why we could not tell, when `accountId` is null. Log-only. */
  reason?: string
}

/** A one-shot observation of the account on the target player's active Plex session. */
export interface AccountObservation {
  accountId: number | null
  title: string | null
  /** True when the target player has a session, whatever it says about the account. */
  hasSession: boolean
  /** Why Plex could not identify an account, when `accountId` is null. Log-only. */
  reason?: string
}

/**
 * A player as plex.tv's `/api/v2/devices` describes it, flattened by `playerDevices()`.
 *
 * NOT `Device` from types.ts: every field here is nullable, because plex.tv omits `name` on
 * some rows and a player advertising no connection has no `uri` at all. `Device` declares
 * `name`/`machineIdentifier` as plain strings — see the note in devices.ts.
 */
export interface PlayerDevice {
  name: string | null
  machineIdentifier: string | null
  uri: string | null
}

/** The resolved Companion target a command is sent to (`findClient()`). */
export interface ClientTarget {
  name: string | null
  machineIdentifier: string | null
  /** The player's DIRECT Companion endpoint, or null to relay via the Plex server. */
  uri: string | null
}

/** One plex.tv device row, before `playerDevices()` flattens it. */
interface PlexTvDeviceRow {
  name?: string | null
  clientIdentifier?: string | null
  provides?: string | null
  connections?: { uri?: string | null }[] | null
}

/** One audio/video stream on a Part. `streamType` is 2 for audio, and Plex has shipped it
 * both as a number and as a string, which is why the runtime check tests for both. */
interface PlexStream {
  id?: number | string
  streamType?: number | string
  language?: string
  languageCode?: string
}

interface PlexPart {
  id?: number | string | null
  Stream?: PlexStream[]
}

/** The Metadata fields the playback + resume paths read. A superset of no shared type:
 * `PlexMetadata` in types.ts is the ENGINE's view and carries neither `Player` nor `Media`. */
interface PlaybackMetadata {
  title?: string
  grandparentTitle?: string
  duration?: number
  ratingKey?: string | number
  /** Present when an item in the play queue comes from a different Plex server. */
  source?: string
  viewOffset?: number
  Player?: {
    machineIdentifier?: string
    title?: string
    state?: string
  }
  User?: { id?: unknown; title?: unknown }
  Media?: { Part?: PlexPart[] }[]
}

/** The `MediaContainer` fields this file reads, across all four of its endpoints. */
interface PlaybackContainer {
  size?: number
  playQueueID?: number | string
  /** Where the viewer is IN the queue — the index of the selected item. Top-up measures
   *  what is left from here, never from the queue's length alone. */
  playQueueSelectedItemOffset?: number
  Metadata?: PlaybackMetadata[]
  /** `/clients` answers with one or the other depending on server version. */
  Server?: { name?: string; machineIdentifier?: string }[]
  Device?: { name?: string; machineIdentifier?: string }[]
}

/** `plexReq()`'s return: parsed JSON, or `{_raw}` when the body was not JSON. */
interface PlexReqJson {
  MediaContainer?: PlaybackContainer
  _raw?: string
}

/** A stored lineup item, or the legacy bare rating key accepted by public helpers. */
export type PlexQueueItemInput =
  | string
  | number
  | {
      ratingKey: PlexPlayItem["ratingKey"]
      plexServer?: string | null
    }

interface PlexQueueItemRef {
  ratingKey: string
  plexServer: string | null
}

interface PlayQueueHost {
  machineIdentifier: string
  apiBaseUrl: string
  streamBaseUrl: string
  token: string
  hasSharedItems?: boolean
}

const playQueueHosts = new Map<string, PlayQueueHost>()
// The Now-playing seek route supplies a device/offset, while the resume watcher also
// supplies its queue. Keep the last accepted modern queue per resolved player so both
// paths can use the same guarded seek without borrowing another device's queue.
const modernPlayerQueues = new Map<
  string,
  { id: number | string; userUuid: string | null }
>()
function playerQueueKey(
  client: ClientTarget | null,
): string | null {
  return client?.machineIdentifier
    ? `id:${client.machineIdentifier}`
    : client?.uri
      ? `uri:${client.uri}`
      : null
}
const sharedSessionAccess = new Map<
  string,
  {
    until: number
    access: Awaited<
      ReturnType<typeof plexServerAccessForProfile>
    >
  }
>()

async function sharedAccess(
  userUuid: string | null,
  serverId: string,
) {
  const key = `${userUuid || ""}:${serverId}`
  const cached = sharedSessionAccess.get(key)
  if (cached && cached.until > Date.now())
    return cached.access
  const access = await plexServerAccessForProfile(
    userUuid,
    serverId,
  ).catch(() => null)
  if (access)
    sharedSessionAccess.set(key, {
      access,
      until: Date.now() + 30_000,
    })
  return access
}

async function selectedSource(
  playQueueID: number | string | null | undefined,
  userUuid: string | null,
): Promise<{
  host: string
  token: string
  machineIdentifier: string
} | null> {
  if (
    playQueueID == null ||
    !playQueueHosts.get(String(playQueueID))?.hasSharedItems
  )
    return null
  const queue = await readPlayQueue(playQueueID)
  if (!queue)
    throw new Error("The mixed Plex queue is unavailable")
  const item = queue?.items[queue.selectedOffset]
  if (!item)
    throw new Error("The selected Plex item is unavailable")
  if (!item?.plexServer) return null
  const access = await sharedAccess(
    userUuid,
    item.plexServer,
  )
  if (!access)
    throw new Error(
      "The selected shared Plex server is unavailable",
    )
  return {
    host: access.baseUrl,
    token: access.token,
    machineIdentifier: access.id,
  }
}

function queueItemRef(
  item: PlexQueueItemInput,
): PlexQueueItemRef {
  if (item != null && typeof item === "object") {
    return {
      ratingKey: String(item.ratingKey),
      plexServer: item.plexServer
        ? String(item.plexServer)
        : null,
    }
  }
  return { ratingKey: String(item), plexServer: null }
}

function queueItemRefs(
  items: readonly PlexQueueItemInput[] | null | undefined,
): PlexQueueItemRef[] {
  return (items || [])
    .map(queueItemRef)
    .filter(
      (item) =>
        item.ratingKey && item.ratingKey !== "undefined",
    )
}

function queueSourceUri(
  machineId: string,
  ratingKeys: readonly string[],
): string {
  return `server://${machineId}/com.plexapp.plugins.library/library/metadata/${ratingKeys.join(",")}`
}

function sourceId(
  source: string | null | undefined,
): string | null {
  const match = /^server:\/\/([^/]+)\//.exec(
    String(source || ""),
  )
  return match?.[1] ?? null
}

function queueGroups(
  items: readonly PlexQueueItemRef[],
  fallbackServer: string,
): {
  server: string
  ratingKeys: string[]
}[] {
  const groups: { server: string; ratingKeys: string[] }[] =
    []
  for (const item of items) {
    const server = item.plexServer || fallbackServer
    const tail = groups[groups.length - 1]
    if (tail?.server === server)
      tail.ratingKeys.push(item.ratingKey)
    else
      groups.push({ server, ratingKeys: [item.ratingKey] })
  }
  return groups
}

async function playQueueHost(
  first: PlexQueueItemRef,
  userUuid: string | null,
  localToken: string,
): Promise<PlayQueueHost> {
  const localId = await machineIdentifier()
  if (!first.plexServer || first.plexServer === localId) {
    return {
      machineIdentifier: localId,
      apiBaseUrl: PLEX_URL,
      streamBaseUrl: PLEX_LOCAL_URL,
      token: localToken,
    }
  }
  const access = await plexServerAccessForProfile(
    userUuid,
    first.plexServer,
  )
  if (!access)
    throw new Error(
      "The selected Plex profile cannot reach the first item's server",
    )
  return {
    machineIdentifier: access.id,
    apiBaseUrl: access.baseUrl,
    streamBaseUrl: access.baseUrl,
    token: access.token,
  }
}

/**
 * `e.name` for a caught value, matching the original `e && e.name ? e.name : 'Error'`
 * exactly — including for a thrown non-Error object that happens to carry a `name`.
 */
function errName(error: unknown): string {
  if (error != null && typeof error === "object") {
    const name = (error as { name?: unknown }).name
    if (name) return String(name)
  }
  return "Error"
}

// Dedicated undici agent for Companion + playQueue POSTs, which go only to LAN hosts.
// Companion is on the player (often plain HTTP, sometimes self-signed TLS if proxied), and a
// LAN Plex server cert is often self-signed. Same scoped rejectUnauthorized:false rule as
// plex.ts. plex.tv never uses this agent: it goes through `plexTv.ts` with full checks.
const agent = new Agent({
  keepAliveTimeout: 30_000,
  connections: 8,
  connect: { rejectUnauthorized: false },
})

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

// --- Companion readiness ----------------------------------------------------- //

// Is the Plex Companion endpoint (host:32500) accepting a TCP connection right now?
// playMedia lands on the client's Companion server; when Plex is closed or mid-navigation
// that port isn't listening and the GET fails with ECONNREFUSED, which used to kill the
// scan with nothing playing. The FSM (driver.js) probes this immediately before firing
// play so it can re-open Plex and retry instead. A cheap connect-and-drop — proves the
// port is up without sending a request.
export async function companionReady(
  host: string | null = null,
  port: number | string | null = null,
  timeout: number | null = null,
): Promise<boolean> {
  const targetHost = host || SHIELD_IP
  const targetPort = Number(port || COMPANION_PORT)
  const timeoutSeconds =
    timeout == null
      ? PLAYBACK_FSM_COMPANION_TIMEOUT
      : timeout
  const timeoutMs = Math.max(
    50,
    Math.floor(Number(timeoutSeconds) * 1000),
  )
  return new Promise<boolean>((resolve) => {
    const sock = new net.Socket()
    let isSettled = false
    const done = (isOk: boolean): void => {
      if (isSettled) return
      isSettled = true
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
      resolve(isOk)
    }
    sock.setTimeout(timeoutMs)
    sock.once("connect", () => done(true))
    sock.once("timeout", () => done(false))
    sock.once("error", () => done(false))
    try {
      sock.connect(targetPort, targetHost)
    } catch {
      done(false)
    }
  })
}

// --- the Companion command id ------------------------------------------------- //

/**
 * The next `commandID` for a Companion command, as a string.
 *
 * Every command this file sent carried a hardcoded `commandID=1`. Companion's contract is a
 * MONOTONICALLY INCREASING id per controlling client (`X-Plex-Client-Identifier`) — it is how
 * the player orders commands and how it addresses the reply back over the subscription
 * channel. Every other Companion controller increments it; this one repeated itself.
 *
 * It has never produced a visible failure, because this app has only ever sent isolated
 * commands with a person's reaction time between them. A repeated id is only ambiguous when
 * two commands are in flight close together, and nothing here did that. It is fixed now
 * rather than later because it is three lines, it costs nothing, and the first caller to send
 * two commands back to back would inherit the bug rather than discover it.
 *
 * Per PROCESS, not per session: the id is scoped to our client identifier, which is a
 * constant for the whole process, so a per-session counter would restart and go backwards.
 */
let _commandId = 0
function nextCommandId(): string {
  _commandId += 1
  return String(_commandId)
}

/** Test seam: restart the counter (unit tests assert the sequence, not the absolute value). */
export function _resetCommandId(): void {
  _commandId = 0
}

// --- machine identifier + companion target (helpers that lived on plex.py) --- //

let _machineId: string | null = null

// The server's machineIdentifier (needed to build playQueue URIs + playMedia params).
export async function machineIdentifier(): Promise<string> {
  if (_machineId) return _machineId
  try {
    const data = (await plexGet("/")) as {
      MediaContainer?: { machineIdentifier?: string }
    } | null
    _machineId =
      data?.MediaContainer?.machineIdentifier || ""
  } catch {
    _machineId = ""
  }
  // `?? ''` is for the compiler only: both branches above assign a string, but an `await`
  // discards the narrowing on a module-scoped `let`.
  return _machineId ?? ""
}

// Test seam: clear the cached machine id (unit tests / after a PMS rebuild).
export function _resetMachineIdentifier(): void {
  _machineId = null
}

// name|machineId -> the plex.tv row that answered for it.
const _companionTarget = new Map<string, PlayerDevice>()
// name|machineId -> the epoch ms at which a MISS stops being believed. See
// COMPANION_MISS_TTL_MS: only the hit was ever memoised, so a player advertising no
// connection re-asked plex.tv on every single call that needed a target.
const _companionMiss = new Map<string, number>()

// Every plex.tv device advertising as a player, as [{name, machineIdentifier, uri}].
// Port of the retired queue_builder/plex.py `player_devices()` (deleted with the Python
// service in #60), which the Node port never carried over — that omission is why the MQTT
// device registry has been Shield-only and the web UI's "Play on ▾" dropdown was reading
// stale retained ghosts (docs/queuepilot-mqtt-cutover.md, "The device-registry gap").
//
// TWO callers, deliberately one implementation: devices.js announces this list, and
// companionTarget below picks one row out of it. Writing the plex.tv call twice is how the
// two would drift on a Plex API change.
//
// `uri` is null for a player advertising no connection (Plex Dash does this) — such a device
// is still announceable and still castable by name, so it is NOT filtered out here; the
// caller decides whether it needs a direct endpoint. Throws on a plex.tv failure so callers
// can tell "no players" from "could not ask".
export async function playerDevices(): Promise<
  PlayerDevice[]
> {
  const devices = await plextv<
    PlexTvDeviceRow[] | { devices?: PlexTvDeviceRow[] }
  >("/api/v2/devices", PLEX_TOKEN)
  const rows: PlexTvDeviceRow[] = Array.isArray(devices)
    ? devices
    : devices.devices || []
  return rows
    .filter((row) =>
      String(row.provides || "").includes("player"),
    )
    .map((row) => ({
      name: row.name || null,
      machineIdentifier: row.clientIdentifier || null,
      uri:
        (row.connections || [])
          .map((connection) => connection.uri)
          .find(Boolean) || null,
    }))
}

// Resolve a player's DIRECT Plex Companion endpoint (http://<ip>:32500) via plex.tv.
// The local server's /clients only lists GDM-discovered players, which never reaches the
// Shield here — so ask plex.tv and talk to the player directly. Cached per key.
export async function companionTarget(
  name: string | null,
  machineId = "",
  {
    now = Date.now,
    missTtlMs = COMPANION_MISS_TTL_MS,
  }: {
    now?: () => number
    missTtlMs?: number
  } = {},
): Promise<PlayerDevice | null> {
  const key = machineId || name || ""
  if (!key) return null
  if (_companionTarget.has(key))
    return _companionTarget.get(key) ?? null
  // A MISS is cached too, briefly. Without this, a player that is not advertising a
  // connection — the state Plex is in while it navigates, which is precisely when the next
  // seek is about to be due — costs a plex.tv WAN round trip on every poll, every seek and
  // every transport verb. The TTL is short so the client coming back online is still noticed
  // quickly; the cost of being wrong for a few seconds is one extra fallback, not a failure.
  const missUntil = _companionMiss.get(key)
  if (missUntil != null && missUntil > now()) return null
  let rows: PlayerDevice[]
  try {
    rows = await playerDevices()
  } catch {
    // A network/plex.tv hiccup is NOT cached as a miss: "could not ask" and "asked, and it is
    // not there" are different answers, and remembering the first would extend an outage.
    return null // caller falls back
  }
  for (const row of rows) {
    if (machineId && row.machineIdentifier !== machineId)
      continue
    if (!machineId && row.name !== name) continue
    // This caller DOES need a direct endpoint — playMedia is sent to `uri`.
    if (!row.uri) continue
    _companionMiss.delete(key)
    _companionTarget.set(key, row)
    return row
  }
  _companionMiss.set(key, now() + Math.max(0, missTtlMs))
  return null
}

export function _resetCompanionTarget(): void {
  _companionTarget.clear()
  _companionMiss.clear()
}

// --- HTTP helpers ------------------------------------------------------------ //

async function playToken(
  setName: string | null = null,
  userUuid: string | null = null,
): Promise<string> {
  // Token used to build/drive playback: the ACTIVE BINDING's managed-user account token.
  //
  // `userUuid` is the binding session.js already resolved for this scan
  // (routing.bindingFor(cfg, profileTitle)) and it MUST win over the set's top-level
  // user_uuid, which routing.loadSets only mirrors from `profiles[0]` — the DEFAULT
  // binding. On a multi-profile channel (movies / shows / shorts: Younger Kids, then
  // Older Kids) reading the mirror built every playQueue as Younger Kids no matter which
  // profile was picked, and the Younger Kids account cannot see PG titles, so the queue
  // came back EMPTY. Companion still answers 200, so it reported `played: true` and the
  // Shield sat there. Only the binding token is correct here.
  if (userUuid) {
    try {
      const tok = await accountToken(userUuid)
      if (tok) return tok
    } catch {
      /* fall through to the set default, then admin */
    }
  }
  if (setName) {
    try {
      const cfg = await getSet(setName)
      if (cfg?.user_uuid) {
        const tok = await accountToken(cfg.user_uuid)
        if (tok) return tok
      }
    } catch {
      /* fall through to admin */
    }
  }
  return PLEX_TOKEN
}

// Low-level request against Plex server or a Companion host. Returns parsed JSON or {_raw}.
// Companion answers 200 with body "Failure: 200 OK" even when playback DOES start — only
// status is a usable success signal. Throws on non-2xx with .plexStatus / .code.
async function plexReq(
  method: "GET" | "POST" | "PUT",
  path: string,
  {
    token = null,
    host = null,
    extraHeaders = null,
    timeoutMs = 60_000,
  }: {
    token?: string | null
    host?: string | null
    extraHeaders?: Record<string, string> | null
    timeoutMs?: number
  } = {},
): Promise<PlexReqJson> {
  const base = (host || PLEX_URL).replace(/\/+$/, "")
  const url = base + path
  const headers: Record<string, string> = {
    "X-Plex-Token": token || PLEX_TOKEN,
    "X-Plex-Client-Identifier": CLIENT_ID,
    Accept: "application/json",
    ...(extraHeaders || {}),
  }
  if (deviceOperationCancelled())
    throw new Error("playback operation was replaced")
  const res = await request(url, {
    dispatcher: agent,
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.body.text()
  if (res.statusCode >= 400) {
    // PlexError carries BOTH `plexStatus` and the numeric `code` mirror the original set by
    // hand — see errors.ts for why the numeric `code` must not be merged with Node's string
    // errno `code` that driver.js's connection-refused matching walks.
    throw new PlexError(res.statusCode, path)
  }
  if (!text) return {}
  try {
    return JSON.parse(text) as PlexReqJson
  } catch {
    return { _raw: text }
  }
}

// --- find client / create playQueue ------------------------------------------ //

// Return the target player as {name, machineIdentifier, uri}, or null.
// `device` (from the MQTT device registry, via a start command's `target`) overrides the
// env-default Shield. `uri` is the player's DIRECT Companion endpoint; commands go
// straight to it rather than being relayed by the server.
export async function findClient(
  device: Device | null = null,
): Promise<ClientTarget | null> {
  if (device) {
    if (device.uri) {
      return {
        name: device.name,
        machineIdentifier: device.machineIdentifier,
        uri: String(device.uri).replace(/\/+$/, ""),
      }
    }
    return companionTarget(
      device.name || "",
      device.machineIdentifier || "",
    )
  }
  if (SHIELD_CLIENT_URI) {
    return {
      name: SHIELD_CLIENT_NAME,
      machineIdentifier: SHIELD_CLIENT_MACHINE_ID,
      uri: SHIELD_CLIENT_URI.replace(/\/+$/, ""),
    }
  }
  const target = await companionTarget(
    SHIELD_CLIENT_NAME,
    SHIELD_CLIENT_MACHINE_ID,
  )
  if (target) return target
  // Last-resort: local /clients (usually empty for the Shield — kept for parity).
  try {
    const mc: PlaybackContainer =
      (await plexReq("GET", "/clients")).MediaContainer ||
      {}
    const clients = mc.Server || mc.Device || []
    const wantId = SHIELD_CLIENT_MACHINE_ID
    const wantName = (
      SHIELD_CLIENT_NAME || ""
    ).toLowerCase()
    for (const client of clients) {
      if (
        (wantId && client.machineIdentifier === wantId) ||
        (wantName &&
          String(client.name || "")
            .toLowerCase()
            .includes(wantName))
      ) {
        return {
          name: client.name ?? null,
          machineIdentifier:
            client.machineIdentifier ?? null,
          uri: null,
        }
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

// Create a video playQueue from an ordered list of ratingKeys; return its id.
// QueuePilot owns selection and refill. Plex continuous mode expands a single episode
// into its series and bypasses the mixed lineup, skipped items, and playback length.
export async function createPlayQueue(
  items: PlexQueueItemInput[] | null | undefined,
  {
    token = null,
    host = null,
    machineIdentifier: queueHostId = null,
    streamBaseUrl = null,
  }: {
    token?: string | null
    host?: string | null
    machineIdentifier?: string | null
    streamBaseUrl?: string | null
  } = {},
): Promise<number | string | null> {
  const refs = queueItemRefs(items)
  if (!refs.length) return null
  const mid = queueHostId || (await machineIdentifier())
  const groups = queueGroups(refs, mid)
  const first = defined(groups[0])
  const params = new URLSearchParams({
    type: "video",
    uri: queueSourceUri(first.server, first.ratingKeys),
    continuous: "0",
    "X-Plex-Client-Identifier": CLIENT_ID,
  })
  const data = await plexReq(
    "POST",
    `/playQueues?${params}`,
    {
      token,
      host,
    },
  )
  const mc: PlaybackContainer = data?.MediaContainer || {}
  // An EMPTY queue is a hard failure, not a playable one. Plex answers 200 for a playQueue
  // built from ratingKeys this token cannot see (a managed account whose library filter hides
  // them), and drops them silently — size 0. Pushing that at the Shield "succeeds": Companion
  // returns 200, `played: true` is published, and nothing plays, with no error anywhere. That
  // is how the wrong-token bug above stayed invisible. Throw so playRatingKeys reports it.
  if (!mc.size) {
    throw new Error(
      `Plex built an EMPTY playQueue for ${refs.length} item(s) — this profile's account ` +
        "cannot see them",
    )
  }
  const playQueueID = mc.playQueueID ?? null
  if (playQueueID == null) return null
  for (const group of groups.slice(1)) {
    const append = new URLSearchParams({
      uri: queueSourceUri(group.server, group.ratingKeys),
      "X-Plex-Client-Identifier": CLIENT_ID,
    })
    await plexReq(
      "PUT",
      `/playQueues/${playQueueID}?${append}`,
      { token, host },
    )
  }
  playQueueHosts.set(String(playQueueID), {
    machineIdentifier: mid,
    apiBaseUrl: host || PLEX_URL,
    streamBaseUrl: streamBaseUrl || host || PLEX_LOCAL_URL,
    token: token || PLEX_TOKEN,
    hasSharedItems: refs.some((item) =>
      Boolean(item.plexServer),
    ),
  })
  return playQueueID
}

/**
 * Read a live playQueue: its ordered ratingKeys and where the viewer is in it.
 *
 * The ONLY honest source for "how much is left" — the lineup this service built is what it
 * SENT, and the viewer has been skipping around in it since. Top-up decides on this, never on
 * `SESSION.queue`.
 */
export async function readPlayQueue(
  pqId: number | string,
  {
    token = null,
    host = null,
  }: { token?: string | null; host?: string | null } = {},
): Promise<{
  ratingKeys: string[]
  items: PlexQueueItemRef[]
  selectedOffset: number
  remaining: number
} | null> {
  const remembered = playQueueHosts.get(String(pqId))
  const requestToken = remembered?.token ?? token
  const requestHost = remembered?.apiBaseUrl ?? host
  const params = new URLSearchParams({
    "X-Plex-Client-Identifier": CLIENT_ID,
  })
  let data: PlexReqJson
  try {
    data = await plexReq(
      "GET",
      `/playQueues/${pqId}?${params}`,
      { token: requestToken, host: requestHost },
    )
  } catch {
    // A playQueue Plex has forgotten (server restart, expiry) is not an error worth throwing
    // at a background tick — it means "there is nothing to top up", which is the caller's
    // normal no-op path.
    return null
  }
  const mc: PlaybackContainer = data?.MediaContainer || {}
  const rows = mc.Metadata || []
  const ratingKeys = rows.map((row) =>
    String(row.ratingKey),
  )
  const localId = await machineIdentifier()
  const hostId = remembered?.machineIdentifier ?? localId
  const items = rows.map((row) => {
    const server = sourceId(row.source) || hostId
    return {
      ratingKey: String(row.ratingKey),
      plexServer: server === localId ? null : server,
    }
  })
  const selectedOffset =
    Number(mc.playQueueSelectedItemOffset ?? 0) || 0
  return {
    ratingKeys,
    items,
    selectedOffset,
    remaining: Math.max(
      0,
      ratingKeys.length - selectedOffset - 1,
    ),
  }
}

/**
 * Append items to a LIVE playQueue, keeping its id — so a top-up never interrupts playback.
 *
 * ⚠️ These are "Play Next" semantics, not "Add to Queue". Verified against this server
 * (e2e/spike-playqueue-extend.ts, 2026-08-17): `PUT /playQueues/{id}?uri=…` inserts
 * immediately AFTER the currently-selected item, and `next=0` / `next=1` / omitting `next`
 * all behave identically — there is no append-at-end spelling. Successive adds DO chain
 * correctly (Plex tracks `playQueueLastAddedItemID`), so a batch keeps its order.
 *
 * That is why top-up waits for TOPUP_AT: at three items left there is almost no tail for the
 * new items to jump ahead of, and a rotation channel's tail is a shuffle anyway. Do not
 * "fix" this by rebuilding the queue — a new playQueue restarts playback, which is the exact
 * hiccup this whole path exists to avoid.
 */
export async function extendPlayQueue(
  pqId: number | string,
  items: PlexQueueItemInput[] | null | undefined,
  {
    token = null,
    host = null,
  }: { token?: string | null; host?: string | null } = {},
): Promise<number | null> {
  const refs = queueItemRefs(items)
  if (!refs.length) return 0
  const remembered = playQueueHosts.get(String(pqId))
  if (
    remembered &&
    refs.some((item) => Boolean(item.plexServer))
  ) {
    remembered.hasSharedItems = true
  }
  const mid =
    remembered?.machineIdentifier ??
    (await machineIdentifier())
  const requestToken = remembered?.token ?? token
  const requestHost = remembered?.apiBaseUrl ?? host
  let size: number | null = null
  for (const group of queueGroups(refs, mid)) {
    const params = new URLSearchParams({
      uri: queueSourceUri(group.server, group.ratingKeys),
      "X-Plex-Client-Identifier": CLIENT_ID,
    })
    const data = await plexReq(
      "PUT",
      `/playQueues/${pqId}?${params}`,
      {
        token: requestToken,
        host: requestHost,
      },
    )
    const mc: PlaybackContainer = data?.MediaContainer || {}
    size = mc.size ?? size
  }
  // Plex answers 200 with the queue's new size. Reported so the caller can log what actually
  // landed rather than what it asked for — the create path already learned that Plex silently
  // drops keys a token cannot see.
  return size
}

// --- audio language (best-effort, both paths) -------------------------------- //

// Select the `lang` audio stream on each queued item so it plays in that language
// (e.g. anime in Japanese, audio_language: "jpn"). Sets the SELECTED stream server-side
// under the set's account token — persists as that account's preference (acceptable:
// the account is the set's dedicated profile). Fully guarded.
async function applyAudioLanguage(
  ratingKeys: (string | number)[] | null | undefined,
  token: string,
  lang: string | null | undefined,
  host: string | null = null,
): Promise<void> {
  if (!lang || !ratingKeys?.length) return
  const want = String(lang).trim().toLowerCase()
  for (const rk of ratingKeys) {
    try {
      const data = await plexReq(
        "GET",
        `/library/metadata/${rk}?includeBandwidths=1`,
        { token, host },
      )
      const item = (data.MediaContainer?.Metadata || [])[0]
      if (!item) continue
      for (const media of item.Media || []) {
        for (const part of media.Part || []) {
          const streams = (part.Stream || []).filter(
            (stream) =>
              stream.streamType === 2 ||
              stream.streamType === "2",
          )
          const match = streams.find((stream) => {
            const code = String(
              stream.languageCode || "",
            ).toLowerCase()
            const name = String(
              stream.language || "",
            ).toLowerCase()
            return (
              want === code ||
              want === name ||
              code.startsWith(want) ||
              name.startsWith(want) ||
              code.includes(want) ||
              name.includes(want)
            )
          })
          if (match && part.id != null) {
            // Standard Plex put for selected audio stream on a part.
            await plexReq(
              "PUT",
              `/library/parts/${part.id}?audioStreamID=${match.id}&allParts=1`,
              { token, host },
            )
          }
        }
      }
    } catch {
      /* per-item best-effort; keep going */
    }
  }
}

// --- cast path (sidecar only) ------------------------------------------------ //

// CAST is retired from this process: publish to the cast_sidecar MQTT topic, or return a
// clear error if MQTT isn't wired. Never runs pychromecast / plexapi here.
export async function castPlay(
  ratingKeys: (string | number)[] | null | undefined,
  setName: string | null = null,
  castName: string | null = null,
  offset: number | string | null = 0,
): Promise<PlaybackResult> {
  const result: PlaybackResult = {
    queued: (ratingKeys || []).length,
    played: false,
    mode: "cast",
    client: castName || SHIELD_CAST_NAME || null,
  }
  if (!ratingKeys?.length) {
    result.error = "nothing to play"
    return result
  }

  const payload = {
    rating_keys: ratingKeys.map(String),
    set: setName || null,
    cast_name: castName || SHIELD_CAST_NAME || null,
    offset: intOffset(offset),
  }

  if (!MQTT_HOST) {
    result.error =
      "cast mode is handled by cast_sidecar — set MQTT_HOST so we can publish to " +
      `${T_CMD_CAST_PLAY}, or use PLAYBACK_MODE=client`
    return result
  }

  try {
    // Lazy import so unit tests that never touch cast don't need a live broker.
    const mqtt = await import("mqtt")
    await new Promise<void>((resolve, reject) => {
      const mqttClient = mqtt.connect({
        host: MQTT_HOST,
        port: MQTT_PORT,
        protocol: MQTT_PORT === 8883 ? "mqtts" : "mqtt",
        username: MQTT_USER,
        password: MQTT_PASS,
        reconnectPeriod: 0,
        connectTimeout: 5000,
      })
      const fail = (error: unknown): void => {
        try {
          mqttClient.end(true)
        } catch {
          /* ignore */
        }
        reject(
          error instanceof Error
            ? error
            : new Error(errMessage(error)),
        )
      }
      const timer = setTimeout(
        () => fail(new Error("MQTT connect timed out")),
        6000,
      )
      mqttClient.on("error", fail)
      // Bound to this start, because the socket's events may run outside its scope.
      const isStartCancelled = AsyncResource.bind(
        deviceOperationCancelled,
      )
      mqttClient.on("connect", () => {
        if (isStartCancelled()) {
          clearTimeout(timer)
          fail(new Error("playback operation was replaced"))
          return
        }
        mqttClient.publish(
          T_CMD_CAST_PLAY,
          JSON.stringify(payload),
          { qos: 1 },
          (err) => {
            clearTimeout(timer)
            try {
              mqttClient.end(true)
            } catch {
              /* ignore */
            }
            if (err) reject(err)
            else resolve()
          },
        )
      })
    })
    // Delegated — the sidecar owns played/scrobble. Surface as played=true so callers
    // that only check that bit don't treat a successful handoff as failure; diag fields
    // make the handoff explicit for logs/state.
    result.played = true
    result.delegated = true
    result.topic = T_CMD_CAST_PLAY
    return result
  } catch (error) {
    result.error =
      `cast_sidecar MQTT publish failed (${errMessage(error)}). ` +
      `Ensure cast_sidecar is subscribed to ${T_CMD_CAST_PLAY}, or use PLAYBACK_MODE=client.`
    return result
  }
}

function intOffset(
  offset: number | string | null | undefined,
): number {
  const parsed = Number(offset || 0)
  return Number.isFinite(parsed)
    ? Math.max(0, Math.floor(parsed))
    : 0
}

// --- playRatingKeys (client is the live path) -------------------------------- //

// Play the queue on the target player. Dispatches on the device's mode (registry entry
// via start command `target`), else PLAYBACK_MODE on the env-default Shield.
//
// "client" → remote-control the player's Plex app via Companion playMedia.
// "cast"   → MQTT to cast_sidecar (per-account Plex Cast lives there).
//
// `offset` (ms) is the resume point for the FIRST queued item — non-zero only for a
// curated queue whose lead item was started but not finished.
// What the SERVER says is playing on our target player, as {ratingKey, viewOffset} or null.
//
// This is what resume.js READS. The retained now-playing topic now says WHEN to read it (a
// push, rather than a fixed cadence), but it is still not what we read: its HA source was
// measured reporting `{"state":"playing", "ratingKey":null}` on this setup — a playing state
// it cannot name — and it carries no position we would trust to decide whether an item is
// still near its start. /status/sessions names the episode and gives its position, so it
// stays the authority and the fallback trigger both.
export async function currentSession({
  device = null,
  client = null,
  timeoutMs = RESUME_POLL_TIMEOUT_MS,
  playQueueID = null,
  userUuid = null,
  isTelemetryIncluded = false,
  isThrowingOnError = false,
}: {
  device?: Device | null
  /**
   * The target resolved ONCE at arm time. Without it this re-ran `findClient()` on every
   * tick, which on a player advertising no connection was a plex.tv WAN round trip per
   * poll. Null falls back to resolving it here, so every other caller is unchanged.
   */
  client?: ClientTarget | null
  timeoutMs?: number
  playQueueID?: number | string | null
  userUuid?: string | null
  isTelemetryIncluded?: boolean
  isThrowingOnError?: boolean
} = {}): Promise<CurrentSession | null> {
  let data: PlexReqJson
  try {
    const source = await selectedSource(
      playQueueID,
      userUuid,
    )
    // ADMIN token, deliberately — NOT the set's account token. /status/sessions returns an
    // EMPTY container for a managed user, so querying as the set's profile makes every session
    // invisible and the resume watcher silently does nothing. Measured on the live deploy while
    // a kids' episode was playing:
    //   currentSession({})                -> {"ratingKey":"359877","viewOffset":19485}
    //   currentSession({setName:'shows'}) -> null
    // The seek itself still goes out under the play token, matching playMedia.
    // `timeoutMs` is the poll path's own, far shorter than plexReq's 60 s default. The
    // watcher swallows a throw and skips the tick, so a request that will not answer within
    // one poll interval is worth abandoning — the next tick is seconds away.
    data = await plexReq("GET", "/status/sessions", {
      token: source?.token ?? (await playToken(null)),
      host: source?.host ?? null,
      timeoutMs,
    })
  } catch (error) {
    if (isThrowingOnError) throw error
    return null
  }
  const md = data?.MediaContainer?.Metadata || []
  if (!md.length) return null
  // Prefer the session on OUR player — the house has other clients, and seeking off the back of
  // someone else's playback would be a genuinely bad bug.
  let wanted: ClientTarget | null = client
  if (!wanted) {
    try {
      wanted = await findClient(device)
    } catch {
      wanted = null
    }
  }
  if (device && !wanted) return null
  const mine = md.find((candidate) => {
    if (!wanted) return true
    return sessionBelongsTo(candidate, wanted)
  })
  const session = mine || (wanted ? null : md[0])
  if (!session) return null
  if (!isTelemetryIncluded)
    return {
      ratingKey: String(session.ratingKey),
      viewOffset: Number(session.viewOffset || 0),
    }
  return {
    ratingKey: String(session.ratingKey),
    viewOffset: Number(session.viewOffset || 0),
    state: session.Player?.state || "playing",
    title: session.title || "",
    show: session.grandparentTitle || "",
    duration: Number(session.duration || 0),
  }
}

// --- the active-session account observation + post-play audit --------------------------- //
//
// The ONE fact this system could never read back: which Plex Home profile the Shield is
// signed into. `profiles.waitForProfile()` infers it from a PMS DEBUG line keyed on
// SHIELD_IP; `adb.selectedProfile()` only reports which picker TILE is highlighted, and the
// picker is gone the moment it matters. So `adb.switchTo()` reports success on the CENTER
// keypress and the gate has always taken that on trust.
//
// Once something is PLAYING there is a direct answer. `/status/sessions` stamps every live
// session with the `User` whose token owns it — and that account IS the one Plex will
// scrobble to, which is the only definition of "the right profile" that ever mattered.
//
// It serves two different moments. Before a new handoff, an EXISTING session can prove the
// player is already on the required account and avoid the picker. After a handoff, polling
// waits for the NEW session and stops it if it landed on the wrong account. An idle player
// still exposes no account, so that case needs a prior trusted observation or the picker.
// (docs/decisions/2026-08-21-the-profile-gate-verifies-the-account-plex-is-playing-as.md)

function configuredSessionTarget(
  device: Device | null,
): ClientTarget | null {
  const machineIdentifier = device
    ? device.machineIdentifier || null
    : SHIELD_CLIENT_MACHINE_ID || null
  const name = device
    ? device.name || null
    : SHIELD_CLIENT_NAME || null
  if (!machineIdentifier && !name) return null
  return {
    machineIdentifier,
    name,
    uri: device ? device.uri : SHIELD_CLIENT_URI || null,
  }
}

async function sessionTarget(
  device: Device | null,
): Promise<ClientTarget | null> {
  // Matching a PMS session needs only the configured identity. Do not make a plex.tv device
  // lookup part of the fast path when the target's machine id or name is already known.
  const configured = configuredSessionTarget(device)
  if (configured) return configured
  try {
    return await findClient(device)
  } catch {
    return null
  }
}

function sessionBelongsTo(
  session: PlaybackMetadata,
  wanted: ClientTarget,
): boolean {
  const player = session.Player || {}
  if (wanted.machineIdentifier)
    return (
      player.machineIdentifier === wanted.machineIdentifier
    )
  return Boolean(
    wanted.name && player.title === wanted.name,
  )
}

async function readAccountForTarget(
  wanted: ClientTarget,
  timeoutMs: number,
  source: { host: string; token: string } | null = null,
): Promise<AccountObservation> {
  let data: PlexReqJson
  try {
    // ADMIN token. A managed-user token receives an EMPTY /status/sessions container and
    // therefore cannot reveal that the player is actually using another account.
    data = await plexReq("GET", "/status/sessions", {
      token: source?.token ?? PLEX_TOKEN,
      host: source?.host ?? null,
      timeoutMs,
    })
  } catch (error) {
    return {
      accountId: null,
      title: null,
      hasSession: false,
      reason: `/status/sessions unreadable: ${errMessage(error)}`,
    }
  }

  const sessions = data.MediaContainer?.Metadata || []
  const mine = sessions.find((session) =>
    sessionBelongsTo(session, wanted),
  )
  if (!mine) {
    return {
      accountId: null,
      title: null,
      hasSession: false,
      reason: "no active session on the target player",
    }
  }

  const parsed = parseInt(String(mine.User?.id), 10)
  const accountId = Number.isFinite(parsed) ? parsed : null
  const title =
    mine.User?.title != null
      ? String(mine.User.title)
      : null
  if (accountId == null) {
    return {
      accountId: null,
      title,
      hasSession: true,
      reason: "target session carries no User id",
    }
  }
  return { accountId, title, hasSession: true }
}

/**
 * Read the account on the target player's EXISTING session once, without waiting for a new
 * session. This is the cheap pre-switch fast path. A null account means "no proof", never
 * "the player is signed out".
 */
export async function currentAccount({
  device = null,
  timeoutMs = 1_000,
}: {
  device?: Device | null
  timeoutMs?: number
} = {}): Promise<AccountObservation> {
  const wanted = await sessionTarget(device)
  if (!wanted) {
    return {
      accountId: null,
      title: null,
      hasSession: false,
      reason: "target player identity is unavailable",
    }
  }
  return readAccountForTarget(
    wanted,
    Math.max(1, timeoutMs),
  )
}

/**
 * Did the play TAKE, and who is Plex playing as? Waits for a session on our client, then
 * compares its account with `expectAccountId` (the bound `binding.account_id`). A null
 * `expectAccountId` still waits for the session — that is the proof the push became
 * playback — and abstains only on the account comparison.
 *
 * Polls, because a session does not appear the instant Companion answers 200 — the client
 * still has to open the stream, and this Shield posts its first `playing` timeline ~15 s
 * after the push. Bounded by `timeoutMs` (default `PLAYBACK_SESSION_WAIT_SECONDS`); the
 * account comparison abstains rather than fails on timeout, and `hasSession: false` is the
 * caller's signal that nothing is playing.
 */
export async function verifyAccount(
  expectAccountId: number | null | undefined,
  {
    device = null,
    timeoutMs = PLAYBACK_SESSION_WAIT_SECONDS * 1000,
    pollMs = 1_000,
    sourceServer = null,
    userUuid = null,
  }: {
    device?: Device | null
    timeoutMs?: number
    pollMs?: number
    sourceServer?: string | null
    userUuid?: string | null
  } = {},
): Promise<AccountVerdict> {
  const wanted = await sessionTarget(device)
  if (!wanted) {
    return {
      isMismatch: false,
      accountId: null,
      title: null,
      hasSession: false,
      reason: "target player identity is unavailable",
    }
  }

  const deadline = Date.now() + Math.max(0, timeoutMs)
  let lastReason =
    "no session appeared on the target client"
  const sourceAccess = sourceServer
    ? await sharedAccess(userUuid, sourceServer)
    : null
  if (sourceServer && !sourceAccess) {
    return {
      isMismatch: false,
      accountId: null,
      title: null,
      hasSession: false,
      reason:
        "the shared Plex server is unavailable to this profile",
    }
  }
  const source = sourceAccess
    ? {
        host: sourceAccess.baseUrl,
        token: sourceAccess.token,
      }
    : null
  for (;;) {
    const observation = await readAccountForTarget(
      wanted,
      RESUME_POLL_TIMEOUT_MS,
      source,
    )
    if (observation.accountId != null) {
      return {
        isMismatch:
          !sourceServer &&
          expectAccountId != null &&
          observation.accountId !== Number(expectAccountId),
        accountId: observation.accountId,
        title: observation.title,
        hasSession: true,
      }
    }
    if (observation.hasSession) {
      // A session with no User id: the play took, the account is unknown. Abstain on the
      // comparison; do not keep polling for a stamp Plex is not going to add.
      return {
        isMismatch: false,
        accountId: null,
        title: observation.title,
        hasSession: true,
        reason: observation.reason,
      }
    }
    lastReason = observation.reason || lastReason
    // A cancelled start reads nothing more, so waiting for a session would only hold it open.
    if (
      Date.now() >= deadline ||
      deviceOperationCancelled()
    )
      break
    await sleep(Math.max(50, pollMs))
  }
  return {
    isMismatch: false,
    accountId: null,
    title: null,
    hasSession: false,
    reason: lastReason,
  }
}

/**
 * Stop playback on the target client. Used ONLY to abort a play that landed on the wrong
 * account — the one case where destroying playback is the correct outcome, because letting
 * it run writes somebody else's watch history.
 */
/**
 * One Companion transport verb against the target client.
 *
 * `stop`, `pause`, `play` and `skipNext` are the same GET with a different last path
 * segment, so they share this. `seekTo()` deliberately does NOT: it needs the server's
 * machineIdentifier and the BINDING's play token, because a seek is addressed to the
 * playQueue rather than to the player.
 *
 * Admin token, matching what the stop path has always sent. Companion routes by target
 * client identifier, not by who owns the session, so the admin token controls a managed
 * user's player — which is the whole point when a kids' queue is on screen.
 */
async function playerCommandOnDevice(
  verb: "stop" | "pause" | "play" | "skipNext",
  device: Device | null = null,
  // Only a person's button goes to QueuePilot TV when it is in front. The server's own commands
  // (the wrong-account stop, a stop-at advance) are about a Plex sitting and stay on Plex.
  {
    isViewerCommand = false,
  }: { isViewerCommand?: boolean } = {},
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  const inTvApp = isViewerCommand
    ? await adb.tvAppPlayerCommand(verb, device)
    : null
  if (inTvApp) return inTvApp
  if (await adb.usesModernPlayback(device))
    return adb.modernPlayerCommand(verb)
  const client = await findClient(device)
  if (!client)
    return { ok: false, error: "target client not found" }
  const params = new URLSearchParams({
    type: "video",
    "X-Plex-Target-Client-Identifier":
      client.machineIdentifier || "",
    "X-Plex-Client-Identifier": CLIENT_ID,
    commandID: nextCommandId(),
  })
  try {
    // Companion answers 200 with a "Failure: 200 OK" body even on success — status only,
    // exactly as seekTo() notes.
    await plexReq(
      "GET",
      `/player/playback/${verb}?${params}`,
      {
        token: PLEX_TOKEN,
        host: client.uri || null,
      },
    )
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errMessage(error) }
  }
}

export async function stopPlayback(
  device: Device | null = null,
): Promise<boolean> {
  const outcome = await playerCommand("stop", device)
  if (!outcome.ok && outcome.error)
    console.log(`[playback] stop failed: ${outcome.error}`)
  return outcome.ok
}

/**
 * Transport control from the web app's Now-playing bar.
 *
 * Returns the failure reason rather than a bare false, because unlike `stopPlayback()` —
 * whose only caller is the wrong-account kill, where nobody is watching — a human just
 * pressed this button and is owed a sentence when it does not work.
 *
 * Deliberately NOT the driver's retry loop. `drivePlay()` re-opens Plex and retries because
 * it is starting a session from an unknown state, possibly against a sleeping Shield. These
 * verbs only make sense while something is already on screen, so Plex is foreground and
 * Companion is up; a refusal here is real news, not a state to grind through.
 */
export async function transport(
  action: "stop" | "pause" | "resume" | "next",
  device: Device | null = null,
  // True for the web app's buttons: they reach QueuePilot TV when it plays the queue.
  options: { isViewerCommand?: boolean } = {},
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  // `resume` is Companion's `play`. The app's vocabulary is pause/resume because the bar
  // shows one toggle; Plex's is pause/play. Translate here, once.
  const verb =
    action === "resume"
      ? "play"
      : action === "next"
        ? "skipNext"
        : action
  const outcome = await playerCommand(verb, device, options)
  if (!outcome.ok)
    console.log(
      `[playback] ${action} failed: ${outcome.error}`,
    )
  return outcome
}

// Seek the target player to `offsetMs` via Companion. Same transport as playMedia.
//
// Why this exists: a Plex playQueue carries NO per-item resume point, and playMedia's `offset`
// applies only to the item it starts on. So every episode after the first restarts at 0:00 no
// matter what progress it has — verified on the Shield 2026-08-11 (an episode with a 3m09s
// marker began at 0:09). Seeking after the advance is the only way to honour the rest.
async function seekToOnDevice(
  offsetMs: number | string | null | undefined,
  {
    device = null,
    client = null,
    setName = null,
    userUuid = null,
    playQueueID = null,
  }: {
    device?: Device | null
    /** The target resolved once at arm time — see `currentSession()`. */
    client?: ClientTarget | null
    setName?: string | null
    userUuid?: string | null
    playQueueID?: number | string | null
  } = {},
): Promise<SeekResult> {
  const ms = intOffset(offsetMs)
  if (deviceOperationCancelled())
    return {
      seeked: false,
      error: "playback operation was replaced",
    }
  if (!(ms > 0))
    return { seeked: false, error: "nothing to seek to" }
  const target = client ?? (await findClient(device))
  if (!target)
    return {
      seeked: false,
      error: "target client not found",
    }
  if (await adb.usesModernPlayback(device)) {
    const rememberedPlayer = modernPlayerQueues.get(
      playerQueueKey(target) || "",
    )
    playQueueID ??= rememberedPlayer?.id ?? null
    userUuid ??= rememberedPlayer?.userUuid ?? null
    const remembered =
      playQueueID == null
        ? null
        : playQueueHosts.get(String(playQueueID))
    if (!remembered || playQueueID == null)
      return {
        seeked: false,
        error:
          "Plex queue context is unavailable for seeking",
      }
    const queue = await readPlayQueue(playQueueID)
    const session = await currentSession({
      device,
      client: target,
      playQueueID,
      userUuid,
    })
    const selected = queue?.items[queue.selectedOffset]
    if (
      !selected ||
      !session ||
      session.ratingKey !== selected.ratingKey
    ) {
      return {
        seeked: false,
        error:
          "The active Plex item does not match the queue selection",
      }
    }
    if (selected.plexServer)
      return {
        seeked: false,
        error:
          "Seeking shared-server items is unavailable in the new Plex app",
      }
    // The new route only applies its offset when opening a player. Leave the current
    // player, then adopt the SAME queue at its server-confirmed current item.
    if (deviceOperationCancelled())
      return {
        seeked: false,
        error: "playback operation was replaced",
      }
    const stopped = await adb.modernPlayerCommand("stop")
    if (!stopped.ok)
      return { seeked: false, error: stopped.error }
    const sent = await adb.playModernQueue(
      remembered.machineIdentifier,
      playQueueID,
      ms,
      session.ratingKey,
    )
    return sent.ok
      ? {
          seeked: true,
          offset: Math.floor(ms / 1000) * 1000,
        }
      : { seeked: false, error: sent.error }
  }
  let source: Awaited<ReturnType<typeof selectedSource>>
  try {
    source = await selectedSource(playQueueID, userUuid)
  } catch (error) {
    return { seeked: false, error: errMessage(error) }
  }
  const token =
    source?.token ?? (await playToken(setName, userUuid))
  const send = async (to: ClientTarget): Promise<void> => {
    const params = new URLSearchParams({
      offset: String(ms),
      type: "video",
      machineIdentifier:
        source?.machineIdentifier ??
        (await machineIdentifier()),
      "X-Plex-Target-Client-Identifier":
        to.machineIdentifier || "",
      "X-Plex-Client-Identifier": CLIENT_ID,
      commandID: nextCommandId(),
    })
    // Companion answers 200 with a "Failure: 200 OK" body even on success — status only.
    await plexReq(
      "GET",
      `/player/playback/seekTo?${params}`,
      { token, host: to.uri || null },
    )
  }
  try {
    await send(target)
    return { seeked: true, offset: ms }
  } catch (error) {
    // A target handed in at arm time can go stale mid-session: the player takes a new address
    // off DHCP, or plex.tv starts advertising a different connection. So a failure against a
    // CACHED target is not final — drop what is memoised, resolve again, and send once more.
    // A target we resolved ourselves in this call is already fresh, so there is nothing to
    // retry and the failure stands.
    if (!client)
      return { seeked: false, error: errMessage(error) }
    _resetCompanionTarget()
    let fresh: ClientTarget | null = null
    try {
      fresh = await findClient(device)
    } catch {
      fresh = null
    }
    if (!fresh)
      return { seeked: false, error: errMessage(error) }
    try {
      await send(fresh)
      return { seeked: true, offset: ms }
    } catch (again) {
      return { seeked: false, error: errMessage(again) }
    }
  }
}

async function playRatingKeysOnDevice(
  items: PlexQueueItemInput[] | null | undefined,
  {
    setName = null,
    device = null,
    offset = 0,
    userUuid = null,
  }: {
    setName?: string | null
    device?: Device | null
    offset?: number | string | null
    userUuid?: string | null
  } = {},
): Promise<PlaybackResult> {
  const refs = queueItemRefs(items)
  const ratingKeys = refs.map((item) => item.ratingKey)
  // Only the audio preference this path reads off the set. `getSet()` is still JS, so the wider
  // `SetRegistryEntry` it really returns is not visible here yet.
  let cfg: { audio_language?: string | null } = {}
  if (setName) {
    try {
      cfg = (await getSet(setName)) || {}
    } catch {
      cfg = {}
    }
  }

  const lang = cfg.audio_language
  if (lang) {
    try {
      const byServer = new Map<string | null, string[]>()
      for (const item of refs) {
        const source = item.plexServer || null
        const keys = byServer.get(source) || []
        keys.push(item.ratingKey)
        byServer.set(source, keys)
      }
      for (const [server, keys] of byServer) {
        if (!server) {
          await applyAudioLanguage(
            keys,
            await playToken(setName, userUuid),
            lang,
          )
        } else {
          const access = await sharedAccess(
            userUuid,
            server,
          )
          if (access)
            await applyAudioLanguage(
              keys,
              access.token,
              lang,
              access.baseUrl,
            )
        }
      }
    } catch (error) {
      // Never let audio prefs block playback.
      console.log(
        `[audio] language '${lang}' not applied: ${errMessage(error)}`,
      )
    }
  }

  const mode = device?.mode || PLAYBACK_MODE
  if (mode === "cast") {
    if (refs.some((item) => item.plexServer)) {
      return {
        queued: refs.length,
        played: false,
        mode: "cast",
        client: device?.name || SHIELD_CAST_NAME || null,
        error:
          "shared Plex server items require client playback",
      }
    }
    return castPlay(
      ratingKeys,
      setName,
      device?.name,
      offset,
    )
  }

  const result: PlaybackResult = {
    queued: (ratingKeys || []).length,
    played: false,
    mode: "client",
    client: null,
  }
  if (!ratingKeys?.length) {
    result.error = "nothing to play"
    return result
  }

  // A queue has a default account behind it. A start without one has only the account it names,
  // so a lost token stops it: `playToken()` would go on with the server owner's.
  const tok =
    userUuid && !setName
      ? await accountToken(userUuid)
      : await playToken(setName, userUuid)
  if (!tok) {
    result.error =
      "Plex did not give access to that profile, so nothing was started."
    return result
  }
  const isModernPlayback =
    await adb.usesModernPlayback(device)
  const client = await findClient(device)
  // Even an infinite sitting refills through QueuePilot, never Plex series expansion.
  let pqId: number | string | null = null
  let queueHost: PlayQueueHost
  try {
    queueHost = await playQueueHost(
      defined(refs[0]),
      userUuid,
      tok,
    )
  } catch (error) {
    result.error = `${errName(error)}: ${errMessage(error)}`
    return result
  }
  // What we are ASKING Plex for, before we ask. The head is the whole point of an ordered
  // queue, so it is named rather than left to be inferred from a count
  // (decision `2026-08-26-a-scan-logs-the-lineup-it-built`).
  console.log(
    `[play] ${setName ?? "(no set)"}: ${ratingKeys.length} key(s), head rk=${ratingKeys[0]}, ` +
      `offset=${Math.round(intOffset(offset) / 1000)}s, continuous=false`,
  )
  try {
    pqId = await createPlayQueue(refs, {
      token: queueHost.token,
      host: queueHost.apiBaseUrl,
      machineIdentifier: queueHost.machineIdentifier,
      streamBaseUrl: queueHost.streamBaseUrl,
    })
  } catch (error) {
    result.error = `${errName(error)}: ${errMessage(error)}`
    return result
  }
  result.playQueueID = pqId

  // And what Plex BUILT. These two agreeing has always been an assumption: `createPlayQueue`
  // posts a multi-key `library/metadata/K1,K2,…` uri and reads back only the id, so a queue
  // Plex reordered, deduplicated or partly dropped (an item this profile cannot see) looked
  // identical to one it took verbatim — and playMedia then starts on whatever is really at the
  // front. An owner reporting "it played a different movie each time" had no line anywhere to
  // separate that from a lineup we built wrong. Now it is one WARN.
  if (pqId != null) {
    try {
      const built = await readPlayQueue(pqId, {
        token: tok,
      })
      const builtHead = built?.ratingKeys[0]
      const askedHead = defined(refs[0])
      const builtHeadItem = built?.items[0]
      const hasSourceChanged = builtHeadItem
        ? (builtHeadItem.plexServer || null) !==
          (askedHead.plexServer || null)
        : false
      if (refs.some((item) => item.plexServer)) {
        const isMatching =
          built?.items.length === refs.length &&
          refs.every((item, index) => {
            const actual = built.items[index]
            return (
              actual?.ratingKey === item.ratingKey &&
              actual.plexServer === item.plexServer
            )
          })
        if (!isMatching) {
          result.error =
            "Plex did not retain the full mixed-server queue in order"
          return result
        }
      }
      if (
        built &&
        (builtHead !== askedHead.ratingKey ||
          hasSourceChanged)
      ) {
        console.log(
          `[play] ⚠ Plex reordered the playQueue: asked for head rk=${askedHead.ratingKey}, ` +
            `playQueue ${pqId} leads with rk=${builtHead} (${built.ratingKeys.length} item(s))`,
        )
      } else if (
        built &&
        built.ratingKeys.length !== ratingKeys.length
      ) {
        console.log(
          `[play] ⚠ Plex kept ${built.ratingKeys.length} of ${ratingKeys.length} item(s) in ` +
            `playQueue ${pqId} — the returned queue size differs`,
        )
      } else if (built) {
        console.log(
          `[play] playQueue ${pqId}: ${built.ratingKeys.length} item(s), head rk=${builtHead}`,
        )
      }
    } catch (error) {
      // A readback failure is never worth failing a start over — it is a log line.
      console.log(
        `[play] playQueue ${pqId} readback failed: ${errMessage(error)}`,
      )
    }
  }

  if (isModernPlayback) {
    result.client =
      device?.name || SHIELD_CLIENT_NAME || null
    const sent = await adb.playModernQueue(
      queueHost.machineIdentifier,
      pqId,
      intOffset(offset),
      defined(refs[0]).ratingKey,
    )
    result.played = sent.ok
    result.error = sent.error
    const key = playerQueueKey(client)
    if (sent.ok && key && pqId != null)
      modernPlayerQueues.set(key, { id: pqId, userUuid })
    return result
  }
  if (!client) {
    result.error =
      "target Shield not listed as a player (is its Plex app installed/signed in?)"
    return result
  }
  result.client = client.name || null

  let srv: URL
  try {
    srv = new URL(queueHost.streamBaseUrl)
  } catch {
    result.error = `invalid Plex source URL: ${queueHost.streamBaseUrl}`
    return result
  }
  const first = defined(refs[0]).ratingKey
  const params = new URLSearchParams({
    key: `/library/metadata/${first}`,
    // Resume point (ms) for the first item — 0 plays from the top.
    offset: String(intOffset(offset)),
    machineIdentifier: queueHost.machineIdentifier,
    // Where the Shield should stream FROM — it can't infer this when we bypass the
    // server's relay, so hand it the LAN address explicitly.
    address: srv.hostname,
    port: String(
      srv.port || (srv.protocol === "https:" ? 443 : 32400),
    ),
    protocol: srv.protocol.replace(/:$/, ""),
    containerKey: `/playQueues/${pqId}`,
    token: queueHost.token,
    "X-Plex-Target-Client-Identifier":
      client.machineIdentifier || "",
    "X-Plex-Client-Identifier": CLIENT_ID,
    commandID: nextCommandId(),
  })

  // Companion host: prefer the direct uri; fall back to Plex server relay if missing
  // (rare — Shield never appears on /clients, so uri is the real path).
  const host = client.uri || null
  try {
    // Companion answers 200 with body "Failure: 200 OK" even when playback DOES start —
    // the body is not a usable success signal; only the HTTP status is.
    await plexReq(
      "GET",
      `/player/playback/playMedia?${params}`,
      {
        token: queueHost.token,
        host,
        extraHeaders: {
          "X-Plex-Device-Name": "queuepilot",
          "X-Plex-Product": "queuepilot",
          "X-Plex-Version": "1.0",
        },
        timeoutMs: 30_000,
      },
    )
    result.played = true
  } catch (error) {
    if (isPlexError(error) && error.plexStatus) {
      result.error = `playMedia HTTP ${error.plexStatus}`
    } else {
      // Preserve ECONNREFUSED / "connection refused" wording so driver._isConnRefused matches.
      // NOTE the two different `code`s in play here: this one is Node's STRING errno off a
      // socket failure, not the numeric HTTP mirror PlexError carries. See errors.ts.
      const msg = errMessage(error)
      const code = isNodeError(error)
        ? error.code ||
          (error.cause as { code?: string } | undefined)
            ?.code
        : undefined
      const name = errName(error)
      result.error = code
        ? `${name}: ${msg} (${code})`
        : `${name}: ${msg}`
    }
  }
  return result
}

// Convenience re-export shape for tests that want the Python-ish names as an object.
export const _internals = {
  configuredSessionTarget,
  sessionBelongsTo,
  playToken,
  applyAudioLanguage,
  queueGroups,
  queueItemRefs,
  plexReq,
  sleep,
}

export function playRatingKeys(
  ...args: Parameters<typeof playRatingKeysOnDevice>
): ReturnType<typeof playRatingKeysOnDevice> {
  return withDevice(args[1]?.device ?? null, () =>
    playRatingKeysOnDevice(...args),
  )
}

export function seekTo(
  ...args: Parameters<typeof seekToOnDevice>
): ReturnType<typeof seekToOnDevice> {
  return withDevice(args[1]?.device ?? null, () =>
    seekToOnDevice(...args),
  )
}

function playerCommand(
  ...args: Parameters<typeof playerCommandOnDevice>
): ReturnType<typeof playerCommandOnDevice> {
  return withDevice(args[1] ?? null, () =>
    playerCommandOnDevice(...args),
  )
}
