// Read-only Plex client for the queue editor: title search, title→item resolution,
// and poster proxying. Deliberately mirrors queue_builder/plex.py's resolver so the UI
// shows exactly what the Python service will resolve at scan time.
//
// TLS: a LAN Plex server may present a self-signed cert, so every call to PLEX_URL goes through
// the scoped `agent` below, which skips the certificate check for that pool only. Nothing sets
// a process-wide bypass: plex.tv and every other host keep full certificate checks.
import { Agent, request } from "undici"
import * as cache from "./cache.js"
import { PLEX_TOKEN, PLEX_URL } from "./config.js"
import {
  episodeSeason,
  episodesAtOrAfterStart,
  isExtraOrPromoEpisode,
  orderedPlayableEpisodes,
} from "./episodeOrder.js"
import { isPlexError, PlexError } from "./errors.js"
import { plextv } from "./plexTv.js"
import type {
  NextEp,
  PlayingContext,
  PlexDirectory,
  PlexMediaContainer,
  PlexMetadata,
  Start,
} from "./types.js"

// --- local shapes: what this file reads that the shared wire types don't name ----------- //
// Every one of these is REPORTED rather than pushed into types.ts (which this workstream may
// not edit). They are deliberately narrow: each field below is read by a line in this file.

/**
 * A `MediaContainer` as THIS file reads it. `types.ts`'s `PlexMediaContainer` names only
 * `Metadata`/`Directory`/`size`/`totalSize` and carries no index signature, but:
 *   * `machineIdentifier()` reads it off the server root (`GET /`),
 *   * `allLeaves()` and `collectionChildren()` read `updatedAt`/`leafCount`/
 *     `viewedLeafCount`/`childCount` off the CONTAINER as the fallback validator when the
 *     show-node aggregate call failed.
 */
interface PlexContainer extends PlexMediaContainer {
  Directory?: PlexDirectoryRow[]
  machineIdentifier?: string
  updatedAt?: number
  leafCount?: number
  viewedLeafCount?: number
  childCount?: number
}

/**
 * A `Directory` row with the two extra fields this file reads: `agent` (the "Other Videos"
 * / Personal Media test in `sections()`) and `contentRating` (the facet listing, which
 * returns the value as a Directory row).
 */
interface PlexDirectoryRow extends PlexDirectory {
  agent?: string
  contentRating?: string
}

/**
 * Anything with the season/episode identity of a leaf. The three predicates below accept a
 * RAW Plex `Metadata` row (`parentIndex`/`index`) and, per their own comments, the
 * already-normalized engine item (`season`/`episode`) — so both spellings are optional here
 * and the index signature is what lets a `PlexMetadata` pass without a cast.
 *
 * NOTE `extraType` is `number` on `types.ts`'s `PlexMetadata`, but the code compares it to
 * `''` and the specials-count suite passes the string `'behindTheScenes'`; both are allowed
 * here. Reported, not fixed.
 */
export interface EpisodeLike {
  type?: string
  extraType?: number | string | null
  parentIndex?: number | null
  index?: number | null
  season?: number | null
  episode?: number | null
  duration?: number
  viewCount?: number
  viewOffset?: number
  title?: string
  [field: string]: unknown
}

/** `countEpisodes()` / `episodeCounts()` — the filtered aggregate the UI's "X/Y watched" shows. */
export interface EpisodeCounts {
  leafCount: number
  viewedLeafCount: number
}

/**
 * The common item projection `posterFields()` builds, and what `search()`, `resolveTitle()`
 * and the ratingKey branch of `resolveValue()` all hand back.
 *
 * `type` is narrowed to `'movie' | 'show'` because every caller filters on exactly those two
 * before calling — and because that is what makes `ResolvedItem` a discriminated union
 * against `ResolvedCollection`, which is how `tiles.ts` narrows without casts. It stays
 * OPTIONAL because the wire field is.
 */
export interface PosterFields {
  ratingKey: string
  type: "movie" | "show" | undefined
  title: string | undefined
  year: number | null
  /**
   * Plex's edition label, when the item has one. Two EDITIONS of a film are two separate
   * library items with the same title and year — the search rows were literally identical
   * and there was no way to tell which was which (owner, 2026-08-17: "Big Buck Bunny 2008"
   * twice, one of them `{edition-3D}`). `null` on the plain edition, which is Plex's own
   * shape: only the tagged one names itself.
   */
  editionTitle: string | null
  sectionId: number | null
  hasThumb: boolean
  viewCount: number
  viewOffset: number
  duration: number
  leafCount: number
  viewedLeafCount: number
}

/** One row of `collections()` — a Plex Collection (type=18) inside a section. */
export interface CollectionHit {
  type: "collection"
  ratingKey: string
  title: string | undefined
  sectionId: number
  childCount: number | null
  hasThumb: boolean
}

/** `resolveCollection()` — the same row minus the section it was found in. */
export interface ResolvedCollection {
  type: "collection"
  ratingKey: string
  title: string | undefined
  childCount: number | null
  hasThumb: boolean
  /**
   * ALWAYS ABSENT: a collection has no release year. Declared (as never-set) only so the one
   * shared expression in `tiles.ts` — `resolved ? resolved.year : null` — still reads the
   * union without a cast, and so the fact that a collection tile emits NO `year` key stays
   * visible instead of being quietly coerced to null.
   */
  year?: undefined
}

/** What `resolveValue()` resolves a raw queue/member value to. Discriminated on `type`. */
export type ResolvedItem = PosterFields | ResolvedCollection

/** One row of `sections()` — a library, video-flagged. */
export interface SectionInfo {
  id: number
  title: string | undefined
  type: string | undefined
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  video: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  other: boolean
}

/** A section id, or a list of them — the `[].concat(sections)` idiom accepted both. */
export type SectionIds = number | number[]

/** `parseTitleString()` — a queue entry's "Title (Year) [guid]" decomposed. */
export interface ParsedTitle {
  title: string
  year: number | null
  guid: string | null
}

/** One row of `homeUsers()` — a Plex Home profile, as the channel form's dropdown wants it. */
export interface HomeUser {
  name: string
  username: string | null
  id: number | null
  uuid: string | null
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  admin: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  restricted: boolean
}

/** The plex.tv `/api/v2/home/users` row `homeUsers()` maps. */
interface PlexTvHomeUser {
  title?: string
  username?: string
  friendlyName?: string
  id?: number | string
  uuid?: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a Plex API field
  admin?: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a Plex API field
  restricted?: boolean
}

/** `token` + `account` scope a read to one Plex Home profile; empty = admin (Bob). */
export interface AccountScope {
  token?: string | null
  account?: string
  /**
   * Re-read the item-resolution caches from Plex instead of serving them.
   *
   * It rides on this bag rather than on a parameter of its own because it has to reach the
   * same places `account` already does — `resolveValue` is four calls deep from the route and
   * every one of them already threads a scope. It scopes to the THREE tables the browser's
   * refresh pass owns (`item_meta`, `section_collections`, and Kavita's twin); `leaves` and
   * `collection_children` are deliberately untouched, because both have real validators and
   * busting them would trade 566 cheap calls for a full library re-read
   * (decision `2026-08-26-a-provider-read-is-cached-and-the-page-revalidates-after-it-paints`).
   */
  isFresh?: boolean
}

/** The show-node validator `allLeaves()` reads before trusting a cached leaves row. */
interface ShowAggregate {
  updatedAt: number
  leafCount: number
  viewedLeafCount: number
}

/** One member of a Collection, as `collectionChildren()` reports it. */
export interface CollectionChild {
  ratingKey: string
  type: string | undefined
  title: string
  year: number | null
  /**
   * The Plex EDITION, when the member has one — "Extended Cut", "International Cut".
   *
   * Present because a collection can hold the SAME film several times, one row per cut, and
   * three rows reading "The Good, the Bad and the Ugly (1966)" are indistinguishable in the
   * member list the owner picks from (reported 2026-08-26). Null on a member with no edition,
   * which is most of them, and on a show.
   */
  editionTitle: string | null
  /** Movies/standalones only — a SHOW reports progress via leafCount instead. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  watched: boolean
  viewOffset: number
  duration: number
  viewedLeafCount: number | null
  leafCount: number | null
}

/**
 * `collectionNext()`'s result.
 *
 * DIVERGES from `types.ts`'s `NextEp` in exactly one field: `startMember` is `string | null`
 * here (it is `null` whenever no manual start names a member), where `NextEp` declares
 * `startMember?: string`. Reported, not fixed — flattening the null would change what the
 * tile's start chip serializes.
 */
export interface CollectionNextEp
  extends Omit<NextEp, "startMember"> {
  startMember: string | null
}

/** `showEpisodes()` — the "Start from…" editor's per-season episode list. */
export interface ShowEpisodeRow {
  /**
   * The LEAF's own key — what the set's `skipped` list holds, so the member list can skip
   * one episode by name. The "Start from…" picker never needed it (it writes a
   * {season, episode} floor), which is why these rows carried no identity until now.
   */
  ratingKey: string
  episode: number | null
  title: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  watched: boolean
}

export interface ShowSeason {
  season: number
  episodes: ShowEpisodeRow[]
}

export interface ShowEpisodes {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  multiSeason: boolean
  seasons: ShowSeason[]
}

/**
 * `thumb()` — the proxied poster bytes. Structurally the same as `types.ts`'s
 * `ProviderCover`, but that one is declared as the PROVIDER seam's return (kavita.js
 * `cover()`); this is the Plex poster proxy, which is not part of that seam.
 */
export interface PosterImage {
  contentType: string
  buffer: Buffer
}

// --------------------------------------------------------------------------------------- //

// A keepalive connection pool for Plex (B5). The old code went through global `fetch` with no
// pooling, so ~60 calls on one `/api/queues` each paid a fresh TCP+TLS handshake, and a hung
// socket hung forever with nothing to reuse. This pins one pool of 16 reusable connections.
//
// `connect.rejectUnauthorized: false` is the ONE certificate exception in this module: a LAN
// Plex server's cert is often self-signed, and without it every request would fail cert
// validation. It is scoped to this pool, which only ever talks to PLEX_URL. Never reuse this
// agent for plex.tv or any other host.
const agent = new Agent({
  keepAliveTimeout: 60_000,
  connections: 16,
  connect: { rejectUnauthorized: false },
})

// Retry ONLY on network errors and 5xx, with jittered backoff. Never on 4xx — a dead
// ratingKey must stay dead (the resolver depends on a 404 meaning "not in library", not
// "try again"). Each attempt has its own 8 s timeout, so a hung Plex socket fails the
// attempt instead of the whole request hanging forever.
async function withRetry<T>(
  fn: () => Promise<T>,
  {
    attempts = 3,
    baseMs = 150,
  }: { attempts?: number; baseMs?: number } = {},
): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      // A 4xx is surfaced by fn() as a non-retryable marker; rethrow immediately.
      if (
        isPlexError(error) &&
        error.plexStatus >= 400 &&
        error.plexStatus < 500
      )
        throw error
      lastErr = error
      if (attempt === attempts - 1) break
      const jitter = Math.floor(
        (attempt + 1) *
          baseMs *
          (0.5 + Math.sin(attempt + 1) * 0.25 + 0.5),
      )
      await new Promise((resolve) =>
        setTimeout(resolve, jitter),
      )
    }
  }
  throw lastErr
}

// Single-flight: N tiles asking for the same collection's children in one `/api/queues`
// fan-out collapse to ONE HTTP call. Keyed on (path|token); the entry is deleted on settle so
// a later request refetches.
const _inflight = new Map<string, Promise<unknown>>()

// `token` overrides the admin PLEX_TOKEN — used for per-account (managed-user) queries so
// the section listing/facets reflect THAT account's restricted library view (workstream D).
export async function plexGet(
  path: string,
  token: string | null = null,
): Promise<unknown> {
  const key = `${path} ${token || ""}`
  const existing = _inflight.get(key)
  if (existing) return existing

  const pending = withRetry(async () => {
    const res = await request(PLEX_URL + path, {
      dispatcher: agent,
      method: "GET",
      headers: {
        "X-Plex-Token": token || PLEX_TOKEN,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    })
    if (res.statusCode >= 400) {
      // Drain the body so the connection returns to the pool rather than leaking.
      await res.body.dump()
      // `PlexError` carries `plexStatus`, which withRetry uses to NOT retry 4xx, and builds
      // the same `plex <status> for <path>` message this line always threw.
      throw new PlexError(res.statusCode, path)
    }
    return res.body.json()
  }).finally(() => _inflight.delete(key))

  _inflight.set(key, pending)
  return pending
}

function container(json: unknown): PlexContainer {
  return (
    (
      json as
        | { MediaContainer?: PlexContainer }
        | null
        | undefined
    )?.MediaContainer || {}
  )
}

// --- the shared "is this a real episode?" predicate --------------------------------------- //
// (decision 2026-08-07-specials-count-excludes-op-ed-trailer-extras, REFINES 2026-07-17.)
// Mirrors queue_builder/plex.py is_extra_or_promo. The owner's library encodes an item's kind in
// the SEASON-0 episode INDEX (Plex `parentIndex == 0`, `index` = the number), and that
// deterministic range — NOT any duration/title heuristic — is the rule:
//   * index 1–99    → regular specials (e.g. an OAD)      → INCLUDE (count + eligible)
//   * index 100–199 → unspecified                          → INCLUDE (conservative; owner to confirm)
//   * index 200–299 → trailers                             → EXCLUDE
//   * index 300–399 → openings/endings (OP/ED theme songs) → EXCLUDE  (this inflated "25/29")
//   * index 400–499 → "other"                              → INCLUDE (meant to be played)
// So a Season-0 leaf is an extra exactly when 200 <= index <= 399. Real seasons (>=1) are never
// extras. Plex Extras/clips (a `clip` type or an `extraType`) are excluded too, if any appear.
export function isExtraOrPromo(
  ep: EpisodeLike | null | undefined,
): boolean {
  return isExtraOrPromoEpisode(ep)
}

// A real episode for COUNTING purposes: has a duration (a castable file) and is not an
// extra/promo. Includes S1+ episodes AND regular Season-0 specials; excludes the junk.
export function isCountableEpisode(
  ep: EpisodeLike | null | undefined,
): boolean {
  if (!ep?.duration) return false
  return !isExtraOrPromo(ep)
}

// A real episode for PLAYBACK: same junk filter, plus the 2026-07-17 rule that Season 0 is
// excluded unless the set opts in with includeSpecials (a series never OPENS on a special).
// NOTE the specials-only-OAD exception (a show whose only leaves are Season 0) needs whole-show
// context, so nextEpisode/showEpisodes apply it themselves; this per-item predicate is the plain
// default rule and is used for counting + the start editor.
export function isPlayableEpisode(
  ep: EpisodeLike | null | undefined,
  {
    isIncludingSpecials = false,
  }: { isIncludingSpecials?: boolean } = {},
): boolean {
  if (!ep) return false
  if (isExtraOrPromo(ep)) return false
  const season =
    ep.parentIndex != null ? ep.parentIndex : ep.season
  if (!isIncludingSpecials && String(season) === "0")
    return false
  if (!ep.duration) return false
  return true
}

// Filtered episode counts from an allLeaves list: total real episodes and how many are watched
// (viewCount > 0; a MISSING viewCount is treated as UNWATCHED). Pure — the caller feeds it the
// raw Plex Metadata array — so it is unit-tested directly.
export function countEpisodes(
  eps: EpisodeLike[] | null | undefined,
): EpisodeCounts {
  let leafCount = 0
  let viewedLeafCount = 0
  for (const episode of eps || []) {
    if (!isCountableEpisode(episode)) continue
    leafCount += 1
    if (episode.viewCount && episode.viewCount > 0)
      viewedLeafCount += 1
  }
  return { leafCount, viewedLeafCount }
}

// --- per-account (managed-user) tokens (mirrors queue_builder/plex.py account_token) --- //
// The raw plex.tv switch token 401s against the LOCAL server; the per-server accessToken
// from /api/v2/resources does not. Minting it lets a facet query see exactly that account's
// restricted library. Cached per uuid. Best-effort — any failure returns null (caller uses
// the admin token / static fallback), so the API degrades cleanly with plex.tv unreachable.
const _accountTokens = new Map<string, string>() // user_uuid -> server-scoped access token
// A failed mint is remembered for a minute, not for good: long enough that one page load does not
// ask plex.tv once per tile, short enough that a caller which refuses to go on without a token
// (a profile search) works again without a restart.
const ACCOUNT_TOKEN_MISS_MS = 60_000
const _accountTokenMisses = new Map<string, number>() // user_uuid -> when the mint failed

export async function machineIdentifier(): Promise<string> {
  return (
    container(await plexGet("/")).machineIdentifier || ""
  )
}

export async function accountToken(
  userUuid: string | null | undefined,
): Promise<string | null> {
  if (!userUuid) return null // no managed user => admin PLEX_TOKEN (Bob)
  const memo = _accountTokens.get(userUuid)
  if (memo !== undefined) return memo
  const missedAt = _accountTokenMisses.get(userUuid)
  if (
    missedAt !== undefined &&
    Date.now() - missedAt < ACCOUNT_TOKEN_MISS_MS
  )
    return null
  let token: string | null = null
  try {
    const sw = await plextv<{ authToken?: string } | null>(
      `/api/v2/home/users/${userUuid}/switch`,
      PLEX_TOKEN,
      "POST",
    )
    const auth = sw?.authToken
    if (auth) {
      const resources = await plextv<
        | {
            clientIdentifier?: string
            accessToken?: string
          }[]
        | {
            resources?: {
              clientIdentifier?: string
              accessToken?: string
            }[]
          }
      >("/api/v2/resources?includeHttps=1", auth)
      const rows = Array.isArray(resources)
        ? resources
        : resources.resources || []
      const mid = await machineIdentifier()
      const row = rows.find(
        (row) => row.clientIdentifier === mid,
      )
      token = row?.accessToken || null
    }
  } catch {
    token = null // network/plex.tv hiccup: fall back to admin token
  }
  if (token) {
    _accountTokens.set(userUuid, token)
    _accountTokenMisses.delete(userUuid)
  } else _accountTokenMisses.set(userUuid, Date.now())
  return token
}

// --- Plex Home users (managed profiles) — the channel form's profile dropdown ---------- //
// Lists the admin account's Plex Home users so the dynamic-channel form can offer a DROPDOWN
// instead of three hand-typed fields (Bob: "Gimme a dropdown. You should have all profiles
// on my account."). GET plex.tv /api/v2/home/users with the admin token → the same
// name/id/uuid the set binding needs (plex_user/account_id/user_uuid). For a MANAGED user the
// plex.tv home-user `id` equals the local server accountID (verified: Younger Kids = 11111111
// on both), so it maps 1:1 onto `account_id`; the admin's plex.tv id differs from the server's
// admin accountID (1), so the admin row is flagged `admin` and the form fills account_id=1 for
// it. Best-effort: any failure returns [] and the form falls back to the manual advanced fields.
export async function homeUsers(): Promise<HomeUser[]> {
  let data:
    | PlexTvHomeUser[]
    | { users?: PlexTvHomeUser[] }
    | null
  try {
    data = await plextv<
      PlexTvHomeUser[] | { users?: PlexTvHomeUser[] } | null
    >("/api/v2/home/users", PLEX_TOKEN)
  } catch {
    return []
  }
  const rows = Array.isArray(data)
    ? data
    : data?.users || []
  return rows
    .map((row) => ({
      name:
        row.title || row.username || row.friendlyName || "",
      // The plex.tv username — the string the PMS log stamps for the OWNER (managed users
      // stamp their title instead). The requires_profile gate matches that stamp, so the
      // queue-profile picker uses `username` for the admin option and `name` for the rest.
      username: row.username || null,
      // Managed users: plex.tv id == server accountID. Admin: server accountID is 1.
      id: row.admin
        ? 1
        : row.id != null
          ? Number(row.id)
          : null,
      uuid: row.admin ? null : row.uuid || null, // admin => no managed-user uuid (admin PLEX_TOKEN)
      admin: Boolean(row.admin),
      restricted: Boolean(row.restricted),
    }))
    .filter((account) => account.name)
}

// --- a `requires_profile` STRING -> the account behind it ------------------------------ //
// `requires_profile` was born as a play GATE ("wait until this profile is signed in"), so it
// stores a NAME and nothing else. Everything downstream that needs the profile's watched
// state needs its account instead — a uuid to mint a token with, and the numeric accountID
// the history endpoint filters on. This is that join, and the reason a curated queue no
// longer reads the owner's history.
//
// The stored string is what the PMS log stamps, which is deliberately NOT one field: the
// OWNER stamps their plex.tv `username` (`sawtaytoes`), a managed user stamps its `title`
// (`Older Kids`). Both spellings are matched here, exactly as the queue-profile picker
// writes them (decision 2026-08-07-choose-profile-for-queues).
const _profileUsers = new Map<string, HomeUser | null>() // requires_profile string -> row

/**
 * The Plex Home row a set's `requires_profile` names, or null when nothing matches (an
 * ungated set, a hand-typed value, or a plex.tv that would not answer). The OWNER's row is
 * a real hit with `uuid: null` — which every caller already reads as "the admin token",
 * so a queue that plays as the owner keeps behaving exactly as it did.
 */
export async function profileUser(
  profileTitle: string | null | undefined,
): Promise<HomeUser | null> {
  const title = String(profileTitle ?? "").trim()
  if (!title) return null
  const memo = _profileUsers.get(title)
  if (memo !== undefined) return memo
  const users = await homeUsers()
  // A plex.tv hiccup returns [] — indistinguishable from "no such profile" at this line, so
  // it is NOT memoized. Caching that empty answer would pin every gated queue to the admin
  // view until the container restarted, which is the exact failure this function exists to
  // end. `accountToken` remembers a failed MINT for a minute: it is per uuid, and retrying it
  // on every tile would hammer plex.tv.
  if (!users.length) return null
  const row =
    users.find(
      (user) =>
        user.name === title || user.username === title,
    ) ?? null
  _profileUsers.set(title, row)
  return row
}

/**
 * The same lookup as an `AccountScope` — what the read paths (`nextEpisode`,
 * `collectionNext`, `allLeaves`) take to answer as one profile instead of as the owner.
 * Empty for an ungated set, for the owner, and for a mint failure: all three mean "read as
 * admin", which is what those functions have always done.
 */
export async function profileScope(
  profileTitle: string | null | undefined,
): Promise<AccountScope> {
  const user = await profileUser(profileTitle)
  if (!user?.uuid) return {}
  const token = await accountToken(user.uuid)
  return token ? { token, account: user.uuid } : {}
}

// --- content-rating facet present in a set's sections, scoped to an account token ------- //
// Union of the distinct `contentRating` values across `sections`. With a managed-user token
// the section listing is already that account's restricted view, so the facet reflects only
// the ratings that account can actually see (the per-account list workstream D wants). Reads
// the lightweight filter-values endpoint (`/library/sections/<id>/contentRating`) and falls
// back to grouping `all?group=contentRating` if the former isn't served. Best-effort per
// section; a section that errors is skipped.
export async function contentRatings(
  sections: SectionIds,
  token: string | null = null,
): Promise<string[]> {
  const out = new Set<string>()
  for (const section of ([] as number[]).concat(sections)) {
    let dirs: (PlexDirectoryRow | PlexMetadata)[] = []
    try {
      dirs =
        container(
          await plexGet(
            `/library/sections/${section}/contentRating`,
            token,
          ),
        ).Directory || []
    } catch {
      dirs = []
    }
    if (!dirs.length) {
      // Fallback: the grouped listing surfaces the same facet values (title = the rating).
      try {
        const mc = container(
          await plexGet(
            `/library/sections/${section}/all?group=contentRating&X-Plex-Container-Size=0`,
            token,
          ),
        )
        dirs = mc.Directory || mc.Metadata || []
      } catch {
        dirs = []
      }
    }
    for (const directory of dirs) {
      const value =
        directory.title ||
        directory.key ||
        directory.contentRating
      if (value == null) continue
      const trimmed = String(value).trim()
      if (
        trimmed &&
        trimmed.toLowerCase() !== "unrated" &&
        trimmed.toLowerCase() !== "none"
      )
        out.add(trimmed)
    }
  }
  return [...out]
}

// --- title-string parsing (matches queues.parse_title_string) ---------------- //
export function parseTitleString(
  text: unknown,
): ParsedTitle {
  let remaining = String(text).trim()
  let guid: string | null = null
  let match = remaining.match(/\s*\[([^\]]+)\]\s*$/)
  if (match) {
    guid = (match[1] ?? "").trim()
    remaining = remaining.slice(0, match.index).trimEnd()
  }
  let year: number | null = null
  match = remaining.match(/\s*\((\d{4})\)\s*$/)
  if (match) {
    year = parseInt(match[1] ?? "", 10)
    remaining = remaining.slice(0, match.index).trimEnd()
  }
  return { title: remaining.trim(), year, guid }
}

// `source-id` folder hint (anidb-16172) → Plex Guid id (anidb://16172). Best-effort.
function matchGuidHint(
  hint: string | null | undefined,
  guids: (string | undefined)[],
): boolean {
  if (!hint) return false
  const dashIndex = hint.indexOf("-")
  if (dashIndex <= 0) return false
  const want =
    `${hint.slice(0, dashIndex)}://${hint.slice(dashIndex + 1)}`.toLowerCase()
  return guids.some(
    (guid) => (guid || "").toLowerCase() === want,
  )
}

function posterFields(md: PlexMetadata): PosterFields {
  return {
    ratingKey: String(md.ratingKey),
    // Every caller filters to `type` 'movie'/'show' before reaching here (search(),
    // resolveTitle() and resolveValue() all `continue`/bail otherwise), which is what makes
    // this projection the non-collection half of `ResolvedItem`.
    type: md.type as PosterFields["type"],
    title: md.title,
    year: md.year ?? null,
    editionTitle: md.editionTitle
      ? String(md.editionTitle)
      : null,
    sectionId:
      md.librarySectionID != null
        ? Number(md.librarySectionID)
        : null,
    hasThumb: Boolean(md.thumb),
    // A MOVIE's own resume state (a show reports per-episode instead — see nextEpisode).
    // viewCount is omitted at 0, so a missing count is unwatched. Lets a mid-movie tile
    // show "In Progress" without an extra fetch.
    viewCount: Number(md.viewCount) || 0,
    viewOffset: Number(md.viewOffset) || 0,
    // Runtime in ms — pairs with viewOffset so a mid-movie tile can say how far in / how long.
    duration: Number(md.duration) || 0,
    // A SHOW's aggregate progress, which is how the add box answers "unwatched only" /
    // "in progress" for a series without a second request: Plex already puts both on the
    // section listing this came from, and omits viewedLeafCount at 0.
    leafCount: Number(md.leafCount) || 0,
    viewedLeafCount: Number(md.viewedLeafCount) || 0,
  }
}

// All library sections, video-flagged (movie/show only are ever queueable). Feeds the
// per-queue library picker + the global-exclude editor.
export async function sections(): Promise<SectionInfo[]> {
  const mc = container(await plexGet("/library/sections"))
  return (mc.Directory || []).map((directory) => ({
    id: Number(directory.key),
    title: directory.title,
    type: directory.type,
    video:
      directory.type === "movie" ||
      directory.type === "show",
    // Plex "Other Videos" libraries (Personal Media, no metadata agent) — the UI groups
    // these apart from real Movie libraries, matching Plex's own library styles.
    other:
      directory.type === "movie" &&
      directory.agent === "com.plexapp.agents.none",
  }))
}

// --- search within a set's section(s) (title filter) ------------------------- //
export async function search(
  sections: SectionIds,
  query: string,
  // Empty = the admin. With a managed profile's token, a library or a title that profile may
  // not see is simply not found.
  { token = null }: AccountScope = {},
): Promise<PosterFields[]> {
  const encodedQuery = encodeURIComponent(query)
  const out: PosterFields[] = []
  const seen = new Set<string>()
  for (const section of ([] as number[]).concat(sections)) {
    let json: Awaited<ReturnType<typeof plexGet>>
    try {
      json = await plexGet(
        `/library/sections/${section}/all?title=${encodedQuery}&includeGuids=1&X-Plex-Container-Size=50`,
        token,
      )
    } catch {
      continue
    }
    for (const metadata of container(json).Metadata || []) {
      if (
        metadata.type !== "movie" &&
        metadata.type !== "show"
      )
        continue
      const rk = String(metadata.ratingKey)
      if (seen.has(rk)) continue
      seen.add(rk)
      // The section is authoritative from the query itself (per-item librarySectionID is
      // not reliably present on section listings) — it drives "which queues can take this".
      // Every real item carries a `type` ('movie'|'show') from posterFields — the frontend
      // switches its result row on it (vs. the 'collection' rows below).
      out.push({
        ...posterFields(metadata),
        sectionId: Number(section),
      })
    }
  }
  return out
}

// --- Plex Collections (type=18) within a set's section(s) -------------------- //
// Collections are their own listing (`/library/sections/<id>/collections`), not part of the
// `all?title=` search, so they're fetched separately and title-filtered client-side (the
// collections endpoint doesn't reliably honor `?title=`). Each result is tagged
// {type:'collection', ...} so the add flow writes it as a `{collection: "<name>"}` entry
// (before 2026-08-21, the literal string "Collection: <name>"; same entry key either way)
// entry the Python resolver expands. Collections per library are few, so this stays cheap.
export async function collections(
  sections: SectionIds,
  query: string,
  opts: AccountScope = {},
): Promise<CollectionHit[]> {
  const ql = String(query || "")
    .trim()
    .toLowerCase()
  const out: CollectionHit[] = []
  const seen = new Set<string>()
  for (const section of ([] as number[]).concat(sections)) {
    // Cached PER SECTION and unfiltered, so the same row serves every `{collection: <name>}`
    // entry drawing from that library — 24 identical listings per warm page load before this,
    // because the filtering is client-side and each caller asked again for its own name.
    let rows = opts.isFresh
      ? null
      : await cache.getSectionCollections<CollectionHit[]>(
          section,
        )
    if (!rows) {
      let json: Awaited<ReturnType<typeof plexGet>>
      try {
        json = await plexGet(
          `/library/sections/${section}/collections?X-Plex-Container-Size=500`,
        )
      } catch {
        continue
      }
      rows = []
      for (const metadata of container(json).Metadata ||
        []) {
        if (metadata.type !== "collection") continue
        rows.push({
          type: "collection",
          ratingKey: String(metadata.ratingKey),
          title: metadata.title,
          sectionId: Number(section),
          childCount:
            metadata.childCount != null
              ? Number(metadata.childCount)
              : null,
          hasThumb: Boolean(metadata.thumb),
        })
      }
      await cache.putSectionCollections(section, rows)
    }
    for (const row of rows) {
      if (
        ql &&
        !String(row.title || "")
          .toLowerCase()
          .includes(ql)
      )
        continue
      if (seen.has(row.ratingKey)) continue
      seen.add(row.ratingKey)
      out.push(row)
    }
  }
  return out
}

// Resolve a "Collection: <name>" queue entry to its collection (type=18), for DISPLAY —
// mirrors the Python resolver so the grid tile shows the collection (poster + item count)
// instead of flagging it "Not in library". Exact title match wins, else the first hit.
export async function resolveCollection(
  sections: SectionIds,
  name: string,
  opts: AccountScope = {},
): Promise<ResolvedCollection | null> {
  const list = await collections(sections, name, opts)
  if (!list.length) return null
  const nl = String(name).trim().toLowerCase()
  const collectionHit =
    list.find(
      (candidate) =>
        String(candidate.title).trim().toLowerCase() === nl,
    ) || list[0]
  if (!collectionHit) return null // unreachable — `list.length` was checked above; index reads are unchecked
  return {
    type: "collection",
    ratingKey: collectionHit.ratingKey,
    title: collectionHit.title,
    childCount: collectionHit.childCount,
    hasThumb: collectionHit.hasThumb,
  }
}

// --- resolve one parsed title to a section item (mirrors plex._resolve_title) - //
// L1 is the in-process Map (a single request's repeats); L2 is the SQLite `resolved` table,
// which survives restarts — a title→ratingKey is stable, so this is the highest-hit-rate,
// lowest-risk piece of the derived cache (7-day TTL, no validator needed).
// `${section}|${title}|${year}|${guid}` -> item (a null is never cached here)
const _titleCache = new Map<string, PosterFields>()

export async function resolveTitle(
  section: number,
  title: string,
  year: number | null = null,
  guid: string | null = null,
): Promise<PosterFields | null> {
  const ck = `${section}|${title.toLowerCase()}|${year}|${(guid || "").toLowerCase()}`
  const memo = _titleCache.get(ck)
  if (memo !== undefined) return memo
  const cached = await cache.getResolved<PosterFields>(
    section,
    title,
    year,
    guid,
  )
  if (cached !== undefined) {
    // A cached hit is the resolved item; a cached `null` means "provably not in library",
    // which is worth remembering too (it saved the miss). Only positive hits go in L1, to
    // match the pre-cache behaviour that never memoized a null.
    if (cached) _titleCache.set(ck, cached)
    return cached
  }
  let mc: PlexContainer
  try {
    mc = container(
      await plexGet(
        `/library/sections/${section}/all?title=${encodeURIComponent(title)}&includeGuids=1&X-Plex-Container-Size=50`,
      ),
    )
  } catch {
    return null // transient — don't cache (plexGet already retried network/5xx)
  }
  const tl = title.toLowerCase()
  let best: PosterFields | null = null
  let bestScore = 0
  for (const metadata of mc.Metadata || []) {
    if (
      metadata.type !== "movie" &&
      metadata.type !== "show"
    )
      continue
    const candTitle = (metadata.title || "").toLowerCase()
    // `Guid` is not on the shared `PlexMetadata`; it arrives only with `includeGuids=1`.
    const guids = (
      (metadata.Guid as { id?: string }[] | undefined) || []
    ).map((guidEntry) => guidEntry.id)
    let score = 0
    if (guid && matchGuidHint(guid, guids)) score += 100
    if (year != null && metadata.year === year) score += 10
    else if (
      year != null &&
      metadata.year != null &&
      metadata.year !== year
    )
      score -= 5
    if (candTitle === tl) score += 5
    else if (candTitle.startsWith(tl)) score += 1
    const rk = String(metadata.ratingKey)
    const isBetter =
      best === null ||
      score > bestScore ||
      (score === bestScore &&
        /^\d+$/.test(rk) &&
        parseInt(rk, 10) < parseInt(best.ratingKey, 10))
    if (isBetter) {
      best = posterFields(metadata)
      bestScore = score
    }
  }
  if (best === null || bestScore <= 0) {
    await cache.putResolved(
      section,
      title,
      year,
      guid,
      null,
    ) // remember the miss (7d)
    return null
  }
  _titleCache.set(ck, best)
  await cache.putResolved(section, title, year, guid, best)
  return best
}

// --- resolve a raw queue value (ratingKey | title | {ratingKey,title}) -------- //
// `sections` is the set's section list; a title is tried in each (first hit wins), a
// ratingKey resolves globally via metadata.
export async function resolveValue(
  sections: SectionIds,
  value: unknown,
  opts: AccountScope = {},
): Promise<ResolvedItem | null> {
  // ratingKey (scalar number/numeric-string, or a mapping carrying one)
  let ratingKey: string | null = null
  let titleText: string | null = null
  if (value && typeof value === "object") {
    const mapping = value as {
      ratingKey?: unknown
      title?: unknown
      collection?: unknown
    }
    // `{collection: <name>}` is the entry form a collection takes since 2026-08-21, and it
    // resolves by NAME per section exactly as the `Collection: <name>` string below always
    // did. It was already a shape `entryKey()` and the engine's `describe()` understood, and
    // this resolver could not see it: every `{collection:}` entry painted as an UNRESOLVED
    // tile in the grid while playing perfectly. Read before the `title` branch, because a
    // collection entry may carry both.
    if (mapping.collection)
      return resolveCollection(
        sections,
        String(mapping.collection),
        opts,
      )
    if (mapping.ratingKey != null)
      ratingKey = String(mapping.ratingKey)
    if (mapping.title) titleText = String(mapping.title)
  } else if (
    typeof value === "number" ||
    /^\d+$/.test(String(value).trim())
  ) {
    ratingKey = String(value).trim()
  } else {
    titleText = String(value)
  }
  if (ratingKey) {
    // THE hot path: one call per queue entry, and until 2026-08-26 it was made on every single
    // /api/queues. 339 of the 377 Plex calls a warm page load made were this line.
    //
    // A MISS is cached as well as a hit (`{v: null}`), because a dead rating key is exactly
    // the entry somebody leaves in a queue for months — without it, the one line nothing can
    // resolve costs a live round trip forever.
    if (!opts.isFresh) {
      const hit = await cache.getItemMeta<PosterFields>(
        ratingKey,
        opts.account ?? "",
      )
      if (hit) return hit.v
    }
    let item: PosterFields | null = null
    try {
      const md = (container(
        await plexGet(
          `/library/metadata/${ratingKey}`,
          opts.token ?? null,
        ),
      ).Metadata || [])[0]
      if (md && (md.type === "movie" || md.type === "show"))
        item = posterFields(md)
    } catch {
      // A dead id resolves to null and is cached as one. A TRANSPORT failure must not be:
      // caching "Plex was down" as "this entry does not exist" would paint an unresolved tile
      // that never repairs itself, so nothing is written here.
      return null
    }
    await cache.putItemMeta(
      ratingKey,
      item,
      opts.account ?? "",
    )
    return item
  }
  if (!titleText) return null
  const collName = /^\s*collection:\s*(.+)$/i.exec(
    titleText,
  )?.[1]
  if (collName !== undefined)
    return resolveCollection(sections, collName, opts)
  const { title, year, guid } = parseTitleString(titleText)
  if (!title) return null
  for (const section of ([] as number[]).concat(sections)) {
    const hit = await resolveTitle(
      section,
      title,
      year,
      guid,
    )
    if (hit) return hit
  }
  return null
}

/**
 * One LEAF, named well enough to recognise in a list — what the Skipped panel prints.
 *
 * Deliberately not `resolveValue`, which answers only for a movie or a show: the things a
 * queue skips are mostly EPISODES, and `resolveValue` returns null for one. An episode also
 * cannot name itself ("Episode 5" is every show's episode 5), so the show and the S/E ride
 * along and the panel joins them.
 */
export interface ItemLabel {
  ratingKey: string
  type: string | null
  title: string
  year: number | null
  /** The Plex EDITION, for the same reason `CollectionChild` carries one: two skipped cuts
   *  of one film are otherwise the same row twice. */
  editionTitle: string | null
  /** Episodes only — the series this leaf belongs to. */
  show: string | null
  season: number | null
  episode: number | null
  posterRatingKey: string | null
  sourceTitle: string | null
}

/**
 * Read one ratingKey's display fields, whatever kind of item it is.
 *
 * Returns a placeholder rather than null for a dead id: a skip whose library item has since
 * been deleted must still show up in the panel with a working ✕, or the only way to clear it
 * is to hand-edit `sets.yaml`.
 */
export async function itemLabel(
  ratingKey: string | number,
): Promise<ItemLabel> {
  const rk = String(ratingKey)
  const missing: ItemLabel = {
    ratingKey: rk,
    type: null,
    title: `#${rk}`,
    year: null,
    editionTitle: null,
    show: null,
    season: null,
    episode: null,
    posterRatingKey: null,
    sourceTitle: null,
  }
  let md:
    | NonNullable<PlexContainer["Metadata"]>[number]
    | undefined
  try {
    md = (container(
      await plexGet(`/library/metadata/${rk}`),
    ).Metadata || [])[0]
  } catch {
    return missing
  }
  if (!md) return missing
  return {
    ratingKey: rk,
    type: md.type ?? null,
    title: md.title || `#${rk}`,
    year: md.year ?? null,
    editionTitle: md.editionTitle
      ? String(md.editionTitle)
      : null,
    // `grandparentTitle` is the SERIES on an episode; absent on everything else.
    show: md.grandparentTitle ?? null,
    season: md.parentIndex ?? null,
    episode: md.index ?? null,
    posterRatingKey: md.grandparentRatingKey
      ? String(md.grandparentRatingKey)
      : rk,
    sourceTitle:
      md.grandparentTitle ??
      md.Collection?.[0]?.tag ??
      null,
  }
}

/** One item's live watch state — the three fields a movie tile's badges are computed from. */
export interface ViewState {
  viewCount: number
  viewOffset: number
  duration: number
}

/**
 * Live watch state for MANY items in ONE call — Plex takes a comma-separated ratingKey list
 * on `/library/metadata/`, so N movie tiles cost one request, not N.
 *
 * Deliberately UNCACHED, which is the whole point: `resolveTile` reads a movie's viewCount
 * off `resolveTitle`, and that is the 7-day `resolved` cache, so a title-string entry's
 * watch state can be a week stale. Nothing busts it either — the now-playing invalidation
 * (sse.js) drops a SHOW's leaves and knows nothing about movies. Every caller here is asking
 * precisely because it must not be told last week's answer.
 *
 * `{}` on a failure rather than a throw: a missing view state means the caller falls back to
 * what the tile already said, never to a wrong badge.
 */
export async function viewStates(
  ratingKeys: readonly (string | number)[],
  token: string | null = null,
): Promise<Map<string, ViewState>> {
  const out = new Map<string, ViewState>()
  const keys = [
    ...new Set(ratingKeys.map(String).filter(Boolean)),
  ]
  if (!keys.length) return out
  try {
    const mc = container(
      await plexGet(
        `/library/metadata/${keys.join(",")}`,
        token,
      ),
    )
    for (const md of mc.Metadata || []) {
      // viewCount is OMITTED at 0 (see posterFields) — a missing count is unwatched, never
      // "unknown", which is what makes `Number(...) || 0` the right coercion here.
      out.set(String(md.ratingKey), {
        viewCount: Number(md.viewCount) || 0,
        viewOffset: Number(md.viewOffset) || 0,
        duration: Number(md.duration) || 0,
      })
    }
  } catch {
    /* the caller keeps whatever the tile already carried */
  }
  return out
}

// The show's episodes (allLeaves), SQLite-backed. This is the single biggest source of the
// 2.7 s: one call per show, and every restart lost the in-process cache. It is cached with a
// 24 h TTL AND busted precisely and for free by the MQTT now-playing watch (cache.dropLeaves
// from mqttc.onNowPlaying) — so a watch on the Shield refreshes exactly the one show that
// changed, and nothing else refetches. Returns the raw Metadata array (the shape both callers
// already parse), or [] on a hard failure. The section-listing validator
// (cache.getLeaves(rk, {updatedAt, viewedLeafCount})) is wired for the engine path (D3/C2);
// the display path here uses the TTL + invalidation, which gives the same warm-hit behaviour.
// The show's CURRENT watch aggregate — one light metadata call (the show node only, NOT its
// episodes). The `allLeaves` CONTAINER omits leafCount/viewedLeafCount/updatedAt, but the show
// node reports them and they are stable across calls, so this is the validator source that lets
// allLeaves self-heal (below). null on any read failure → callers fall back to the TTL path.
async function showAggregate(
  showRatingKey: string,
  token: string | null = null,
): Promise<ShowAggregate | null> {
  try {
    // `token` scopes viewedLeafCount to a specific profile (per-account validator); null = admin.
    const mc = container(
      await plexGet(
        `/library/metadata/${showRatingKey}`,
        token,
      ),
    )
    const show = (mc.Metadata || [])[0]
    if (!show) return null
    return {
      updatedAt: Number(show.updatedAt ?? 0),
      leafCount: Number(show.leafCount ?? 0),
      viewedLeafCount: Number(show.viewedLeafCount ?? 0),
    }
  } catch {
    return null
  }
}

async function allLeaves(
  showRatingKey: string | number,
  { token = null, account = "" }: AccountScope = {},
): Promise<PlexMetadata[] | null> {
  const rk = String(showRatingKey)
  // Per-account rows ('' = admin/Bob): the episode STRUCTURE is universal, but each leaf's
  // viewCount is the querying account's own — so a per-profile channel's editor keys its own
  // account and never inherits the admin's watched marks. The validator below is read under the
  // SAME token, since viewedLeafCount is per-account too.
  // (decision 2026-08-07-editor-episode-marks-per-account)
  // VALIDATE the cached episodes against the show's live (updatedAt, viewedLeafCount) so an
  // episode finished OUTSIDE the app's own flow — a manual Plex play, another client — self-
  // heals immediately instead of serving a stale next-up for up to the 24 h TTL. The MQTT
  // now-playing drop (cache.dropLeaves) only fires for watches the app started, which is why an
  // out-of-band completion used to stick. The validator is one light show-node call (no leaves);
  // when Plex is unreachable it is null and getLeaves falls back to the TTL — offline unchanged.
  // (decision 2026-08-07-leaves-cache-revalidates-on-read)
  //
  // ⚠️ NOT skipped on the cache-preferred read, and that is deliberate. It is one Plex call per
  // SHOW — 121 of them on a warm /api/queues, about half a second — and dropping it was tried
  // on 2026-08-26 and REVERTED the same hour. `isFresh` cannot separate the two callers that
  // matter: the browser's first paint (where a second of staleness is fine, because its own
  // refresh pass is already on the way) and the ENGINE building a lineup (where it is not,
  // because the stale answer gets QUEUED and played). Both read with `isFresh` false, so a
  // flag here would have silently handed the engine an episode somebody had already watched.
  // `e2e/leaves-revalidate-test.ts` failed on exactly that, which is what the gate is for.
  //
  // The cheap version of this is real and is NOT built: a section listing carries
  // (updatedAt, leafCount, viewedLeafCount) for every show in it, so one call could validate
  // all 121. It needs its own decision, because that listing has a 5-minute soft TTL and
  // "revalidates on read" would quietly become "revalidates within five minutes".
  const agg = await showAggregate(rk, token)
  const hit = await cache.getLeaves<PlexMetadata[]>(
    rk,
    agg,
    account,
  )
  if (hit) return hit
  const aggForWrite = agg
  let mc: PlexContainer
  try {
    mc = container(
      await plexGet(
        `/library/metadata/${rk}/allLeaves`,
        token,
      ),
    )
  } catch {
    return null // transient — caller treats null as "couldn't read", distinct from []
  }
  const eps = mc.Metadata || []
  // Store the validator fields from the SHOW-NODE aggregate (the allLeaves container omits them,
  // so reading them off `mc` stored 0s and the row could never validate). Fall back to the
  // container / leaf length only when the aggregate call failed.
  await cache.putLeaves(
    rk,
    {
      updatedAt:
        aggForWrite?.updatedAt ?? Number(mc.updatedAt ?? 0),
      leafCount:
        aggForWrite?.leafCount ??
        Number(mc.leafCount ?? eps.length),
      viewedLeafCount:
        aggForWrite?.viewedLeafCount ??
        Number(mc.viewedLeafCount ?? 0),
      payload: eps,
    },
    account,
  )
  return eps
}

/**
 * "This set skips nothing" — the default for every caller that has no set in hand.
 *
 * A shared frozen empty set rather than a fresh `new Set()` per call: `collectionNext` asks
 * `nextEpisode` once per member, and a rotation channel's member grid resolves hundreds of
 * tiles per paint.
 */
const NO_SKIPS: ReadonlySet<string> = new Set<string>()

// --- next unwatched episode for a series. Queues/admin read Bob's view; a per-profile channel
// passes `opts` ({token, account}) so allLeaves' viewCount IS that profile's watched state — no
// history API needed. Skips Season 0 specials and zero-duration items, matching the Python
// _keep_episode rule. null = fully watched.
// `start` (optional {season, episode}) floors the pick — the tile shows where a manual
// start override will actually begin, mirroring the engine's resolve_member floor.
// `skipped` is the SET's own skip list — the leaf keys it never plays (engine/resolve.ts owns
// the same rule at scan time; this keeps the tile's caption honest about it).
export async function nextEpisode(
  showRatingKey: string | number,
  start: Start | null = null,
  opts: AccountScope = {},
  skipped: ReadonlySet<string> = NO_SKIPS,
  includedSpecials: ReadonlySet<string> = NO_SKIPS,
  completed: ReadonlySet<string> | null = null,
  queueProgress: ReadonlyMap<
    string,
    { positionMs: number }
  > | null = null,
): Promise<NextEp | null> {
  const eps = await allLeaves(showRatingKey, opts)
  if (!eps) return null
  // A single-season show (every anime — Japan doesn't do American-style seasons) hides its
  // "S1", so the tile shows just "E5". Count DISTINCT real seasons (S0 specials don't count).
  const seasons = new Set<string>()
  for (const episode of eps) {
    if (
      isExtraOrPromo(episode) ||
      String(episode.parentIndex) === "0" ||
      !episode.duration
    )
      continue
    if (episode.parentIndex != null)
      seasons.add(String(episode.parentIndex))
  }
  const isMultiSeason = seasons.size > 1
  const ordered = episodesAtOrAfterStart(
    orderedPlayableEpisodes(eps, {
      included_specials: [...includedSpecials],
    }),
    start,
  )
  for (const episode of ordered) {
    // viewCount is OMITTED by Plex at 0, so a missing count is unwatched here — never watched.
    if (
      completed
        ? completed.has(String(episode.ratingKey))
        : Boolean(
            episode.viewCount && episode.viewCount > 0,
          )
    ) {
      continue
    }
    // On the set's SKIP list. Applied here as well as in the engine, or the tile would keep
    // naming an episode the next scan is never going to play — the caption and the playback
    // disagreeing is the whole failure this guards.
    if (skipped.has(String(episode.ratingKey))) continue
    // This next-up leaf is unwatched; a viewOffset means it was STARTED (mid-episode resume
    // point), which the tile surfaces as its "In Progress" badge (same predicate as the
    // engine's resume_offset: viewOffset > 0 AND unwatched).
    const viewOffset = queueProgress
      ? Number(
          queueProgress.get(String(episode.ratingKey))
            ?.positionMs,
        ) || 0
      : Number(episode.viewOffset) || 0
    return {
      ratingKey: String(episode.ratingKey),
      season: episode.parentIndex ?? null,
      episode: episode.index ?? null,
      title: episode.title || "",
      multiSeason: isMultiSeason,
      viewOffset,
      duration: Number(episode.duration) || 0,
      partiallyWatched: viewOffset > 0,
    }
  }
  return null
}

// Filtered episode counts for a show: {leafCount, viewedLeafCount} over its allLeaves, with the
// same real-episode definition the UI's "X/Y watched" reflects (regular specials in, OP/ED /
// trailers / clips out). null when the leaves can't be read. Replaces Plex's raw aggregate
// leafCount/viewedLeafCount, which include the intro/outro specials the owner does not want.
export async function episodeCounts(
  showRatingKey: string | number,
  opts: AccountScope = {},
): Promise<EpisodeCounts | null> {
  const eps = await allLeaves(showRatingKey, opts)
  return eps ? countEpisodes(eps) : null
}

// --- ordered children of a Collection (shared by collectionNext + the start editor) --- //
// `/library/collections/<rk>/children` returns them in the collection's own order
// (collectionSort), so no client-side re-sort is needed.
export async function collectionChildren(
  collectionRatingKey: string | number,
  { token = null, account = "" }: AccountScope = {},
): Promise<CollectionChild[] | null> {
  const rk = String(collectionRatingKey)
  // Per-account rows ('' = admin/Bob), for the same reason `leaves` has them: the member LIST
  // is universal but its progress fields are the querying account's own. Sharing one row is
  // what made a queue gated to Older Kids print the owner's "154/155 watched".
  const hit = await cache.getCollectionChildren<
    CollectionChild[]
  >(rk, null, account)
  if (hit) return hit
  let mc: PlexContainer
  try {
    mc = container(
      await plexGet(
        `/library/collections/${rk}/children`,
        token,
      ),
    )
  } catch {
    return null
  }
  // NOTE a SHOW's `viewCount` is its number of watched episodes, not a boolean — only a
  // movie/standalone child is "watched" by viewCount. A show reports progress instead
  // (viewedLeafCount/leafCount), which the start editor shows as "12/14 watched".
  //
  // A show child's counts come from its allLeaves filtered through countEpisodes — NOT Plex's
  // raw aggregate leafCount/viewedLeafCount, which include the intro/outro specials, trailers
  // and clips the owner does not want counted (decision 2026-08-07). The per-show allLeaves is
  // cached (24 h TTL + MQTT now-playing bust) and single-flighted, and collectionNext already
  // walks the same leaves, so this adds no cold Plex I/O beyond the first read.
  const children = await Promise.all(
    (mc.Metadata || []).map(
      async (ch): Promise<CollectionChild> => {
        let viewedLeafCount: number | null = null
        let leafCount: number | null = null
        if (ch.type === "show") {
          const counts = await episodeCounts(
            String(ch.ratingKey),
            { token, account },
          )
          if (counts) {
            viewedLeafCount = counts.viewedLeafCount
            leafCount = counts.leafCount
          }
        }
        return {
          ratingKey: String(ch.ratingKey),
          type: ch.type,
          title: ch.title || "",
          year: ch.year ?? null,
          editionTitle: ch.editionTitle
            ? String(ch.editionTitle)
            : null,
          watched:
            ch.type !== "show" &&
            Boolean(ch.viewCount && ch.viewCount > 0),
          // A movie/standalone member's own resume state, so a mid-movie collection tile can
          // say how far in / how long (a show member reports per-episode via nextEpisode).
          viewOffset: Number(ch.viewOffset) || 0,
          duration: Number(ch.duration) || 0,
          viewedLeafCount,
          leafCount,
        }
      },
    ),
  )
  await cache.putCollectionChildren(
    rk,
    {
      updatedAt: Number(mc.updatedAt ?? 0),
      childCount: Number(mc.childCount ?? children.length),
      payload: children,
    },
    account,
  )
  return children
}

/**
 * How many of this set's skips land INSIDE one entry — the number the entry sheet prints and
 * the tile tags.
 *
 * Needed because `skipped` is one flat list on the SET (matching a filtered pool's
 * `blocklist`), so nothing on an entry says whether any of those keys are its own. Without
 * this the panel could only say "some items may be skipped", which is not a fact worth
 * printing.
 *
 * Costs no extra Plex I/O in practice: both reads below are the cached ones the next-up
 * lookup has already made for this very tile (`allLeaves`, `collectionChildren`), and it
 * returns 0 without reading anything when the set skips nothing at all.
 *
 * DIRECT members only for a collection — a skipped EPISODE of a member show is not counted,
 * because reaching it means walking every member's leaves, and the member list does not offer
 * that drill-in either. The count is of the rows the panel shows.
 */
export async function countSkippedInside(
  ratingKey: string | number,
  type: string | null | undefined,
  skipped: ReadonlySet<string>,
  opts: AccountScope = {},
): Promise<number> {
  if (!skipped.size) return 0
  if (type === "show") {
    const leaves = await allLeaves(ratingKey, opts)
    if (!leaves) return 0
    return leaves.filter((leaf) =>
      skipped.has(String(leaf.ratingKey)),
    ).length
  }
  if (type === "collection") {
    const children = await collectionChildren(
      ratingKey,
      opts,
    )
    if (!children) return 0
    return children.filter((ch) =>
      skipped.has(String(ch.ratingKey)),
    ).length
  }
  return 0
}

// A start floor for a COLLECTION entry: {series, season, episode} — `series` names the member
// to begin at (its ratingKey, or its title for a hand-written YAML entry). Members BEFORE it
// in collection order are skipped entirely. Returns the index of that member, or -1.
function startMemberIndex(
  children: CollectionChild[],
  start: Start | null,
): number {
  if (!start || start.series == null) return -1
  const want = String(start.series).trim().toLowerCase()
  return children.findIndex(
    (ch) =>
      String(ch.ratingKey) === want ||
      ch.title.trim().toLowerCase() === want,
  )
}

// --- every playable episode of a series, grouped by season -------------------- //
// Feeds the "Start from…" editor, which picks a real episode by name instead of asking for a
// number typed blind. Same filters the engine plays by (`_keep_episode`): Season 0 specials
// and zero-duration items never appear, because a start can never land on one. `watched` is
// the admin (Bob) view state by default, or a specific profile's when a managed-user `token`
// is passed — so a per-profile channel's editor marks what THAT profile has already seen.
export async function showEpisodes(
  showRatingKey: string | number,
  opts: AccountScope = {},
  isIncludingSpecialChoices = false,
): Promise<ShowEpisodes | null> {
  // `opts` ({token, account}) scopes the `watched` marks to a specific profile — a per-profile
  // channel's start editor shows THAT profile's history, not the admin's. Empty for
  // queues/admin, preserving Bob's-view behaviour.
  const eps = await allLeaves(showRatingKey, opts)
  if (!eps) return null
  // The member editor asks for regular specials because a hidden row cannot be selected
  // later. The Start editor keeps the playback list: no Season 0 on a normal show. Trailers,
  // OP/ED items and clips stay absent from both.
  const realSeasonCount = new Set(
    eps
      .filter(
        (episode) =>
          isCountableEpisode(episode) &&
          episodeSeason(episode) !== 0,
      )
      .map((episode) => episodeSeason(episode)),
  ).size
  const hasRealSeasons = realSeasonCount > 0
  const seasons = new Map<number, ShowEpisodeRow[]>() // season number -> [{episode, title, watched}]
  for (const episode of eps) {
    if (isIncludingSpecialChoices) {
      if (!isCountableEpisode(episode)) continue
    } else if (
      !isPlayableEpisode(episode, {
        isIncludingSpecials: !hasRealSeasons,
      })
    )
      continue
    const seasonNumber = Number(episode.parentIndex ?? 1)
    let rows = seasons.get(seasonNumber)
    if (!rows) {
      rows = []
      seasons.set(seasonNumber, rows)
    }
    rows.push({
      ratingKey: String(episode.ratingKey ?? ""),
      episode: episode.index ?? null,
      title: episode.title || "",
      watched: Boolean(
        episode.viewCount && episode.viewCount > 0,
      ),
    })
  }
  const out = [...seasons.entries()]
    .sort((left, right) =>
      left[0] === 0
        ? 1
        : right[0] === 0
          ? -1
          : left[0] - right[0],
    )
    .map(([season, episodes]) => ({ season, episodes }))
  return { multiSeason: realSeasonCount > 1, seasons: out }
}

// --- next-up member of a Collection (mirrors queue_builder collection_items) --- //
// A Collection tile plays its members in collection order, each member's unwatched episodes
// back-to-back (queue_builder/plex.py collection_children + collection_items). So the tile's
// "next" is the FIRST member (in that order) that still has something unwatched: a show's
// next unwatched episode, or an unwatched movie/standalone member. Null = every member
// watched (or the children couldn't be fetched — the caller falls back to the item count).
// viewCount is Bob's admin watched state, same basis as nextEpisode().
//
// The result carries the MEMBER's identity (ratingKey/year/position) as well as the episode,
// because the tile renders member-first: the poster and the title line are the member series,
// and the collection itself becomes the badge (decision `…-collection-tiles-are-member-first`).
// `start` (optional {series, season, episode}) floors the pick exactly like the engine does:
// members before `series` are skipped, and that member's episodes are floored at {season,
// episode}.
export async function collectionNext(
  collectionRatingKey: string | number,
  start: Start | null = null,
  opts: AccountScope = {},
  skipped: ReadonlySet<string> = NO_SKIPS,
  includedSpecials: ReadonlySet<string> = NO_SKIPS,
  collectionOrder: readonly string[] = [],
  completed: ReadonlySet<string> | null = null,
  queueProgress: ReadonlyMap<
    string,
    { positionMs: number }
  > | null = null,
): Promise<CollectionNextEp | null> {
  // Read as the SAME account the next-up below is resolved as. This used to be an admin read
  // with a comment conceding that "a rare movie child's `watched` short-circuit still reads the
  // admin view" — which meant a collection whose next member is a MOVIE skipped it on the
  // strength of someone else having seen it. Shows were already per-account via nextEpisode.
  let children = await collectionChildren(
    collectionRatingKey,
    opts,
  )
  if (!children) return null
  if (collectionOrder.length) {
    const rank = new Map(
      collectionOrder.map((key, index) => [
        String(key),
        index,
      ]),
    )
    children = children
      .map((child, plexIndex) => ({
        child,
        plexIndex,
        rank: rank.get(String(child.ratingKey)),
      }))
      .sort(
        (left, right) =>
          (left.rank ??
            collectionOrder.length + left.plexIndex) -
          (right.rank ??
            collectionOrder.length + right.plexIndex),
      )
      .map(({ child }) => child)
  }
  const floorAt = startMemberIndex(children, start)
  // Which member the manual start names — the tile's start chip says so in its tooltip (the
  // member that plays NEXT can be a later one, once the start member is fully watched).
  const startMember =
    floorAt >= 0 ? (children[floorAt]?.title ?? null) : null
  let position = 0
  for (let index = 0; index < children.length; index++) {
    if (floorAt >= 0 && index < floorAt) continue // member is before the manual start
    const ch = children[index]
    if (!ch) continue // unreachable — `i < children.length`; index reads are unchecked
    // A skipped CHILD goes whole, matching `resolve.collectionItems`: the collection is the
    // member, its children are the items inside it.
    if (skipped.has(String(ch.ratingKey))) continue
    // Position is in the collection that can still play. A skipped child is absent from that
    // collection, so it cannot consume a place in the "N of M" progress readout.
    position += 1
    const where = {
      member: ch.title,
      memberRatingKey: ch.ratingKey,
      memberYear: ch.year,
      // The member's own edition, so the tile can say WHICH cut it is about to play. A show
      // member has none, and passing the collection's would be a different item's label.
      memberEdition:
        ch.type === "show" ? null : ch.editionTitle,
      position,
      startMember,
    }
    if (ch.type === "show") {
      let ep = null
      try {
        // The episode floor applies only to the member the start names, not to later ones.
        ep = await nextEpisode(
          ch.ratingKey,
          floorAt === index ? start : null,
          opts,
          skipped,
          includedSpecials,
          completed,
          queueProgress,
        )
      } catch {
        /* skip a show we can't read; try the next member */
      }
      if (ep) return { ...where, kind: "show", ...ep }
    } else {
      // movie / episode / standalone member: unwatched unless it carries a viewCount.
      if (
        completed
          ? completed.has(String(ch.ratingKey))
          : ch.watched
      )
        continue
      const viewOffset = queueProgress
        ? Number(
            queueProgress.get(String(ch.ratingKey))
              ?.positionMs,
          ) || 0
        : Number(ch.viewOffset) || 0
      return {
        // A movie child IS the leaf, so the skippable key and the member key are the same one.
        ...where,
        kind: "movie",
        ratingKey: ch.ratingKey,
        title: ch.title,
        viewOffset,
        duration: Number(ch.duration) || 0,
        partiallyWatched: viewOffset > 0,
      }
    }
  }
  return null
}

// --- live now-playing -> which TILE is it? ----------------------------------- //
// HA hands us only the ratingKey of the exact item on screen, but a queue tile can be a
// SERIES (the key is one of its episodes) or a COLLECTION (the key is one of its members).
// One metadata read per newly-seen key resolves both parents; cached because the answer is
// immutable for that key, so re-plays and pause/resume storms cost nothing.
const _playCtx = new Map<string, PlayingContext>() // ratingKey -> context
export async function playingContext(
  ratingKey: string | number,
): Promise<PlayingContext | null> {
  const key = String(ratingKey)
  const memo = _playCtx.get(key)
  if (memo !== undefined) return memo
  let md:
    | NonNullable<PlexContainer["Metadata"]>[number]
    | undefined
  try {
    md = (container(
      await plexGet(`/library/metadata/${key}`),
    ).Metadata || [])[0]
  } catch {
    return null // transient — don't cache a failure
  }
  if (!md) return null
  const ctx: PlayingContext = {
    ratingKey: key,
    type: md.type || null,
    // An episode's grandparent IS its series, which is what a series tile stores.
    showRatingKey:
      md.grandparentRatingKey != null
        ? String(md.grandparentRatingKey)
        : null,
    // Collection membership comes back as name tags, and a collection tile is stored by
    // name ("Collection: <name>") — so names are the only join available here.
    collections: (md.Collection || [])
      .map((collection) => collection.tag)
      .filter((tag): tag is string => Boolean(tag)),
  }
  _playCtx.set(key, ctx)
  return ctx
}

// --- poster proxy: fetch a transcoded poster server-side (token never hits the
// browser). 480x720 (not the full-res art): tiles render ~158 CSS px, so this stays
// sharp through 150% zoom / 2-3x DPR screens — 300px visibly pixelated there — while
// still ~10x smaller than the originals. Falls back to the raw thumb.
const _thumbPath = new Map<string, string>() // ratingKey -> thumb path
const POSTER_TIMEOUT_MS = 8000 // the same per-attempt budget as plexGet
const POSTER_MAX_REDIRECTS = 3
export async function thumb(
  ratingKey: string,
  // `jpeg` asks the transcoder for a JPEG. Without it Plex can answer in a much heavier
  // encoding at the same size: one show's 480x720 poster measured 519,897 bytes plain and
  // 91,024 bytes as `format=jpeg` (2026-11-17), and the chooser keeps at most 512,000.
  { format }: { format?: "jpeg" } = {},
): Promise<PosterImage | null> {
  let tp: string | null | undefined =
    _thumbPath.get(ratingKey)
  if (!tp) {
    const md = (container(
      await plexGet(`/library/metadata/${ratingKey}`),
    ).Metadata || [])[0]
    tp = md?.thumb ? md.thumb : null
    if (tp) _thumbPath.set(ratingKey, tp)
  }
  if (!tp) return null
  const tok = encodeURIComponent(PLEX_TOKEN)
  const transcode =
    `${PLEX_URL}/photo/:/transcode?width=480&height=720&minSize=1&upscale=0` +
    (format ? `&format=${format}` : "") +
    `&url=${encodeURIComponent(tp)}&X-Plex-Token=${tok}`
  const sep = tp.includes("?") ? "&" : "?"
  const raw = `${PLEX_URL}${tp}${sep}X-Plex-Token=${tok}` // fall back to raw art
  for (const url of [transcode, raw]) {
    const poster = await posterBytes(url)
    if (poster) return poster
  }
  return null
}

// One poster read from PLEX_URL. It goes through the scoped LAN `agent`, like every other
// PLEX_URL call, so a self-signed local server still serves posters without a process-wide
// TLS bypass. The timeout covers the body too: a stalled poster must not hold a page tile.
//
// `undici.request` does not follow redirects, and the global `fetch` this replaced did. So a
// redirect is followed here, a bounded number of times. A hop that stays on PLEX_URL's origin
// keeps the scoped agent; a hop to any other origin goes through the global `fetch`, which
// checks certificates, so the LAN exception never reaches another host.
async function posterBytes(
  url: string,
  hops = 0,
): Promise<PosterImage | null> {
  const res = await request(url, {
    dispatcher: agent,
    signal: AbortSignal.timeout(POSTER_TIMEOUT_MS),
  })
  const location = res.headers.location
  const next = Array.isArray(location)
    ? location[0]
    : location
  if (
    res.statusCode >= 300 &&
    res.statusCode < 400 &&
    next &&
    hops < POSTER_MAX_REDIRECTS
  ) {
    await res.body.dump() // release the pooled socket
    const target = new URL(next, url)
    if (target.origin === new URL(PLEX_URL).origin)
      return posterBytes(target.href, hops + 1)
    return verifiedPosterBytes(target.href)
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    await res.body.dump() // release the pooled socket
    return null
  }
  const type = res.headers["content-type"]
  return {
    contentType:
      (Array.isArray(type) ? type[0] : type) ||
      "image/jpeg",
    buffer: Buffer.from(await res.body.arrayBuffer()),
  }
}

// A poster redirect that leaves PLEX_URL's origin: full certificate checks, and `fetch`
// follows any further redirects itself.
async function verifiedPosterBytes(
  url: string,
): Promise<PosterImage | null> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(POSTER_TIMEOUT_MS),
  })
  if (!res.ok) return null
  return {
    contentType:
      res.headers.get("content-type") || "image/jpeg",
    buffer: Buffer.from(await res.arrayBuffer()),
  }
}
