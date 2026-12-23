import type { PlayPause } from "../../../shared/playTime"
import type { ActivityId } from "./tonight"

/**
 * The wire shapes `server/src/server.js` actually sends. Hand-written rather than
 * generated, because the server is plain JS with no schema to generate from — and
 * hand-written types on an untyped server are a claim, not a proof, so every field
 * here was read off the route that emits it.
 *
 * If a third consumer of these ever appears the answer is a `contracts` package
 * like rip-deck's, not a second copy.
 */

/** A manual start point. A FLOOR, never a watched-write — decision
 * `2026-07-31-per-entry-start-episode-override`. */
export type StartPoint = {
  /** Collection entries only: which member series to begin at (a ratingKey, or a
   * title on a hand-written YAML entry — the engine matches either). */
  series?: string
  season?: number
  episode?: number
  /**
   * Where INSIDE the first played unit playback begins, in milliseconds. The fields above pick
   * WHICH unit plays; this picks where in it, and a film section carries this ALONE — no
   * series, no episode, because a film has neither
   * (decision `2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror`).
   *
   * Absent means "from the beginning". Never rendered as a number: the UI shows `hh:mm:ss.mmm`.
   */
  position_ms?: number
  /** Queue-owned history lets this entry advance independently of the provider profile. */
  history?: "queue" | "provider"
}

/**
 * Where the entry's first played unit STOPS — `StartPoint.position_ms`'s mirror.
 *
 * A mapping with one key rather than a bare number, so that a later "stop after season 2
 * episode 6" is an addition here instead of a second field on the item. Independently optional
 * from the start: all four combinations are valid, and null/absent means "play to the end of
 * the unit", which is what every entry written before 2026-09-01 says.
 */
export type EndPoint = {
  position_ms?: number
}

/** `plex.nextEpisode()` for a show, `plex.collectionNext()` for a collection. */
export type NextEp = {
  season?: number | null
  episode?: number | null
  title?: string | null
  /**
   * The LEAF's own ratingKey — the episode, or the collection child, that would actually
   * play. Distinct from the tile's `ratingKey` (the show or collection the ENTRY names) and
   * from `memberRatingKey` (which child it came from), and it is what "Skip this one" writes
   * to the set's `skipped` list. Absent on a provider that resolves no leaf key.
   */
  ratingKey?: string | null
  /** The total this next-up counts towards: "Play 2 OF 3". Set only by a provider that
   * counts a finite per-entry batch (board games); absent for episodes and chapters. */
  of?: number | null
  /** False for every anime (Japan doesn't do American-style seasons), so the tile
   * drops the "S1". */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  multiSeason?: boolean
  // --- collection only ---
  member?: string
  memberRatingKey?: string
  memberYear?: number | null
  position?: number | null
  kind?: "show" | "movie"
  /** Which member the stored start point named — may be earlier than `member`. */
  startMember?: string
  /** The MEMBER's own Plex edition ("Extended Cut") — collection entries only, null on a
   *  show member. It is how a tile says which of three cuts of one film plays next. */
  memberEdition?: string | null
  /** This next-up leaf has a Plex viewOffset (started, unwatched) — mid-episode resume. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  partiallyWatched?: boolean
  /** The leaf's resume offset in ms (0 when not started). */
  viewOffset?: number
  /** The leaf's runtime in ms (0 when unknown). */
  duration?: number
}

export type EntryType =
  | "show"
  | "movie"
  | "collection"
  | null

/** What an entry's next-up line counts: episodes (the default) or a reading queue's chapters. */
/**
 * What one lineup item IS, for wording only. Mirrors the server's `MediaUnit`.
 *
 * `volume` is a PER-ITEM refinement of `chapter`: one Kavita library holds volume-based
 * manga beside chapter-based webtoons, so the provider says "chapter" and an individual
 * item corrects it. Without it a whole volume renders as "Ch -100000" (Kavita's
 * no-chapter-subdivision sentinel).
 */
export type EntryUnit =
  | "episode"
  | "chapter"
  | "volume"
  | "play"

/** One resolved entry in a curated queue (`GET /api/queues`). */
export type QueueItem = {
  key: string
  /** Plex server id for an item supplied by a shared server. Absent for the home server. */
  plexServer?: string | null
  raw?: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  resolved: boolean
  ratingKey: string | null
  /**
   * A non-Plex entry's artwork URL, sent by the server because it cannot be derived from
   * the id (`/api/thumb/<ratingKey>` is Plex's proxy). Absent on every Plex entry.
   */
  cover?: string | null
  /**
   * What this entry is counted in. 'chapter' on a reading queue, absent (= episodes)
   * everywhere else — it changes the wording of the next-up line, nothing else.
   */
  unit?: EntryUnit
  type: EntryType
  title: string
  year: number | null
  /**
   * Plex's EDITION label, when this entry's library item has one ("3D", "Director's Cut").
   *
   * Two editions of one film are two library items with the SAME title and the SAME year, so
   * two tiles for them are identical without this. Absent/null on a collection, on an
   * unresolved entry, on every non-Plex provider entry, and on the PLAIN edition of a pair —
   * Plex tags only the non-default item, and inventing a "Standard" label it never wrote is
   * what `EditionBadge` already refuses to do on a search row.
   */
  editionTitle?: string | null
  childCount: number | null
  nextEp: NextEp | null
  /**
   * The next-up lookup FAILED (Plex unreachable / errored), as opposed to coming back
   * empty. Both leave `nextEp` null, but only the empty one means "all watched".
   */
  isNextEpFailed?: boolean
  /**
   * How many of the SET's skipped keys are inside THIS entry (a collection member, an
   * episode of this show). Absent on a provider that does not count them.
   *
   * The skip list is per set, so this is the only thing that ties one back to the entry it
   * came from — it is what lets the entry sheet say "2 skipped" instead of a hedge.
   */
  skippedCount?: number
  /**
   * Per-entry override of the set's chapter/episode batch. `null` = follow the
   * set (the picker then shows the set's number, tagged Default). A stored `1`
   * is a real override when the set default is not 1.
   */
  episodes: number | null
  /** `shuffle` draws from all playable items inside this Plex show or Collection. */
  item_order?: "shuffle" | null
  /**
   * Per-entry override of the set's volume batch. Independent of `episodes` —
   * a volume is a collection of chapters. `null`/absent = follow the set.
   */
  volumes?: number | null
  /**
   * Per-entry override of the set's `batch_stops_at`: WHERE this entry's batch may stop
   * ("season" = never cross a season finale, "member" = never leave the current show inside
   * a collection). null = follow the set. Only meaningful when `episodes` > 1.
   */
  batch_stops_at?: BatchStop
  /**
   * Which LANE of a Picks queue this entry is in, AS STORED — `"priority"` (the Priority
   * queue, which leads the sitting in list order), `"random"` (the Random pool), or null for
   * "follow the set's `add_as`", which is what every entry written before Promote existed
   * says. Never conflate null with the set's value: the editor has to be able to show that a
   * lane is inherited (decision `2026-08-23-kind-is-picks-or-rules` §2).
   */
  placement?: Placement | null
  /**
   * Priority lane only. `"always"` = leads every sitting; `"once"` = leads at most once per
   * `promote_window`, then yields. null = the default for how the entry got into the lane —
   * `always` when it inherited the lane from an ordered queue, `once` when it was promoted.
   */
  lead?: Lead | null
  /** Priority lane only. This entry's lead cooldown (`"24h"`, `"7d"`, …); null = follow the
   *  set, then the 24h product default. */
  promote_window?: string | null
  /**
   * How OFTEN this entry comes up when the set is randomized: slots per round, not odds.
   * 1 (the default) is normal and wears no tag; 3 means it takes about three slots for every
   * one a 1x entry takes, spread through the queue rather than back to back.
   */
  weight: number
  /** Epoch seconds when this entry joined this queue. Null on entries created before stamps. */
  queuedAt?: number | null
  start: StartPoint | null
  /** Where this entry's first played unit stops; null = play it to the end. */
  end?: EndPoint | null
  /** Stored entry override; null means follow the queue. */
  watch_history?: "provider" | "queue" | null
  /** Entry override resolved against the queue default. */
  effective_watch_history?: "provider" | "queue"
  /** Queue-owned completed leaves, for the manual Undo control. */
  queue_history_completed_count?: number
  /** Custom collection member ratingKeys. Empty means follow Plex order. */
  collectionOrder?: string[]
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  done: boolean
  /**
   * The same thing `done` records, judged LIVE instead of read off `queues.yaml`: the next
   * scan would find nothing left to play here. `done` is only as fresh as the last scan, so
   * this is what makes a film you finished minutes ago — or watched on your phone, where
   * QueuePilot never saw it — read as Completed without waiting for the next card tap.
   * Movies only today (a finished series says so through `nextEp: null`); absent on the
   * skeleton response.
   */
  isFinished?: boolean
  /**
   * The mirror of `isFinished`: the next scan would REVIVE this entry, because a `done` one
   * has something to play again. New content — a returning season, a fresh episode, a new
   * collection member — lands with no scan to notice it, so the flag outlives the truth and
   * the tile greys out while its own next-up line names the episode about to play. Shows and
   * collections only, and never a hand-marked `done` (a deliberate skip); absent on the
   * skeleton response.
   */
  isRevived?: boolean
  /**
   * The next-up episode (or the movie itself) is mid-playback: a Plex viewOffset > 0 and
   * unwatched, the same in-progress state the engine resumes from. Drives the tile's
   * "In Progress" badge, which reads over a stale "Completed".
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  partiallyWatched?: boolean
  /**
   * The in-progress leaf/movie's resume offset and runtime, both in ms (0 when unknown).
   * Only meaningful while `partiallyWatched`; drives the "In Progress" badge's tooltip
   * ("12:30 of 24:00").
   */
  viewOffset?: number
  duration?: number
  /**
   * True while this item came from the SKELETON response (`GET /api/shelves`) and
   * `/api/queues` has not landed yet. The tile renders at final geometry with a
   * `Skeleton` poster instead of a `<img>`, so the swap when the resolved response
   * arrives moves nothing. Absent (falsy) on every resolved item.
   */
  /**
   * Where this item lives in the app that owns it — its Plex details page, its Kavita
   * series page. The SHOW or the FILM, never the next episode: the next-up line already
   * names the episode and is already a control
   * (decision `2026-08-22-a-tile-links-to-its-item-in-plex-or-kavita`).
   *
   * null/absent on an unresolved entry, and whenever the server could not address the
   * owner. The tile then renders its title as plain text — a dead link is worse than none.
   */
  webUrl?: string | null
  isPending?: boolean
}

/** One resolved member of a rotation channel (`GET /api/sets/:id/members`). */
export type ChannelMember = {
  /** Index into the STORED (unsorted) members array — the grid sorts for display
   * only, so this is what a write must address. */
  index: number
  raw?: unknown
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  resolved: boolean
  ratingKey: string | null
  /** A non-Plex member's artwork URL — see `QueueItem["cover"]`. */
  cover?: string | null
  /** See `QueueItem["unit"]`. */
  unit?: EntryUnit
  type: EntryType
  title: string
  year: number | null
  /**
   * Plex's EDITION label, when this entry's library item has one ("3D", "Director's Cut").
   *
   * Two editions of one film are two library items with the SAME title and the SAME year, so
   * two tiles for them are identical without this. Absent/null on a collection, on an
   * unresolved entry, on every non-Plex provider entry, and on the PLAIN edition of a pair —
   * Plex tags only the non-default item, and inventing a "Standard" label it never wrote is
   * what `EditionBadge` already refuses to do on a search row.
   */
  editionTitle?: string | null
  childCount: number | null
  nextEp: NextEp | null
  /**
   * The next-up lookup FAILED (Plex unreachable / errored), as opposed to coming back
   * empty. Both leave `nextEp` null, but only the empty one means "all watched".
   */
  isNextEpFailed?: boolean
  /**
   * How many of the SET's skipped keys are inside THIS entry (a collection member, an
   * episode of this show). Absent on a provider that does not count them.
   *
   * The skip list is per set, so this is the only thing that ties one back to the entry it
   * came from — it is what lets the entry sheet say "2 skipped" instead of a hedge.
   */
  skippedCount?: number
  /**
   * Where this item lives in the app that owns it — its Plex details page, its Kavita
   * series page. The SHOW or the FILM, never the next episode: the next-up line already
   * names the episode and is already a control
   * (decision `2026-08-22-a-tile-links-to-its-item-in-plex-or-kavita`).
   *
   * null/absent on an unresolved entry, and whenever the server could not address the
   * owner. The tile then renders its title as plain text — a dead link is worse than none.
   */
  webUrl?: string | null
  start: StartPoint | null
  /** Episodes queued per visit (1 = the channel default). */
  episodes?: number
  /** Slots per round when the channel is randomized (1 = normal). */
  weight?: number
}

/**
 * One row of `GET /api/sets/:id/skipped` — a skipped LEAF, named.
 *
 * `show` / `season` / `episode` are the episode fields and are null on a movie or a show;
 * `title` is always something, falling back to `#<ratingKey>` for a library item that has
 * since been deleted (which must still be clearable from the panel).
 */
export type SkippedItem = {
  ratingKey: string
  cover?: string | null
  type: string | null
  title: string
  year: number | null
  /** The item's Plex edition, so two skipped cuts of one film are two readable rows and
   *  not the same line twice. */
  editionTitle?: string | null
  show: string | null
  season: number | null
  episode: number | null
  posterRatingKey?: string | null
  sourceTitle?: string | null
  webUrl?: string | null
}

/** Anything the poster tile can render. */
export type TileEntry = QueueItem | ChannelMember

export type QueueSet = {
  label: string
  kind: string
  /** Effective lane default from the registry. Needed once kind is always `picks`. */
  add_as?: "priority" | "random"
  source: "queue" | "rotation" | string
  sections: number[]
  /** The queue this one filters — see `RegistrySet.filtered_from`. Its `items` are already
   *  narrowed to this view; the registry row says what the narrowing is. */
  filtered_from?: string | null
  items: QueueItem[]
}

export type QueuesResponse = {
  sets: Record<string, QueueSet>
  order: string[]
}

/**
 * `GET /api/shelves` — the shelf SKELETON. Same envelope as `QueuesResponse`, but each
 * item carries only what `queues.yaml` already knows (its key, its raw title string,
 * whether it is done). No Plex call is made to build it, so it answers in ~15 ms while
 * `/api/queues` takes seconds.
 */
export type ShelfItem = {
  key: string
  raw: string
  title: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  resolved: false
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  done: boolean
  /** The entry's stored lane, or null for "follow the set's `add_as`" — see `QueueItem`.
   *  Carried by the skeleton so the shelf draws its two lanes at final geometry. */
  placement?: "priority" | "random" | null
  item_order?: "shuffle" | null
}

export type ShelfSet = {
  label: string
  kind: string
  add_as?: "priority" | "random"
  source: "queue" | "rotation" | string
  sections: number[]
  count: number
  filtered_from?: string | null
  /**
   * True when `items` is the PARENT's list and has not been narrowed yet.
   *
   * The skeleton makes no provider calls, and what narrows a filtered queue is a provider
   * library id — so a filtered shelf paints a superset here and its count settles when
   * `/api/queues` lands. Read it to avoid asserting a count that is about to change.
   */
  is_filtered?: boolean
  items: ShelfItem[]
}

export type ShelvesResponse = {
  sets: Record<string, ShelfSet>
  order: string[]
}

/** One profile binding on a rotation channel (sets.yaml `profiles:` array). */
export type Binding = {
  plex_user: string | null
  account_id: number | null
  user_uuid: string | null
  allowed_ratings: string[]
  movie_ratings: string[]
  movie_excludes?: string[]
  watch_count_accounts?: number[]
}

export type RegistrySet = {
  id: string
  label: string
  /** Product kind `picks` | `rules` after server normalize; legacy spellings may linger in cache. */
  kind: string
  /**
   * Default lane for NEW entries on a Picks queue: `priority` | `random`.
   * Effective value from the server (legacy movies → priority, anime → random).
   */
  add_as?: "priority" | "random"
  /** Effective default for entries in this queue. */
  watch_history?: "provider" | "queue"
  /**
   * Curated queues only. The Plex Home profiles whose plays made outside QueuePilot count
   * toward this queue's own history — an inclusive list of names, spelled as
   * `requires_profile` spells one. Empty or absent is off
   * (decision `2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles`).
   */
  watch_history_profiles?: string[]
  /** Default lead cooldown (`24h`, …). Picks only. */
  promote_window?: string | null
  source: "queue" | "rotation" | string
  sections: number[]
  item_sections?: number[]
  behavior?: "progress" | "rewatch"
  /** Legacy sets predate `behavior`; `mode: rewatch` is its ancestor. */
  mode?: string
  blocklist: string[]
  /**
   * The items a CURATED queue never plays — the queue-side twin of `blocklist`. Sent on
   * every set for one response shape, but only writable on a queue set: a filtered pool
   * uses `blocklist` for the same job, and `PATCH /api/sets/:id` rejects `skipped` there.
   */
  skipped: string[]
  /** Regular Season-0 leaf ids this queue opts into. Empty means skipped by default. */
  included_specials: string[]
  /**
   * `"whole"` (the default) | `"split"` — what a `Collection:` MEMBER contributes to a
   * filtered pool: one ordered member, or one member per child show. Always sent as the
   * EFFECTIVE value, so the pool editor's picker never keeps its own copy of the default.
   *
   * Either way the collection's shows leave the rule pool; only their arrangement differs.
   */
  collection_members?: "whole" | "split"
  members?: unknown[]
  /**
   * The queue this one is a FILTERED VIEW of — a narrower window on somebody else's entries,
   * sharing their order and their progress. Null / absent on an ordinary queue.
   *
   * Every OTHER field on this row is already the parent's: the server merges the parent
   * underneath a filtered queue before it normalizes, so nothing here has to look the parent
   * up to know how the queue behaves. Only two things differ — the name, and `filter`.
   */
  filtered_from?: string | null
  /** What this view narrows to, in the provider's own library ids. Null on an ordinary
   *  queue; its lists may be empty on one whose filter has not been set up yet. */
  filter?: { libraries: string[] } | null
  /** Per-show manual start floors for the dynamic rule pool, keyed by show ratingKey.
   * The Channels view seeds the "Start from…" picker from this and writes it back with a
   * whole-map `PATCH /api/sets/:id { starts }`. */
  starts?: Record<string, StartPoint>
  /** Per-show WEIGHTS for the dynamic rule pool, keyed by show ratingKey (or `section-<id>`
   * for a whole item bucket). Same whole-map `PATCH /api/sets/:id { weights }` shape as
   * `starts`; a weight of 1 is never stored. */
  weights?: Record<string, number>
  profiles?: Binding[]
  has_explicit_profiles?: boolean
  /**
   * Whether a NAME was typed for this queue, as opposed to `label` falling back to the id.
   *
   * A queue's name is optional: with nothing stored the card reads its ACTIVITY, numbered
   * when two collide, and the faces beside it say which one it is (decision
   * `2026-08-26-a-queue-name-is-optional-and-the-activity-fills-in`). `label` cannot answer
   * this — the server makes it printable by falling back to the id — so this flag is what
   * `queueTitle` reads. Optional on the type for the same reason `has_explicit_profiles` is:
   * an older payload simply does not carry it, and absent must read as "no name typed"
   * rather than crash.
   */
  has_explicit_label?: boolean
  /** Which binding the Play/Channels dropdowns seed to (a binding's `plex_user`).
   * A stale value falls back to `profiles[0]`. */
  default_profile?: string | null
  /** Curated-queue play gate: a scan waits (and ADB-switches the Shield) until this Plex
   * Home profile is signed in before playing. null/absent = ungated. */
  requires_profile?: string | null
  /** Per shared Plex server, selected library ids. Missing server = all granted libraries. */
  shared_libraries?: Record<string, string[]>
  /**
   * The repeating {provider, profile, libraries} source blocks. ALWAYS present and always
   * a list: a set written before blocks existed reports the single implicit Plex block it
   * has always meant, built from `sections` / `requires_profile`. So the editor never has
   * to special-case a legacy set, and reading one never rewrites it.
   */
  providers: ProviderBlockValue[]
  /**
   * How a queue on this set STARTS, derived server-side from its blocks. Queues are
   * single-provider, so one value is the whole truth. `push` = sent at a device (Plex);
   * `pull` = the app hands back a URL you open (Kavita, which has no cast at all).
   */
  delivery: "push" | "pull"
  /**
   * The WORDS this queue's medium is described in, from its own provider. Every affordance
   * that names an action or a count reads this instead of hardcoding Plex's vocabulary —
   * `delivery` says how a queue starts, this says what it is CALLED, and a tile that had
   * only the first said "Play “The Sword-Eating Swordmaster” now".
   */
  vocabulary: ProviderVocabulary
  /**
   * The KIND of backend (`plex` / `kavita`). Rendered as `data-provider` so the stylesheet
   * paints this queue in its own service's colour — the kind and not the id, so a second
   * Kavita added at runtime is still Kavita-green.
   */
  provider_kind: string
  /**
   * WP-5. What you are DOING with this queue — the EFFECTIVE value, so nothing here
   * re-derives it. The ACTIVITY and never a finer content list.
   */
  activity: Activity
  /** What `activity` would be with nothing stored — the provider's own answer. Sent so the
   *  editor can chip "Default" without shipping the provider table to the browser. */
  activity_default: Activity
  /**
   * Curated queues only. Non-consuming / playlist mode: the engine never marks entries
   * done, so the lineup stays re-showable. `reel: true` implies this (normalize reports
   * both). Absent/false on rotation channels.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  keep_completed?: boolean
  /**
   * Curated queues only. Demo-reel mode: play the whole lineup every scan (and implies
   * `keep_completed`). Orthogonal to the TTL sweep.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  reel?: boolean
  /**
   * Curated queues only. Start over when exhausted: mark entries done as usual, then clear
   * the queue's watched state once the LAST one finishes, so a new round starts. The THIRD
   * completion axis — `keep_completed` and `reel` both work by never marking anything done,
   * and this one marks. Reported EFFECTIVE, so it is false whenever either of those is on.
   * The editor reads all three as ONE picker
   * (decision `2026-09-08-completion-behaviour-is-one-picker-not-two-checkboxes`).
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  restart_when_exhausted?: boolean
  /**
   * Curated queues only. Opt-in TTL for auto-removing finished entries
   * (`"24h"` / `"7d"` / …). null/absent = keep forever. Movie queues often ship as
   * `"24h"`; anime channels stay keep-forever by design.
   */
  remove_completed_after?: string | null
  /**
   * THE SEASON WINDOW — `MM-DD` / `MM-DD`, repeating every year, or null on a queue that is
   * available all year. Both ends or neither; the server refuses a half-written pair by name.
   *
   * On BOTH sources: a Rules pool is as seasonal as a Picks queue, and the six availability
   * call sites never ask which kind a set is.
   */
  season_start?: string | null
  season_end?: string | null
  /**
   * Is today inside that window — the SERVER's answer, computed on the read that produced
   * this row. Nothing in the browser re-derives the calendar rule.
   *
   * ⚠️ It is NOT folded into an availability flag, and the two must stay apart on screen: a
   * queue the owner switched off and a queue that is out of season are different facts, and
   * only the second one gets the "returns <date>" mark
   * (decision `2026-09-08-a-season-window-gates-the-existing-enabled-flag`).
   */
  is_in_season?: boolean
  /**
   * Curated queues only. `MM-DD` — the day each year this queue clears its own watched
   * state, or null/absent = never, which is what every queue written before 2026-09-08
   * means. It is evaluated on a READ at play time, never on a timer
   * (decision `2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year`).
   *
   * ⚠️ `remove_completed_after` DEFEATS it, silently: that setting DELETES a finished entry
   * instead of tagging it, so a seasonal queue with a TTL has nothing left to reset by the
   * time the date arrives. The Set editor says so where the two sit.
   */
  reset_watched_on?: string | null
  /**
   * Curated sets only. The set-wide default for WHERE a multi-episode batch may stop; an
   * entry can override it. null/absent = no boundary (fill the batch across anything).
   */
  batch_stops_at?: BatchStop
  /**
   * Curated queues only. This queue's DEFAULT batch — how many items one entry contributes
   * per visit when the entry says nothing. null/absent = the engine default of 1.
   *
   * Per QUEUE, never global: "For Plex, 1 episode is no big [deal], but for Webtoons and
   * Manga I'd prefer to default to 3 chapters — by choice for this queue" (owner,
   * 2026-08-15). A per-entry `episodes` still wins over it.
   */
  episodes?: number | null
  /**
   * How many VOLUMES one volume-based entry contributes per visit. Independent of
   * `episodes` — a volume is a collection of chapters, so the chapter count must
   * not apply. null/absent = 1.
   */
  volumes?: number | null
  /**
   * PLAYBACK LENGTH — how many things this set plays in one sitting, or `"infinite"`.
   * null/absent = it has never said, so it follows `length_default`.
   *
   * The unit differs on exactly one path, and deliberately: an ORDERED queue counts ENTRIES
   * (its head entry's own `episodes:` batch still decides how many episodes that is), while a
   * rule-based pool has no entries and counts ITEMS.
   */
  length?: number | "infinite" | null
  /** What `length: null` resolves to for THIS set — its kind's own historical behaviour. */
  length_default?: number
  /**
   * Announce, when this sitting finishes, that the room should be shut down. The app only
   * publishes it on MQTT; HA owns anything with a power cable.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  power_off_when_done?: boolean
  /**
   * "Locked on TV": the QueuePilot TV asks for the household TV PIN (Settings) before it opens
   * or plays this queue. Inert while no PIN is set. Absent = unlocked.
   */
  is_locked_on_tv?: boolean
  /**
   * Per-show overrides of the pool's `on_complete`, keyed by ratingKey (`section-<id>` for a
   * whole item bucket) - the same keying `starts` and `weights` use.
   *
   * Absent = follow the pool. `"restart"` starts that show over when it finishes, `"drop"`
   * lets it finish even on a pool that restarts everything else.
   */
  on_complete_by_show?: Record<string, "restart" | "drop">
  /** DEPRECATED — the older spelling of `length: "infinite"`. Read `length` instead. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  refill?: boolean
  /**
   * Rotation channels only. What a FINISHED series does: `"restart"` puts it back at its
   * start floor, null/absent retires it — which is what every channel has always done.
   */
  on_complete?: "restart" | null
  audio_language?: string
  superseded_by?: string | null
  // The ultra-legacy single-binding mirror, still read by `activeBinding`.
  allowed_ratings?: string[]
  movie_ratings?: string[]
  movie_excludes?: string[]
}

export type Library = {
  id: number
  title: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  video: boolean
  type: "show" | "movie" | string
  /** Plex "Other Videos" (Personal Media) — a movie-type section that is not a
   * real Movies library. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  other?: boolean
}

/**
 * The engine's lineup defaults, sent with the registry so the pool editor never has to
 * hardcode them. All three are env (`ROTATION_LENGTH` / `ROTATION_LENGTH_MAX` / `TOPUP_AT`):
 * a copy in the bundle would let a deployment that moves one silently disagree with its own
 * editor — the picker would chip the wrong option Default and accept a number the writer
 * clamps behind the user's back.
 */
export type LineupDefaults = {
  /** What a channel with no `length:` of its own queues. */
  length: number
  /** The writer's ceiling — the picker must not accept more. */
  max: number
  /** How few items may be left ahead before a top-up tick actually refills. */
  topup_at: number
}

export type SetsResponse = {
  sets: RegistrySet[]
  libraries: Library[]
  /** Absent only from a server older than the pool editor's lineup controls. */
  lineup?: LineupDefaults
}

export type SearchHit = {
  ratingKey: string
  title: string
  year?: number | null
  /**
   * Plex's edition label ("3D", "Director's Cut"), when the item has one.
   *
   * Two EDITIONS of a film are two separate library items sharing a title and a year, so
   * without this the two rows are character-for-character identical. Absent on the plain
   * edition — that is Plex's own shape, not a gap: only the tagged one names itself.
   */
  editionTitle?: string | null
  type: "show" | "movie" | "collection"
  sectionId: number
  childCount?: number | null
  hasThumb?: boolean
  /**
   * A non-Plex result's artwork URL. Sent by `/api/search` for a PULL set, whose results are
   * its provider's items — `/api/thumb/<ratingKey>` would ask Plex about an id it has never
   * seen and answer 502.
   */
  cover?: string | null
  /** A MOVIE's own watch state (Plex omits `viewCount` at 0, so absent = unwatched). */
  viewCount?: number
  viewOffset?: number
  /** A SHOW's aggregate progress — what makes "unwatched only" / "in progress" answerable
   * for a series without a second request. */
  leafCount?: number
  viewedLeafCount?: number
  /** Server scope for a shared Plex result. Absent for the home server. */
  plexServer?: string
  plexServerName?: string
}

export type PlexSource = {
  id: string
  name: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  owned: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  local: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  available: boolean
  libraries: {
    id: string
    title: string
    type: "movie" | "show"
  }[]
}

export type Profile = {
  id?: number | null
  uuid?: string | null
  name: string
  /** plex.tv username — the PMS-log stamp for the owner (managed users stamp their title). */
  username?: string | null
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  admin?: boolean
}

export type Device = {
  id: string
  name: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  default?: boolean
}

/** What is on screen right now (`GET /api/now`, and the `now` SSE event). */
export type NowState = {
  now: {
    deviceId?: string
    /** Set when QueuePilot TV plays this, and absent when Plex does. */
    app?: string
    /**
     * `playing` and `paused` are on screen. QueuePilot TV also has `starting` (nothing plays
     * yet) and `awaiting-pin` (the TV asks for the TV PIN).
     */
    state?: string
    ratingKey?: string
    plexServer?: string | null
    title?: string
    showTitle?: string
    show?: string
    /** Seconds. HA's `media_duration`, forwarded verbatim. */
    duration?: number
    /**
     * Seconds, and a READING rather than a live value — Plex reports a
     * position only when something changes, so this one is already
     * stale by the time it is painted. `positionAt` is what makes it
     * usable: the Now-playing bar adds the elapsed time since.
     */
    position?: number
    /** Epoch seconds, from `media_position_updated_at`. */
    positionAt?: number
    context?: {
      showRatingKey?: string
      collections?: string[]
    }
  } | null
  set: string | null
}

export type PreviewBucketItem = {
  ratingKey: string
  title: string
}

export type PreviewBucket = {
  ratingKey: string
  show: string
  unwatched: number
  /** A reading pool's artwork URL — see `QueueItem["cover"]`. */
  cover?: string | null
  /** See `QueueItem["unit"]`. */
  unit?: EntryUnit
  /** Slots per round when this channel is randomized (1 = normal). Comes from the channel's
   * `weights` map; the pool tile edits it back through that map. */
  weight?: number
  next?: {
    ratingKey?: string
    season?: number | null
    episode?: number | null
    title?: string
    // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
    multiSeason?: boolean
  } | null
  /** Present since 2026-07-29: a library bucket lists each standalone item, so a
   * short gets its own tile (decision `2026-07-29-shorts-preview-lists-each-short`). */
  items?: PreviewBucketItem[]
}

export type PreviewResponse = {
  error?: string
  buckets?: PreviewBucket[]
  movie_pool?: {
    ratingKey: string
    title: string
    count: number
  }[]
  movie?: { ratingKey: string; title: string }
}

/**
 * Where a multi-episode batch may stop. "season" also implies the member boundary; null is
 * "no boundary" at the set level and "follow the set" on an entry.
 */
export type BatchStop = "member" | "season" | null

/** Which lane of a Picks queue an entry is in. Null anywhere means "follow the set". */
export type Placement = "priority" | "random"
/** How often a Priority-lane entry leads. */
export type Lead = "once" | "always"

export type ShowEpisodes = {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  multiSeason: boolean
  seasons: {
    season: number
    episodes: {
      /** The leaf's own key — what the set's `skipped` list holds. Absent on a provider
       *  that cannot name one, and a row without it offers no skip control. */
      ratingKey?: string | null
      episode: number
      title?: string
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
      watched?: boolean
    }[]
  }[]
}

export type CollectionChild = {
  ratingKey: string
  title: string
  type: "show" | "movie" | string
  year?: number | null
  /** Plex's EDITION for this member ("Extended Cut"). A collection can hold the same film
   *  three times, one row per cut, and this is the only thing that tells them apart. */
  editionTitle?: string | null
  /** The member's runtime in ms (0/absent when Plex does not know it). */
  duration?: number
  leafCount?: number
  viewedLeafCount?: number
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  watched?: boolean
}

export type StatusKind = "" | "ok" | "err"

/**
 * A connected media app. `configured` is a BOOLEAN and never the token — the API has no
 * route that returns a credential, not even masked
 * (decision `2026-08-12-provider-tokens-live-in-a-separate-config-file`).
 */
export type ProviderInfo = {
  id: string
  kind: string
  label: string
  base_url: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  supported: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  configured: boolean
  /**
   * How a queue on this provider STARTS. `push` sends a lineup at a device (Plex → the
   * Shield); `pull` returns a URL you open (Kavita — it has no cast and no webhooks). The
   * UI reads this rather than branching on `kind`, so a third backend needs no UI change.
   */
  delivery: "push" | "pull"
  /**
   * Can a queue on this provider play a SECTION of an item — start at an offset and stop at
   * one? Plex alone today. The UI reads THIS rather than branching on `kind`, and it is
   * reported without instantiating the provider, so the control can be hidden on a reading
   * queue whose token was never configured.
   *
   * Optional because a stale registry response may predate the field; absent reads as false,
   * which is the safe direction — no control beats a control nothing serves.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  plays_sections?: boolean
  vocabulary: ProviderVocabulary
}

/**
 * The words a provider's medium is described in. Mirrors the server's `ProviderVocabulary`.
 *
 * Deliberately just labels: anything a provider DOES lives server-side. This is the layer
 * that stops "Play"/"episode" from being written into components that render both media.
 */
export type ProviderVocabulary = {
  /** "Play" / "Read". */
  verb: string
  /** "episode" / "chapter". */
  unit: string
  /** "episodes" / "chapters". */
  units: string
  /** "show" / "series". */
  member: string
  /** "watched" / "read". */
  done: string
  /**
   * The unit abbreviated for a poster tile: "eps" / "ch" / "plays". Optional on a stale
   * registry response that predates the field; `PLEX_WORDS` is the fallback, which is
   * what every other missing slot does.
   */
  unitShort?: string
  /**
   * The product name used in copy: "Plex" / "Kavita". Optional on a stale
   * registry response that predates the field — the replacement engine then
   * leaves "Plex" in the string, which is the same fallback every other
   * missing slot uses.
   */
  name?: string
  /**
   * The glyph on the start affordance: `▶` for Plex, `📖` for Kavita, `🎲` for the board-game
   * picker. A sibling of `verb`, and for the same reason — a play triangle on a manga queue
   * is the icon making the claim the word already stopped making.
   *
   * Optional on a registry response that predates the field; `PLEX_WORDS` supplies `▶`.
   */
  startIcon?: string
}

/** A provider's own libraries. Ids are provider-scoped and stay bare strings. */
export type ProviderLibrary = {
  id: string
  title: string
  type?: number
}

/**
 * One repeating source block on a queue. Always a LIST on the wire, never a scalar — a set
 * written before blocks existed reports the single implicit Plex block it has always meant.
 */
export type ProviderBlockValue = {
  provider: string
  profile: string
  libraries: string[]
  batch?: number
}

/**
 * One human, as `GET /api/people` serves one.
 *
 * Deliberately the three fields a SCREEN needs and nothing else. The store's `Person`
 * carries provider accounts, a birth year, a maximum game weight and a beginner flag; a
 * person's birth year is household data with no business crossing the wire to paint a
 * checklist, so the route projects it away. Widening this is a deliberate act, not a
 * convenience.
 */
export type Person = {
  /** IMMUTABLE — the same promise a group id and a set id make. */
  id: string
  displayName: string
  /** Roster order. Not an identity: a reorder must never change who somebody is. */
  position: number
  /**
   * The person's QueuePilot photo, as a content hash — null (or absent, from an older server)
   * when they have none. The bytes are `GET /api/people/:id/photo`; this is what decides
   * whether to ask, and it goes in the URL so a replaced photo is a new URL.
   */
  photoVersion?: string | null
  /**
   * The person's bedtime, `HH:MM` (24-hour) in the server's time zone, or null (or absent, from
   * an older server) for none. Display only: the TV guide shows it, and it never blocks
   * playback.
   */
  bedtime?: string | null
}

/**
 * `GET /api/people` — everything the Tonight checklist and the three trays are built from, in
 * one call.
 *
 * `groups` and `orphans` are WP-5's; `people` is WP-6's and keeps its shape, so both screens
 * hold one contract. Two endpoints would let the trays paint a person the rules no longer
 * know about.
 */
export type PeopleResponse = {
  people: Person[]
  /** WP-5. A group is a SAVED SET OF PEOPLE, so it rides along here rather than in a second
   *  call — the trays draw people and groups as one pool of cards. */
  groups: GroupWithRoster[]
  /** WP-5. Members naming somebody who is gone. Reported, never deleted: `queue_people`
   *  carries no foreign key on its parent and this is the report that stands in for it. */
  orphans: QueueMember[]
}

/** The stored part of a people group returned by `GET /api/groups`. */
export type Group = {
  /** Immutable. This id is also used by queue audience rows. */
  id: string
  label: string
  /** Provider profile claims stay untouched when this editor changes the people rule. */
  accounts: Record<string, string[]>
  /** Legacy set filing. It is not edited from the people-group rule editor. */
  sets: string[]
  setIds: string[]
  providerKinds: string[]
  /** The server's built-in `all` group. It is not editable. */
  isAll?: boolean
}

export type GroupsResponse = {
  groups: Group[]
  unassigned: string[]
}

// --- WP-5: a queue is people plus an activity ----------------------------------- //

/** What you are DOING. Four values, and Movies & Shows is ONE of them — "Anime" and
 *  "Movies" are two `watching` queues, told apart by what is in them. */
export type Activity =
  | "watching"
  | "reading"
  | "video-games"
  | "board-games"

/** Which tray a member sits in. "Everyone else" is the ABSENCE of a member, never a value. */
export type MemberRole = "required" | "optional"

/** A queue member is one person, or a whole saved group carrying its own count. */
export type MemberKind = "person" | "group"

/** One place on a group's roster, and which half of the rule it is in. */
export type GroupRosterMember = {
  personId: string
  role: MemberRole
  position: number
}

/** A group as the people surface reports it: a saved set of people, plus its count. */
export type GroupWithRoster = {
  id: string
  label: string
  /**
   * How many of the REQUIRED roster must be there. `null` = all of them, which is what
   * every group written before WP-5 meant — the absence is not silently 1.
   */
  minPresent: number | null
  roster: GroupRosterMember[]
}

/** One row of a queue's two trays. */
export type QueueMember = {
  kind: MemberKind
  id: string
  role: MemberRole
  position: number
}

/** `GET /api/queue-people` — every queue's trays, so the shelf list paints faces without
 *  one call per shelf. */
export type QueuePeopleResponse = {
  queues: Record<string, QueueMember[]>
}

/** One row of `GET /api/pending` — something added that nothing is going to play. */
/**
 * The whole `/api/pending` response.
 *
 * `libraries` and `selected` are here rather than read off the registry because the two
 * answer different questions: the registry's list is every library the APP knows, and these
 * are the ones this SCREEN could draw from and the ones it did. Sending the resolved
 * selection — not the stored one — is what lets the filter show the default as checked boxes
 * rather than as an empty set the owner would read as "nothing".
 */
export type PendingResponse = {
  items: PendingItem[]
  /** Every video library the screen could draw from. */
  libraries: Library[]
  /** The section ids it actually drew from. */
  selected: number[]
  /** True while nobody has chosen — so the reset is offered only when it does something. */
  isDefault: boolean
  seen_through: number
  dismissed: number
}

export type PendingItem = {
  ratingKey: string
  /** The item's page in the configured Plex web client, or null when it cannot be addressed. */
  webUrl: string | null
  title: string
  year: number | null
  /** A COLLECTION is a row of its own, beside the films inside it — never instead of them
   *  (decision `2026-08-22-pending-lists-collections-as-well-as-their-members`). */
  type: "movie" | "show" | "collection"
  sectionId: number
  librarySectionTitle: string
  contentRating: string | null
  editionTitle: string | null
  /** Epoch SECONDS, Plex's own `addedAt`. On a COLLECTION, the newest pending child's — a
   *  franchise sorts by the arrival that made it interesting, not by the day it was made. */
  addedAt: number
  /** Collections only: how many items are in it. */
  childCount?: number | null
}

/* ── Board games — the absorbed collection, the play log and the pick ─────────────────── */

/**
 * A GAME AS THE COLLECTION SCREEN NEEDS IT — `GET /api/board-games`'s projection.
 *
 * Boxes, links and modules are a detail screen's data and roughly quadruple the payload for
 * a list that paints a name, a player count and a poster, so the route projects them away.
 * The card that needs them asks for one game.
 */
export type BoardGameCard = {
  id: string
  name: string
  /** What is printed on each owned box, so a merged title is found by any of them. */
  boxLabels: string[]
  /** The box claim. Recorded, never the thing filtered on alone. */
  minPlayers: number
  maxPlayers: number
  /** Counts the community calls `best`. May be empty. */
  bestWith: number[]
  /** BGG-style 1.0–5.0. `null` is "nobody rated it" and is NOT 0. */
  weight: number | null
  minPlaytime: number | null
  maxPlaytime: number | null
  interactionTypes: string[]
  ownerCategories: string[]
  /** Owned, but never offer it. */
  isExcluded: boolean
  imagePath: string | null
  playCount: number
  /** How many of those plays were timed. */
  timedPlayCount: number
  /** The mean of the timed plays only, or null when there is none. */
  averagePlaySeconds: number | null
  lastPlayedAt: string | null
  /**
   * Everybody who has been at a table for this game, out of the play log — the question
   * the log exists to answer, answered on the card. Empty for a play that named nobody.
   */
  playedBy: string[]
}

/**
 * The board game that is being played now. The body of `GET /api/board-games/plays/running` and of
 * the live event `board-game`; `docs/running-game-api.md` describes each field.
 */
export type RunningGame = {
  playId: string
  gameId: string
  title: string
  coverUrl: string | null
  startedAt: string
  pausedAt: string | null
  pauses: PlayPause[]
  playedSeconds: number
  peopleCount: number
  forgottenAfterSeconds: number
}

export type RunningGameState = {
  running: RunningGame | null
  serverTime: string
}

/** What ending a running game answers with. */
export type EndedGameResponse = RunningGameState & {
  knownHow: KnownHowClaim[]
  play: {
    durationSeconds: number | null
    gameId: string
    id: string
    personIds: string[]
    playedAt: string
  }
}

/** One owned box. */
export type BoardGameBox = {
  id: string
  label: string
  kind: "expansion" | "standalone"
  locationText: string | null
  bggId: number | null
  imagePath: string | null
}

/** One title, whole. What the result card and the queue-arrival card read. */
export type BoardGame = Omit<BoardGameCard, "boxLabels"> & {
  recommendedWith: number[]
  minAge: number | null
  publishers: string[]
  yearPublished: number | null
  rating: number | null
  notes: string | null
  /** The BoardGameGeek listing the title uses. */
  bggId: number | null
  /** Whose cover it is. `owner` is one somebody chose, and it wins over the listing's. */
  imageSource: "import" | "owner" | null
  boxes: BoardGameBox[]
  /** Rulebook first, then how-to-play, then the rest. The server's ordering, kept. */
  links: {
    id: string
    kind: string
    label: string
    url: string
  }[]
  modules: { id: string; name: string }[]
}

/**
 * ONE PERSON KNOWS ONE GAME well enough to start it without opening the rulebook.
 *
 * A separate fact from a play, never a summary of one. A play may RENEW it; nothing derives
 * it from a play count.
 */
export type KnownHowClaim = {
  personId: string
  gameId: string
  /** ISO 8601 — when it was last known to be true. It never expires on its own. */
  confirmedAt: string
}

export type BoardGameInteractionType =
  | "competitive"
  | "cooperative"
  | "semiCooperative"
  | "team"
  | "traitor"
  | "solo"

export type BoardGamesResponse = {
  games: BoardGameCard[]
  knownHow: KnownHowClaim[]
}

export type BoardGameCategoriesResponse = {
  categories: string[]
}

export type BoardGameResponse = {
  game: BoardGame
  knownHow: KnownHowClaim[]
  /** False when the server has no BoardGameGeek account to search with. */
  isListingSearchAvailable: boolean
  /** The titles this one was merged from, the latest first. */
  mergedTitles: MergedTitle[]
}

/** A title that was merged into another one, and that splitting `mainBoxLabel` brings back. */
export type MergedTitle = {
  id: string
  name: string
  boxLabels: string[]
  mainBoxLabel: string
  /** How many of the combined game's plays are its own. */
  playCount: number
}

/** `POST /api/board-games/:id/merge`. A field that is left out is left alone. */
export type BoardGameMergeChange = {
  name?: string
  fromIds?: string[]
  splitBoxIds?: string[]
  listingBoxId?: string
  listingBggId?: number
  /** `null` shows the listing's picture again. */
  coverBoxId?: string | null
}

export type BoardGameListing = {
  bggId: number
  name: string
  yearPublished: number | null
}

/** What `POST /api/board-games/pick` is asked. The engine's own criteria, in this app's
 * vocabulary — it says PERSON where the ported engine says player. */
export type PickCriteriaWire = {
  playerCount: number
  fitness: "any" | "bestOnly" | "bestOrRecommended"
  interactionType: BoardGameInteractionType | null
  categories: string[]
  rulesKnown: "any" | "everyone" | "someone"
  maxWeight: number | null
  maxPlaytime: number | null
  personIds: string[]
  /** Reroll's memory — every game already offered and turned down. */
  excludedGameIds: string[]
  /** Omit for a real draw; set for a deterministic one. */
  seed?: number
}

export type PickCandidateWire = {
  game: BoardGame
  verdict:
    | "best"
    | "notRecommended"
    | "recommended"
    | "unknown"
  playCount: number
}

/**
 * A pick either produced a game or it produced an explanation. There is no third state, and
 * "nothing fits" is never quietly widened into "here, have one anyway".
 */
export type PickResultWire =
  | {
      outcome: "picked"
      candidate: PickCandidateWire
      /** How many others fit — the difference between trusting a reroll and wondering. */
      eligibleCount: number
    }
  | {
      outcome: "empty"
      reason: string
      suggestion: string | null
    }

export type PickResponse = {
  result: PickResultWire | null
  /** The first card and the two the shortlist control reveals. Drawn together on purpose. */
  shortlist: PickCandidateWire[]
}

// --- WP-7: activity → provider routing ------------------------------------------ //

/**
 * One queue, drawn for tonight. `POST /api/tonight/pick` answers with these.
 *
 * It is a QUEUE and not an item, deliberately: the queue's own engine chooses what plays
 * when it starts, and it is the only thing that already knows what is left. `upNext` is what
 * would come up, when that can be answered without starting anything, and a null one always
 * carries an `upNextReason` — a blank space where a title should be is the failure the field
 * exists to avoid.
 */
export type TonightPickWire = {
  setId: string
  setLabel: string
  /** The TILE it was drawn for. */
  tile: ActivityId
  queueActivity: Activity
  /** The backend's identity. A provider id, which is always present. */
  providerId: string
  /** The provider KIND — can be empty for a provider this build has not configured. */
  providerKind: string
  /** The provider's product name, for the one badge a provider brand belongs on. */
  providerLabel: string
  delivery: "pull" | "push"
  source: "queue" | "rotation"
  upNext: { title: string; detail: string | null } | null
  upNextReason: string | null
  /** Where Go goes for a PULL queue. `null` for push, which opens the device menu. */
  launchUrl: string | null
}

export type TonightPickResponse = {
  /** The one backend this session is bound to; null when nothing was drawn. */
  backend: string | null
  pick: TonightPickWire | null
  /** The first card and the two the shortlist control reveals, drawn together. */
  shortlist: TonightPickWire[]
  /** Filters the form collected that no backend can act on yet, said out loud rather than
   *  silently dropped. */
  notes?: string[]
  /** Why nothing was drawn. Present only when `pick` is null. */
  reason?: string
}
