// D3 of the Python → Node port: the DETERMINISTIC selection core, ported from
// queue_builder/plex.py. This first slice is the unwatched-buckets pool that the kid rotation
// is built from — the deterministic input the RNG shuffle later orders (see
// docs/d3-engine-parity-corpus.md for why parity compares this, not the shuffled result).
//
// Ported here: _watched_for_set, episodic_shows, section_items, show_episodes, _rating_ok,
// _int0, _at_or_after_start, _multi_season, unwatched_buckets, plus the collection-expansion
// blocklist (find_collection / collection_children / _expanded_blocklist). The client (live undici or corpus replay) supplies `container(path, token)` +
// `accountToken(uuid)` — either may return a Promise; every engine call site awaits them so both
// work. Pure helpers stay sync.
//

import { defined } from "../defined.js"
import { WATCH_COUNT_ACCOUNTS } from "../env.js"
import { mapLimit } from "../routes/mapLimit.js"
import type {
  Bucket,
  EngineBinding,
  PlexClient,
  PlexMetadata,
  PoolItem,
  Start,
} from "../types.js"
import { setSections } from "./routing.js"
import type { Rng } from "./weight.js"
import { toWeight } from "./weight.js"

/**
 * A Plex auth token as this layer passes it around: null = the admin/default `X-Plex-Token`,
 * a string = a managed account's. `undefined` is admitted because `providers/plex.js` reads it
 * off an optional `BucketsContext` field — `PlexClient.container` treats undefined and null
 * identically (both select the admin corpus/token), so nothing here branches on the difference.
 */
type Token = string | null | undefined

/**
 * The cfg slice the selection core reads. Structural and all-optional on purpose: this is handed
 * a `RoutingRotationCfg` in production, a `RoutingQueueCfg` through `watchedForSet`, and the
 * fixture cfgs the parity gates build — every field is already read defensively below.
 */
type SelectCfg = {
  episodic_sections?: readonly number[] | null
  item_sections?: readonly number[] | null
  blocklist?: readonly unknown[] | null
  starts?: Record<string, Start | undefined> | null
  weights?: Record<string, unknown> | null
  /** `restart` = a FINISHED show goes back to its start floor instead of leaving the pool.
   *  Anything else (including absent) = drop, which is what this has always done. */
  on_complete?: string
  /** Per-show overrides of the above, keyed by ratingKey (`section-<id>` for an item bucket).
   *  Absent, or unrecognised, follows the pool. */
  on_complete_by_show?: Record<string, string> | null
}

/** One library row `episodicShows` / `sectionItems` hand to `unwatchedBuckets`. */
interface LibraryRow {
  ratingKey: string
  title: string | undefined
  section: number | string
}

// Plex omits viewCount at 0, so a missing/non-numeric value reads as 0 = unwatched (never as
// watched — the resume-in-queue bug). Port of plex.py _int0.
export function int0(value: unknown): number {
  // `String(v)` only spells out the ToString `parseInt` already does to its argument.
  const parsed = parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

// allowed=null => no content-rating cap. Port of plex.py _rating_ok.
function ratingOk(
  item: PlexMetadata,
  allowed: ReadonlySet<string> | null | undefined,
): boolean {
  if (allowed == null) return true
  return allowed.has(String(item.contentRating))
}

// False if `ep` sorts BEFORE the manual start floor {season, episode}. Port of _at_or_after_start.
export function atOrAfterStart(
  ep: { season?: unknown; episode?: unknown },
  start: Start | null | undefined,
): boolean {
  if (!start || start.episode == null) return true
  const toIntOr = (
    value: unknown,
    fallback = 0,
  ): number => {
    const parsed = parseInt(String(value), 10)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  const es = toIntOr(ep.season)
  const ee = toIntOr(ep.episode)
  const ss = toIntOr(start.season, 1)
  const se = toIntOr(start.episode, 1)
  return es > ss || (es === ss && ee >= se) // tuple >= (ss, se)
}

// True if a show spans more than one real season (S0 specials don't count). Port of _multi_season.
export function multiSeason(
  allEps: readonly { season?: unknown }[],
): boolean {
  const seasons = new Set()
  for (const allEpisode of allEps) {
    const season = String(allEpisode.season)
    if (season !== "None" && season !== "0")
      seasons.add(season)
  }
  return seasons.size > 1
}

// Shows (type=2) across `sections`, kept only if contentRating is allowed. Port of episodic_shows.
async function episodicShows(
  client: PlexClient,
  sections: readonly (number | string)[],
  allowed: ReadonlySet<string> | null | undefined,
  blocked: ReadonlySet<string>,
  token: Token,
): Promise<LibraryRow[]> {
  const shows: LibraryRow[] = []
  for (const sec of sections) {
    const mc = await client.container(
      `/library/sections/${sec}/all?type=2&X-Plex-Container-Size=5000`,
      token,
    )
    for (const show of mc.Metadata || []) {
      const rk = String(show.ratingKey)
      if (blocked.has(rk) || !ratingOk(show, allowed))
        continue
      shows.push({
        ratingKey: rk,
        title: show.title,
        section: sec,
      })
    }
  }
  return shows
}

// Standalone items (type=1, e.g. Shorts) across `sections`, rating-filtered. Port of section_items.
async function sectionItems(
  client: PlexClient,
  sections: readonly (number | string)[],
  allowed: ReadonlySet<string> | null | undefined,
  blocked: ReadonlySet<string>,
  token: Token,
): Promise<LibraryRow[]> {
  const items: LibraryRow[] = []
  for (const sec of sections) {
    const mc = await client.container(
      `/library/sections/${sec}/all?type=1&X-Plex-Container-Size=10000`,
      token,
    )
    for (const movie of mc.Metadata || []) {
      const rk = String(movie.ratingKey)
      if (blocked.has(rk) || !ratingOk(movie, allowed))
        continue
      items.push({
        ratingKey: rk,
        title: movie.title,
        section: sec,
      })
    }
  }
  return items
}

// Ordered flat episode list for a show (allLeaves), season/episode preserved. Port of show_episodes.
export async function showEpisodes(
  client: PlexClient,
  showRatingKey: string | number,
  token: Token,
): Promise<PoolItem[]> {
  const mc = await client.container(
    `/library/metadata/${showRatingKey}/allLeaves`,
    token,
  )
  return (mc.Metadata || []).map((episode) => ({
    ratingKey: String(episode.ratingKey),
    title: episode.title,
    show: episode.grandparentTitle,
    season: episode.parentIndex,
    episode: episode.index,
    duration: episode.duration,
    type: episode.type,
    extraType: episode.extraType,
    viewCount: int0(episode.viewCount),
    viewOffset: int0(episode.viewOffset),
    originallyAvailableAt:
      typeof episode.originallyAvailableAt === "string"
        ? episode.originallyAvailableAt
        : null,
  }))
}

// The path of one page of one account's history (optionally one section).
function historyPath(
  accountId: number | string,
  sectionId: number | string | null | undefined,
  start: number,
  page: number,
): string {
  const pairs: [string, number | string][] = [
    ["accountID", accountId],
    ["X-Plex-Container-Start", start],
    ["X-Plex-Container-Size", page],
    ["sort", "viewedAt:desc"],
  ]
  if (sectionId != null)
    pairs.push(["librarySectionID", sectionId])
  // urlencode mirrors Python's exactly (the sha1 corpus key is over this literal string).
  const query = pairs
    .map(
      ([pair, paramValue]) =>
        `${encQ(pair)}=${encQ(paramValue)}`,
    )
    .join("&")
  return `/status/sessions/history/all?${query}`
}

// One page of history and the total Plex reports for the whole list.
async function historyPage(
  client: PlexClient,
  accountId: number | string,
  sectionId: number | string | null | undefined,
  start: number,
  page: number,
): Promise<{ rows: PlexMetadata[]; total: number }> {
  const mc = await client.container(
    historyPath(accountId, sectionId, start, page),
    null,
  )
  return {
    rows: mc.Metadata || [],
    total:
      mc.totalSize != null
        ? mc.totalSize
        : mc.size != null
          ? mc.size
          : 0,
  }
}

// Every history row for one account (optionally one section). Port of _iter_history.
export async function* iterHistory(
  client: PlexClient,
  accountId: number | string,
  sectionId?: number | string | null,
  page = 500,
): AsyncGenerator<PlexMetadata, void, void> {
  let start = 0
  for (;;) {
    const { rows, total } = await historyPage(
      client,
      accountId,
      sectionId,
      start,
      page,
    )
    for (const row of rows) yield row
    start += rows.length
    if (!rows.length || start >= total) break
  }
}

/** How many pages of one history list Plex is asked for at once. */
const HISTORY_PAGES_AT_ONCE = 4

// The history rows from `start` to the end, one page after another, as `iterHistory` reads them.
async function historyFrom(
  client: PlexClient,
  accountId: number | string,
  sectionId: number | string | null | undefined,
  from: number,
  page: number,
): Promise<PlexMetadata[]> {
  const out: PlexMetadata[] = []
  let start = from
  for (;;) {
    const { rows, total } = await historyPage(
      client,
      accountId,
      sectionId,
      start,
      page,
    )
    out.push(...rows)
    start += rows.length
    if (!rows.length || start >= total) return out
  }
}

/**
 * Every history row for one account (optionally one section), as `iterHistory` reads them, in
 * the same order. The first page gives the total, and the other pages are then read a few at a
 * time: Plex answers history pages at once much faster than one after another. When a page
 * does not agree with the first page's total (the history changed while it was read), the list
 * is read again one page at a time. A short first page is followed one page at a time, as
 * `iterHistory` follows it.
 */
export async function historyRows(
  client: PlexClient,
  accountId: number | string,
  sectionId?: number | string | null,
  page = 500,
): Promise<PlexMetadata[]> {
  const first = await historyPage(
    client,
    accountId,
    sectionId,
    0,
    page,
  )
  if (
    !first.rows.length ||
    first.rows.length >= first.total
  )
    return first.rows
  if (first.rows.length < page)
    return [
      ...first.rows,
      ...(await historyFrom(
        client,
        accountId,
        sectionId,
        first.rows.length,
        page,
      )),
    ]
  const rest: number[] = []
  for (let start = page; start < first.total; start += page)
    rest.push(start)
  const pages = await mapLimit(
    rest,
    HISTORY_PAGES_AT_ONCE,
    (start) =>
      historyPage(
        client,
        accountId,
        sectionId,
        start,
        page,
      ),
  )
  const isWhole = pages.every(
    (read, index) =>
      read.total === first.total &&
      read.rows.length ===
        Math.min(page, first.total - defined(rest[index])),
  )
  return isWhole
    ? [first.rows, ...pages.map((read) => read.rows)].flat()
    : historyFrom(client, accountId, sectionId, 0, page)
}

/** How many rows one page of a bounded history read asks for. */
const HISTORY_SINCE_PAGE = 200

/**
 * Every history row for one account played at or after `sinceSec`, newest first.
 *
 * BOUNDED ON THE SERVER: Plex filters with `viewedAt>=`, so a seasonal queue reads its own
 * season and nothing older — about one page for a household's seven weeks. The pages follow
 * one after another and stop at the first short page or at the total.
 */
export async function historySince(
  client: PlexClient,
  accountId: number | string,
  sinceSec: number,
  page = HISTORY_SINCE_PAGE,
): Promise<PlexMetadata[]> {
  const out: PlexMetadata[] = []
  for (let start = 0; ; ) {
    const query = [
      ["accountID", accountId],
      // `viewedAt>` is the KEY and the number is its value: Plex reads the operator off the
      // end of the name, so it is encoded with the name.
      ["viewedAt>", Math.max(0, Math.floor(sinceSec))],
      ["sort", "viewedAt:desc"],
      ["X-Plex-Container-Start", start],
      ["X-Plex-Container-Size", page],
    ]
      .map(
        ([name, value]) => `${encQ(name)}=${encQ(value)}`,
      )
      .join("&")
    const mc = await client.container(
      `/status/sessions/history/all?${query}`,
      null,
    )
    const rows = mc.Metadata || []
    out.push(...rows)
    start += rows.length
    const total =
      mc.totalSize != null ? Number(mc.totalSize) : null
    if (
      rows.length < page ||
      (total != null && start >= total)
    )
      return out
  }
}

// quote_plus: ':' -> '%3A', space -> '+'. Keys here have no chars that encode differently.
function encQ(value: unknown): string {
  return encodeURIComponent(String(value))
    .replace(/%20/g, "+")
    .replace(
      /[!'()*~]/g,
      (match) =>
        "%" +
        match.charCodeAt(0).toString(16).toUpperCase(),
    )
}

// Watched ratingKeys for a set, using the binding's own accounts. Port of _watched_for_set.
export async function watchedForSet(
  client: PlexClient,
  cfg: SelectCfg,
  binding: EngineBinding | null | undefined,
): Promise<Set<string>> {
  const accts =
    binding?.watch_count_accounts || WATCH_COUNT_ACCOUNTS
  const sections = setSections(cfg)
  // Each account and section is its own paged read, and the answer is their union, so they are
  // read at once rather than one after another. The pages after the first of one read are read
  // a few at a time too (`historyRows`).
  const reads = await Promise.all(
    accts.flatMap((acct) =>
      sections.map(async (sec) =>
        (await historyRows(client, acct, sec))
          .filter((row) => row.ratingKey != null)
          .map((row) => String(row.ratingKey)),
      ),
    ),
  )
  return new Set(reads.flat())
}

// Plex library type of a section ("movie"|"show"|…). Port of section_kind (no module cache —
// one container read; behaviourally identical, avoids stale-cache footguns across clients).
async function sectionKind(
  client: PlexClient,
  section: number | string,
): Promise<string | undefined> {
  const mc = await client.container(
    "/library/sections",
    null,
  )
  for (const directory of mc.Directory || [])
    if (String(directory.key) === String(section))
      return directory.type
  return undefined
}

// {ratingKey: title} for a MOVIE library's rating-allowed films. Port of _movie_films.
async function movieFilms(
  client: PlexClient,
  section: number | string,
  allowed: ReadonlySet<string> | null | undefined,
  token: Token,
): Promise<Map<string, string | undefined>> {
  const mc = await client.container(
    `/library/sections/${section}/all?type=1&X-Plex-Container-Size=10000`,
    token,
  )
  const out = new Map<string, string | undefined>()
  for (const movie of mc.Metadata || [])
    if (ratingOk(movie, allowed))
      out.set(String(movie.ratingKey), movie.title)
  return out
}

// {showRatingKey: title} for a SHOW library's ONE-EPISODE entries (anime films). Port of _show_films.
async function showFilms(
  client: PlexClient,
  section: number | string,
  allowed: ReadonlySet<string> | null | undefined,
  token: Token,
): Promise<Map<string, string | undefined>> {
  const mc = await client.container(
    `/library/sections/${section}/all?type=2&X-Plex-Container-Size=5000`,
    token,
  )
  const out = new Map<string, string | undefined>()
  for (const show of mc.Metadata || [])
    if (show.leafCount === 1 && ratingOk(show, allowed))
      out.set(String(show.ratingKey), show.title)
  return out
}

// (counts, titles) for every rewatchable item these accounts have SEEN. Port of rewatch_counts:
// the pool IS the history, so the "seen at least once" floor is structural. counts[rk] is the
// view count (the weighting input); the weighted PICK is rng and stays a per-language test.
export async function rewatchCounts(
  client: PlexClient,
  sections: readonly (number | string)[],
  allowed: ReadonlySet<string> | null | undefined,
  accts: readonly number[] | null | undefined,
  token: Token,
): Promise<{
  counts: Map<string, number>
  titles: Map<string, string | undefined>
}> {
  const counts = new Map<string, number>()
  const titles = new Map<string, string | undefined>()
  for (const sec of sections) {
    const isShow =
      (await sectionKind(client, sec)) === "show"
    const films = isShow
      ? await showFilms(client, sec, allowed, token)
      : await movieFilms(client, sec, allowed, token)
    if (!films.size) continue
    for (const acct of accts || WATCH_COUNT_ACCOUNTS) {
      for await (const row of iterHistory(
        client,
        acct,
        sec,
      )) {
        const rk = String(row.ratingKey)
        if (isShow) {
          // `split` always yields at least one element, so `pop()` is never undefined here.
          const showRk = String(row.grandparentKey || "")
            .split("/")
            .pop() as string
          if (!films.has(showRk)) continue
          titles.set(rk, films.get(showRk))
        } else if (films.has(rk)) {
          titles.set(rk, films.get(rk))
        } else {
          continue
        }
        counts.set(rk, (counts.get(rk) || 0) + 1)
      }
    }
  }
  return { counts, titles }
}

// ratingKey of the Collection titled `name` in `section` (type=18), or null. Case-insensitive
// exact title match. Port of find_collection. (No per-scan cache — one container read per lookup;
// behaviourally identical, and the port has no module-level state to go stale across clients.)
export async function findCollection(
  client: PlexClient,
  section: number | string,
  name: string,
  token: Token,
): Promise<string | null> {
  let mc: Awaited<ReturnType<typeof client.container>>
  try {
    mc = await client.container(
      `/library/sections/${section}/collections?X-Plex-Container-Size=1000`,
      token,
    )
  } catch {
    return null // network/query hiccup (or corpus miss): unresolved this scan, never crash
  }
  const want = name.trim().toLowerCase()
  for (const collection of mc.Metadata || []) {
    if (
      String(collection.title || "")
        .trim()
        .toLowerCase() === want
    )
      return String(collection.ratingKey)
  }
  return null
}

// Ordered child items of a collection (the collection's own `collectionSort` order — no
// client-side re-sort). Port of collection_children.
export async function collectionChildren(
  client: PlexClient,
  ratingKey: string | number,
  token: Token,
): Promise<PlexMetadata[]> {
  try {
    const mc = await client.container(
      `/library/collections/${ratingKey}/children`,
      token,
    )
    return mc.Metadata || []
  } catch {
    return []
  }
}

// The set's blocklist as concrete ratingKeys to drop from the pool. Each entry is either a bare
// ratingKey or a "Collection: <name>" string — the latter is expanded to every member's ratingKey
// (searched across the set's sections; a shows collection contributes show ratingKeys that
// episodic_shows drops, a shorts collection contributes item ratingKeys that section_items drops).
// Unresolvable collection names are skipped. Port of _expanded_blocklist.
async function expandedBlocklist(
  client: PlexClient,
  cfg: SelectCfg,
  token: Token,
): Promise<Set<string>> {
  const out = new Set<string>()
  let sections: number[] | null = null
  for (const entry of cfg.blocklist || []) {
    const trimmed = String(entry).trim()
    if (!/^collection:/i.test(trimmed)) {
      out.add(trimmed)
      continue
    }
    const name = trimmed
      .split(":")
      .slice(1)
      .join(":")
      .trim()
    if (!name) continue
    if (sections === null) sections = setSections(cfg) || []
    for (const sec of sections) {
      const crk = await findCollection(
        client,
        sec,
        name,
        token,
      )
      if (crk) {
        for (const ch of await collectionChildren(
          client,
          crk,
          token,
        ))
          out.add(String(ch.ratingKey))
        break
      }
    }
  }
  return out
}

/**
 * A cfg that names NO library, resolved to every video library there is.
 *
 * "No boxes checked = all of them" (decision
 * `2026-08-17-no-libraries-checked-means-every-library`), and this is the one place in the
 * engine where that has to be spelled out: a filter over an empty list drops everything,
 * so an unscoped channel used to compute an empty pool and read as "nothing to watch".
 *
 * The split follows PLEX's own library types, because the two arrays mean different things
 * to the pool below — a `show` library contributes one bucket per show, a `movie` library
 * one bucket for the whole section. Anything non-video (music, photos) is not eligible and
 * is dropped, exactly as the editor's own picker drops it.
 *
 * A cfg that names ANY library is returned untouched, so every existing channel — and both
 * parity corpora — compute exactly what they computed before.
 */
async function scopedCfg(
  client: PlexClient,
  cfg: SelectCfg,
): Promise<SelectCfg> {
  if (
    (cfg.episodic_sections || []).length ||
    (cfg.item_sections || []).length
  )
    return cfg
  const episodic: number[] = []
  const items: number[] = []
  try {
    const mc = await client.container(
      "/library/sections",
      null,
    )
    for (const directory of mc.Directory || []) {
      const key = parseInt(String(directory.key), 10)
      if (!Number.isFinite(key)) continue
      if (directory.type === "show") episodic.push(key)
      else if (directory.type === "movie") items.push(key)
    }
  } catch {
    // Plex unreachable: fall through with the cfg as given. An empty pool is what the
    // caller would have got anyway, and inventing sections here would be worse.
    return cfg
  }
  return {
    ...cfg,
    episodic_sections: episodic,
    item_sections: items,
  }
}

// Per-bucket ordered lists of NOT-yet-watched items for a set. Port of unwatched_buckets.
// Episodic show -> its ordered unwatched episodes; an item section (Shorts) -> ONE bucket
// (returned in listing order — the caller shuffles; parity compares the set).
export async function unwatchedBuckets(
  client: PlexClient,
  rawCfg: SelectCfg,
  binding: EngineBinding,
  // ACCEPTED AND IGNORED. `rotation.channelBuckets` forwards its `rng` here (the Python port
  // took one); nothing in this function is random. Declared so that call stays byte-identical.
  _rng?: Rng | null,
): Promise<Bucket[]> {
  // Resolved FIRST, so the watched sweep and the blocklist expansion below run over the same
  // libraries the pool is built from rather than over an empty list.
  const cfg = await scopedCfg(client, rawCfg)
  const allowed = binding.allowed_ratings
  const tok = await client.accountToken(binding.user_uuid)
  const watched = await watchedForSet(client, cfg, binding)
  const blocked = await expandedBlocklist(client, cfg, tok)
  const starts = cfg.starts || {}
  // Per-show weights for the rule pool, keyed the same way `starts` is (`section-<id>` for a
  // whole item bucket). Absent = 1 = one slot per round, i.e. today's behaviour.
  const weights = cfg.weights || {}
  // The POOL's answer for a finished show. `restart` is the only value that does anything;
  // absent/anything else means drop, which is what every channel already did.
  const isPoolRestarting =
    String(cfg.on_complete || "").toLowerCase() ===
    "restart"
  // …and the per-show overrides on top of it, keyed the same way `starts` and `weights` are.
  // Resolved PER SHOW rather than once, which is the whole feature: a pool that restarts
  // everything can still let one show finish, and a pool that drops can still revive one.
  const perShow = cfg.on_complete_by_show || {}
  const restartsFor = (key: string | number): boolean => {
    const own = String(perShow[String(key)] ?? "")
      .trim()
      .toLowerCase()

    // Absent, or anything unrecognised, follows the pool. A hand-edited typo must not silently
    // flip a show to the opposite of what its pool says.
    if (own === "restart") return true
    if (own === "drop") return false

    return isPoolRestarting
  }

  const buckets: Bucket[] = []
  // Cast rather than `|| []`: a cfg with no `episodic_sections` has always thrown here, and a
  // silent empty pool would look like "nothing to watch" instead of a broken set.
  for (const show of await episodicShows(
    client,
    cfg.episodic_sections as readonly number[],
    allowed,
    blocked,
    tok,
  )) {
    const allEps = await showEpisodes(
      client,
      show.ratingKey,
      tok,
    )
    const start = starts[String(show.ratingKey)]
    const unwatched = allEps.filter(
      (allEpisode) =>
        !watched.has(allEpisode.ratingKey) &&
        atOrAfterStart(allEpisode, start),
    )
    // A show with nothing unwatched left is FINISHED. Historically it just vanished from the
    // pool (drop), which is still the default. `on_complete: restart` puts it back at its
    // start floor — the whole show, watched or not — so a refilling channel keeps a rotation
    // that would otherwise wither to nothing as the kids finish shows.
    //
    // Gated on `unwatched.length === 0`, i.e. the show is genuinely finished — NOT on this
    // window failing to draw from it. Those are different questions, and conflating them
    // would restart a show every top-up and starve everything else.
    const eps =
      unwatched.length || !restartsFor(show.ratingKey)
        ? unwatched
        : allEps.filter((allEpisode) =>
            atOrAfterStart(allEpisode, start),
          )
    if (eps.length) {
      buckets.push({
        // `Bucket.show` is `string`; a library row without a title is a Plex fault, and the
        // original put the undefined straight into the bucket rather than inventing a name.
        show: show.title as string,
        ratingKey: show.ratingKey,
        episodes: eps,
        multi_season: multiSeason(allEps),
        weight: toWeight(weights[String(show.ratingKey)]),
      })
    }
  }
  for (const sec of cfg.item_sections || []) {
    const all = await sectionItems(
      client,
      [sec],
      allowed,
      blocked,
      tok,
    )
    const unwatched = all.filter(
      (it) => !watched.has(it.ratingKey),
    )
    // Same finished-rule as a show, and this is the bucket that matters most for it: a
    // Shorts-only channel is ONE item bucket, so when its last unread short is watched the
    // channel has nothing at all rather than merely one fewer show. Under `restart` the whole
    // section comes back; under the default it drops and the channel is genuinely done.
    // `section-<id>` is the same handle `starts` and `weights` use for a whole item bucket.
    const items = (
      unwatched.length || !restartsFor(`section-${sec}`)
        ? unwatched
        : all
    ).map((it) => ({
      ratingKey: it.ratingKey,
      title: it.title,
      show: "Shorts",
      season: null,
      episode: null,
    }))
    if (items.length) {
      buckets.push({
        show: "Shorts",
        ratingKey: `section-${sec}`,
        episodes: items,
        weight: toWeight(weights[`section-${sec}`]),
      })
    }
  }
  return buckets
}
