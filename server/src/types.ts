/**
 * The domain shapes `server/src` actually produces and consumes.
 *
 * Hand-written from the code that emits each shape, the same way `web/src/lib/types.ts`
 * was — there is no schema to generate from, so every field below was read off the
 * function that builds it, and the file names that function in its comment. Where a
 * shape is UNTRUSTWORTHY at the boundary (an MQTT payload, a Plex response) it is typed
 * as optional rather than tidied into something the runtime does not guarantee.
 *
 * A recurring hazard this file exists to make visible: the SAME concept has two
 * different in-memory shapes on the two sides of the app. `sets.js` normalizes for the
 * WEB API; `engine/routing.js` normalizes for the ENGINE, with different field names,
 * different defaults, and — for ratings — a different container type. Both are correct
 * for their consumer and neither may be "unified" without a behaviour change, so both
 * are declared here with a comment saying who reads which.
 */
import type { Activity } from "./activity.js"
import type { RunningGameState } from "./store/db/boardgameRunning.js"

// --- small vocabularies ------------------------------------------------------ //

/** `source:` on a set. Anything that is not `rotation` normalizes to `queue` (sets.js). */
export type SetSource = "queue" | "rotation"

/**
 * What a FILTERED queue narrows its parent to — normalized, so every list is present and an
 * empty one does not constrain. `libraries` holds the PROVIDER's own library ids.
 *
 * A mapping and not a bare list on purpose: the next filter anybody asks for (people, content
 * rating, format) is a new key here rather than a second field on every set.
 * See `filteredQueues.ts`.
 */
export interface QueueFilter {
  libraries: string[]
}

/**
 * `behavior:` on a rotation channel (v3 PR 2). Supersedes `mode` and wins over it in
 * providers/plex.js buckets(): progress -> advance through unwatched, rewatch -> weighted
 * least-watched replay.
 */
export type SetBehavior = "progress" | "rewatch"

/** The legacy `mode:` knob. `sets.js` MODES; rotation sets default to `both`. */
export type SetMode = "rewatch" | "episodic" | "both"

/**
 * Where a multi-episode batch may stop. null at the set level = no boundary; null on an
 * ENTRY = "follow the set". Curated sets only — a channel alternates shows every item.
 */
export type BatchStop = "member" | "season" | null

/**
 * How a queue STARTS, derived from its provider blocks. `push` = a lineup is sent at a
 * device (Plex -> the Shield); `pull` = there is no cast target and the provider hands
 * back a URL to open (Kavita).
 */
export type Delivery = "push" | "pull"

/**
 * What a provider's lineup is COUNTED in — the provider's own fact, declared on the
 * provider (see `Provider.unit`) rather than inferred from `kind` above the seam. It is
 * the wording on a tile's next-up line ("Ch 113" / "All read" vs "E5" / "All watched")
 * and nothing else. `web/src/lib/types.ts` calls the same union `EntryUnit`.
 *
 * `volume` is a PER-ITEM refinement of `chapter`, not a third provider: one Kavita library
 * holds volume-based manga beside chapter-based webtoons, so the provider declares `chapter`
 * and an individual item corrects it. Without it a whole volume renders as "Ch -100000" —
 * Kavita's no-chapter-subdivision sentinel, printed verbatim.
 */
export type MediaUnit =
  | "episode"
  | "chapter"
  | "volume"
  | "play"

/**
 * The WORDS a provider's medium is described in — the provider's own fact, exposed so no
 * copy anywhere above the seam has to branch on `kind`.
 *
 * Reported from the live app, 2026-08-15: a tile on the Kavita queue said
 * *Play “The Sword-Eating Swordmaster” now*. `delivery` already told the UI that queue hands
 * back a URL rather than pushing at a device, but nothing told it the verb — so every
 * affordance kept Plex's vocabulary on a medium nobody plays.
 *
 * Deliberately just the words. Anything a provider DOES belongs on `Provider`; this is the
 * label layer, and keeping it separate is what lets it be serialized to the browser (which
 * cannot call `materialize()`) without dragging behaviour across the wire.
 */
export interface ProviderVocabulary {
  /** The imperative on a start affordance: "Play" / "Read". */
  verb: string
  /** What one lineup item is, singular: "episode" / "chapter". */
  unit: string
  /** …and plural, because English is not reliably `+ 's'` for every future backend. */
  units: string
  /** What a lineup MEMBER is: "show" / "series". */
  member: string
  /** The finished state, for "All watched" / "All read". */
  done: string
  /**
   * The unit abbreviated to fit on a poster tile: "eps" / "ch" / "plays".
   *
   * Here rather than in the tile component because that component had grown
   * `unit === 'episode' ? 'eps' : 'ch'` — a binary that silently tags a board game "3 ch".
   * A third medium is what exposed it; the fourth should not have to find it again.
   */
  unitShort: string
  /**
   * The product name used in authored copy: "Plex" / "Kavita".
   * The replacement engine swaps this for the word "Plex" in leftover sentences.
   */
  name: string
  /**
   * The glyph on the start affordance: `▶` for Plex, `📖` for Kavita, `🎲` for the picker.
   *
   * A sibling of `verb`, and for exactly the same reason. `verb` alone fixed the WORD on a
   * reading queue's button and left a play triangle sitting beside it — the icon still
   * claiming "this is going to play on a screen" after the label had stopped. An icon is
   * copy; it is authored per provider like the rest of the vocabulary.
   */
  startIcon: string
}

/**
 * The "Start from…" picker's list. Same shape the Plex-only `/show/:id/episodes`
 * route has always returned, so the modal does not grow a second parser: a
 * reading series reports one season of chapters (or volumes) and
 * `multiSeason: false` hides the season row.
 */
export interface UnitList {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  multiSeason: boolean
  seasons: {
    season: number
    episodes: {
      /**
       * The unit's OWN id — a Plex episode ratingKey, a Kavita chapter id — which is what a
       * set's `skipped` list holds. Optional because a provider that cannot name a leaf
       * cannot support skipping either; the member list simply offers no control on a row
       * that has no id, the same way the tile menu omits Skip there.
       */
      ratingKey?: string | null
      episode: number | null
      title: string
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
      watched: boolean
    }[]
  }[]
}

/**
 * A manual START floor: begin here, WITHOUT marking anything earlier watched.
 *
 * Built by two writers that agree on the shape: `queues.js normalizeStart()` (per-entry,
 * off the wire) and `sets.js toStarts()` (the channel-level `starts:` map, per ratingKey).
 * Both drop a start that names neither a series nor an episode, and both write `season`
 * and `episode` together — a bare `{season}` is not reachable through either.
 *
 * `series` is a COLLECTION's member to begin at (a ratingKey; a hand-written YAML entry
 * may name it by title, and the engine matches either).
 */
export interface Start {
  series?: string
  season?: number
  episode?: number
  /**
   * WHERE INSIDE the first played unit playback begins, in milliseconds.
   *
   * The next term in the sequence `series` → `season` → `episode` already runs: those pick
   * WHICH unit plays, this picks where in it. A movie section is the shape with a position and
   * neither a series nor an episode, exactly as `start` already behaves for a movie member of
   * a collection — which is why `normalizeStart()` cannot require one of the other two
   * (decision `2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror`).
   *
   * FIRST UNIT ONLY. An entry contributing three episodes per visit takes this offset on
   * episode one; two and three play in full.
   *
   * Milliseconds, and the `_ms` suffix is carried on the key because a bare `position` gives
   * the reader no unit. Sparse like every other per-entry override: absent, negative or
   * non-numeric DROPS the key rather than writing a 0 nobody typed.
   */
  position_ms?: number
  /** Legacy location of the entry's history override. New writes use EntryExtras.watch_history. */
  history?: "queue" | "provider"
}

/**
 * WHERE the first played unit STOPS — the mirror of `Start.position_ms`.
 *
 * A nested mapping rather than a bare `end_ms` on the entry so that a later "stop after season
 * 2 episode 6" is an addition to THIS key instead of a third one, the same way `start` already
 * holds `series`/`season`/`episode` beside its position.
 *
 * Independently optional from `start`: all four combinations are valid, and the pair with
 * neither is today's behaviour unchanged. When both positions are set, `end` must be STRICTLY
 * after `start` — a zero-length section plays nothing, and equal ends are refused by name
 * rather than swapped, because a swap would hide a typo. `queues.setStart`/`setEnd` own that
 * check; they are the only readers that can see both sides at once.
 */
export interface End {
  position_ms?: number
}

// --- bindings ---------------------------------------------------------------- //

/**
 * One profile binding as the WEB API reports it — `sets.js normalizeBinding()`.
 *
 * Ratings are ARRAYS here because this shape is JSON-serialized to the browser. See
 * `EngineBinding` for the engine's twin, where they are `Set<string>`.
 */
export interface Binding {
  plex_user: string | null
  account_id: number | null
  user_uuid: string | null
  /** null (not `[]`) when the key is absent — normalizeBinding distinguishes the two. */
  allowed_ratings: string[] | null
  movie_ratings: string[] | null
  /** Coerced through `toInts`, so always a list (possibly empty), never null. */
  watch_count_accounts: number[]
  /** Defaults to `[]`, unlike the two ratings lists above. */
  movie_excludes: string[]
}

/**
 * The SAME binding as the engine sees it — `engine/routing.js bindingFrom()`, a port of
 * Python `config._binding_from`.
 *
 * Deliberately NOT `Binding`, and not convertible without care:
 *   * `allowed_ratings` / `movie_ratings` are `Set<string>` (the engine membership-tests
 *     them per item, thousands of times per scan) or null for "no cap".
 *   * `watch_count_accounts` is null when empty, not `[]` — callers fall back to the env
 *     `WATCH_COUNT_ACCOUNTS` on null, and an empty array would silently mean "no accounts".
 *   * `account_id` is left as Python's `int(...)`-coerced value, so a numeric string from
 *     YAML stays whatever `toInt` returned.
 *
 * Consumers: engine/select.js, engine/rotation.js, providers/plex.js, session.js.
 */
export interface EngineBinding {
  plex_user: string | null
  account_id: number | null
  user_uuid: string | null
  allowed_ratings: Set<string> | null
  movie_ratings: Set<string> | null
  watch_count_accounts: number[] | null
  movie_excludes: string[]
}

// --- provider blocks + definitions ------------------------------------------- //

/**
 * One `{provider, profile, libraries}` source block — `providers/blocks.js normalizeBlock()`.
 * The shape is a LIST from day one; never a scalar, never provider identity smuggled into
 * a library id.
 */
export interface ProviderBlock {
  provider: string
  /**
   * Provider-SCOPED and means different things per provider: a Plex Home profile the
   * Shield switches to, versus which Kavita user owns the reading list.
   */
  profile: string | null
  /** Bare provider-scoped strings — never prefixed with `plex:` / `kavita:`. */
  libraries: string[]
  /** Kavita only: chapters to read before switching series. Absent on a Plex block. */
  batch?: number
  /**
   * READ-TIME marker: this block was SYNTHESIZED by `blocksForSet()` for a set written
   * before blocks existed. It must never be written back to disk, or a re-read would
   * treat a synthesized block as a real one. `sets.js writableBlocks()` drops it.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  implicit?: boolean
}

/** The on-disk projection of a block — `sets.js writableBlocks()`. Omits `implicit`, and
 * omits every empty knob rather than writing a null. */
export interface WritableProviderBlock {
  provider: string
  profile?: string
  libraries?: string[]
  batch?: number
}

/** A configured backend — `providers/config.js normalizeDefinition()` plus the implicit
 * Plex/Kavita definitions built from deploy-time env. */
export interface ProviderDefinition {
  id: string
  /** Lower-cased. This build knows `plex` and `kavita`; anything else throws in providerFor. */
  kind: string
  label: string
  /** Trailing slashes stripped. `''` for Plex, which is configured by env, not by URL here. */
  base_url: string
}

// --- the set registry (sets.yaml, WEB API side) ------------------------------ //

/**
 * Fields `sets.js normalize()` emits for EVERY set regardless of source. Split out only so
 * the two variants below read as the discriminated pair they are.
 */
interface SetRegistryCommon {
  /**
   * PLAYBACK LENGTH — how many ITEMS this set plays in one sitting, or `'infinite'`.
   * `null` = it has never said, so it follows `length_default` below.
   *
   * On every kind of set since 2026-08-17, because three of the four hardcoded it and the
   * fourth called it a window: "What we _really_ need is a way to specify or configure the
   * number of movies/episodes to watch in a given setting" (owner).
   */
  length: number | "infinite" | null
  /**
   * What `length: null` resolves to for THIS set — its kind's own historical behaviour (a
   * rewatch pool 1, a filtered or curated pool 12, an ordered queue 1).
   *
   * Sent rather than re-derived in the browser: the rule keys off `source` × `behavior` ×
   * `kind`, and a second copy of it in the bundle is how the editor ends up chipping the
   * wrong option "Default".
   */
  length_default: number
  /**
   * Announce, when this sitting finishes, that the room should be shut down.
   *
   * The app only PUBLISHES it (`queuepilot/resp/finished`); HA owns anything with a power
   * cable. "The whole system" is a TV, a receiver and a Shield, and whether to honour the
   * request — who is still in the room, what time it is — is exactly the judgement that
   * belongs in an automation rather than in a queue builder.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  power_off_when_done: boolean
  /**
   * "Locked on TV": the QueuePilot TV asks for the household TV PIN before it opens or plays
   * this queue, and the server refuses it (423) without an unlock. Stored sparsely — absent
   * means unlocked — and inert while no PIN is set (`nativeLock.ts`).
   */
  is_locked_on_tv: boolean
  /** IMMUTABLE — HA automations / NFC cards / MQTT reference it. */
  id: string
  /**
   * The queue's own name, or its ID when it has none.
   *
   * The id fallback is what makes this field always printable, and it is exactly why a caller
   * cannot use it to decide whether a name was TYPED — `has_explicit_label` answers that.
   */
  label: string
  /**
   * Whether `label:` is actually on disk.
   *
   * A queue's name is OPTIONAL as of 2026-08-26: with nothing stored, the card reads its
   * ACTIVITY ("Movies & Shows", numbered when two collide) and the faces beside it say which
   * one it is (decision `2026-08-26-a-queue-name-is-optional-and-the-activity-fills-in`).
   * The same shape as `has_explicit_profiles`, and for the same reason — the normalized field
   * cannot tell "absent" from "written", and here the difference decides what the UI prints.
   */
  has_explicit_label: boolean
  /**
   * Product kind: `picks` | `rules` after normalize(). On disk the legacy spellings
   * (`movies` / `anime` / `cartoons` / `demo`) are still accepted and mapped here
   * (decision 2026-08-23-kind-is-picks-or-rules).
   */
  kind: string
  /**
   * Default lane for NEW entries on a Picks queue: `priority` | `random`. Absent on Rules
   * queues. Reported as the EFFECTIVE value (legacy movies → priority, anime → random).
   */
  add_as?: "priority" | "random"
  /** Default lead cooldown for Priority entries (`16h`, `7d`, …). Picks only; sparse. */
  promote_window?: string | null
  sections: number[]
  item_sections: number[]
  blocklist: string[]
  /**
   * The items a CURATED queue skips — the queue-side twin of `blocklist`, which is the
   * rotation-side one. Present on every set for one response shape (as `blocklist` is), but
   * only a queue set can act on it: `updateSet` rejects the key on a rotation channel, where
   * `blocklist` is already the answer.
   */
  skipped: string[]
  /** Regular Season-0 leaf ids this curated queue opts into. Empty means skipped by default. */
  included_specials: string[]
  /**
   * `'whole'` | `'split'` — how a `Collection:` member enters a filtered pool. Reported as
   * the EFFECTIVE value (never the absence the file stores for the default), so the pool
   * editor's picker has something to select without keeping its own copy of the default.
   *
   * Present on every set for one response shape; only a rotation set can act on it.
   */
  collection_members: "whole" | "split"
  /** Rotation: mirrored from `profiles[0]`. Queue: read from the top level. */
  allowed_ratings: string[] | null
  movie_ratings: string[] | null
  movie_excludes: string[]
  watch_count_accounts: number[]
  plex_user: string | null
  account_id: number | null
  user_uuid: string | null
  /** null on a queue set; rotation sets default to 'both'. */
  mode: SetMode | null
  audio_language: string | null
  /**
   * Gate a curated queue to a Plex Home profile. Rotation channels are ungated by design,
   * so normalize() still emits the field for them but the engine never reads it there.
   */
  requires_profile: string | null
  /** Per shared Plex server, selected library ids. Missing server = all granted libraries. */
  shared_libraries: Record<string, string[]>
  /** ALWAYS a list, never null — a legacy set reports its one implicit Plex block. */
  providers: ProviderBlock[]
  delivery: Delivery
  /** The words this set's medium is described in, from its own provider. See `sets.ts`. */
  vocabulary: ProviderVocabulary
  /**
   * The KIND of backend this set draws from (`plex` / `kavita`), for the UI's
   * `[data-provider]` accent scoping.
   *
   * The kind and not the provider ID, because a second Kavita added from the connector
   * surface has its own id (`my-kavita`) and must still come out Kavita-green — keying the
   * stylesheet on ids would silently drop such a queue back to the neutral accent.
   */
  provider_kind: string
  /**
   * WP-5. WHAT YOU ARE DOING with this queue — the EFFECTIVE value, so the UI never
   * re-derives it: the stored override if there is one, otherwise the provider's.
   *
   * The activity and NOT a finer content list. "Anime" and "Movies" are two `watching`
   * queues, told apart by what is in them and by whose faces are on them
   * (decision `2026-08-25-a-queue-is-people-plus-an-activity`). Reported on every set,
   * because a rotation channel is as much a `watching` thing as a curated queue is.
   */
  activity: Activity
  /** What `activity` would be with nothing stored — the provider's own answer. Sent so the
   *  editor's picker can chip "Default" without shipping the provider table to the browser,
   *  the same way `length_default` does. */
  activity_default: Activity
  /** Per-scan cap; blank/<=0 = no limit. Applies to queues AND channels. */
  max_items: number | null
  /**
   * The queue this one is a FILTERED VIEW of, or null for an ordinary queue.
   *
   * A filtered queue owns its id, its name and its `filter`; every other field on this row —
   * providers, lanes, batch, skip list — is the parent's, merged in before normalize() ran
   * (`filteredQueues.ts`). Its entries and their done flags are the parent's too, so what is
   * finished in one is finished in both. See `filteredQueues.ts` for why it is a view.
   */
  filtered_from: string | null
  /** What this view narrows to. Null on an ordinary queue; never null when `filtered_from`
   *  is set, though its lists may be empty on a half-configured one. */
  filter: QueueFilter | null
  /** `enabled: false` is the only falsy form — absent reads as enabled. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  enabled: boolean
  /**
   * THE SEASON WINDOW — `MM-DD` / `MM-DD`, repeating every year, or null for a queue that is
   * available all year. Both ends or neither; a half-written pair is refused by the writer
   * and read as no window at all.
   */
  season_start: string | null
  season_end: string | null
  /**
   * Is today inside that window — computed on THIS READ, never stored and never a timer.
   *
   * Reported so no screen re-derives the calendar rule. It is deliberately NOT folded into
   * `enabled`: the two are read independently, so the shelf can tell "the owner turned this
   * off" apart from "it is June", and mark only the second
   * (decision `2026-09-08-a-season-window-gates-the-existing-enabled-flag`).
   */
  is_in_season: boolean
}

/** A curated queue as the web API reports it (`source: 'queue'`). */
export interface QueueSet extends SetRegistryCommon {
  source: "queue"
  /** Effective history default. Absent on disk is reported as provider. */
  watch_history: "provider" | "queue"
  /**
   * The Plex Home profiles whose plays made outside QueuePilot count toward this queue's own
   * history. Always a list; empty is off, and is what absent on disk reports.
   */
  watch_history_profiles: string[]
  /** Never mark entries done (a non-consuming / playlist queue). `reel` implies it, and
   * normalize() reports both so the UI prefill matches the engine. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  keep_completed: boolean
  /** Play the whole lineup every scan. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  reel: boolean
  /**
   * Mark entries done as usual, and clear the whole queue's watched state once the LAST one
   * finishes, so a new round starts. The THIRD completion axis: `keep_completed` and `reel`
   * both work by never marking anything done, and this one marks
   * (decision `2026-09-08-completion-behaviour-is-one-picker-not-two-checkboxes`).
   *
   * `normalize()` reports the EFFECTIVE value, the way `keep_completed` does: a set that also
   * carries `keep_completed`/`reel` never marks anything done, so it can never exhaust, and
   * this reads back false. That is the existing precedence rule applied, not a refusal — a
   * hand-written contradiction still parses.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  restart_when_exhausted: boolean
  /** TTL string ("24h"/"7d"/…) or null = keep finished entries forever (the default). */
  remove_completed_after: string | null
  /**
   * `MM-DD` — the day each year this queue clears its own watched state, or null = never
   * (the default, and what every queue written before 2026-09-08 means).
   *
   * ⚠️ `remove_completed_after` DEFEATS it, silently: that setting DELETES a finished entry
   * rather than tagging it, so a seasonal queue with a TTL has nothing left to reset by the
   * time the date arrives. The Set editor says so where the two sit
   * (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year).
   */
  reset_watched_on: string | null
  batch_stops_at: BatchStop
  /**
   * This queue's DEFAULT batch: how many items one entry contributes per visit when the
   * entry says nothing. null = the engine default (env `QUEUE_SERIES_DEFAULT`, which is 1).
   *
   * Per QUEUE and not global, because the right number differs by medium: "For Plex, 1
   * episode is no big [deal], but for Webtoons and Manga I'd prefer to default to 3
   * chapters — by choice for this queue" (owner, 2026-08-15). A per-entry `episodes:` still
   * wins over it.
   */
  episodes: number | null
  /**
   * How many VOLUMES one volume-based entry contributes per visit. Independent of
   * `episodes` — a volume is a collection of chapters, so the chapter count must not
   * apply. null = 1. Sparse on disk the same way `episodes` is.
   */
  volumes: number | null
}

/** A dynamic channel as the web API reports it (`source: 'rotation'`). */
export interface RotationSet extends SetRegistryCommon {
  source: "rotation"
  /** ALWAYS >= 1 entry: synthesized from the legacy top-level fields when `profiles:` is
   * absent, which is why `has_explicit_profiles` exists to tell the two apart. */
  profiles: Binding[]
  /** True only when the FILE carried a real `profiles:` array. The web editor
   * branches on this — a synthesized single binding must not qualify. */
  has_explicit_profiles: boolean
  /** UI-seed hint only (a binding's `plex_user`); the engine ignores it. */
  default_profile: string | null
  /** A legacy tier kept readable during the migration soak: hidden from pickers, skipped
   * by the auto router, still playable by id. */
  superseded_by: string | null
  behavior: SetBehavior | null
  /**
   * How many items this channel's lineup holds. null = the engine default (env
   * `ROTATION_LENGTH`, which is 12).
   *
   * The SIZE to `episodes`'s per-entry share, and per SET because runtime differs by card:
   * 12 is four hours of Shows and half an hour of Shorts.
   */
  /** DEPRECATED — the 2026-08-17 spelling of `length: 'infinite'`, still reported (and still
   *  read by the engine) so a file written before the rename keeps working. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  refill: boolean
  /** What a FINISHED series does: `'restart'` (back to its start floor) or null = drop. */
  on_complete: "restart" | null
  /** Explicit curated members ([] = pure dynamic rule pool). */
  members: MemberValue[]
  /** Per-show manual start floors, keyed by ratingKey. */
  starts: Record<string, Start>
  /** Per-show weights, keyed by ratingKey (or `section-<id>` for a whole item bucket).
   * A weight of 1 is the default and is DROPPED rather than stored. */
  weights: Record<string, number>
  /**
   * Per-show `on_complete` overrides, keyed exactly as `starts` / `weights` are
   * (`section-<id>` for a whole item bucket).
   *
   * THREE states, which is why it stores a value rather than a set of names: absent = follow
   * the set's own `on_complete`, `'restart'` = start this show over, `'drop'` = let it finish.
   * The third is the point - a pool set to restart everything needs a way to say "except this
   * one", and a boolean could only express the other direction.
   */
  on_complete_by_show: Record<string, "restart" | "drop">
}

/**
 * One entry in the registry the web API serves (`GET /api/sets`) — the return of
 * `sets.js normalize()`, discriminated on `source`.
 *
 * NOT the shape the engine runs on: see `RoutingSetCfg`.
 */
export type SetRegistryEntry = QueueSet | RotationSet

/** `sets.js readRegistry()` — the whole registry in file order. */
export interface SetRegistry {
  sets: SetRegistryEntry[]
}

/**
 * One member of a rotation channel's `members:` list, in the accepted on-disk forms
 * (`sets.js memberWriteValue()`, mirroring queues.py): a bare ratingKey / title string,
 * or a mapping. `describe()` in engine/resolve.js parses either.
 */
export type MemberValue = string | MemberObject

export interface MemberObject {
  ratingKey?: string
  collection?: string
  title?: string
  /** How many episodes this member contributes per visit. */
  episodes?: number
  /** Slots per round. 1 is the default and is never written. */
  weight?: number
  start?: Start
  /** Plex collection member ratingKeys in the owner's custom order. Absent means Plex order. */
  collection_order?: string[]
}

// --- the set registry (sets.yaml, ENGINE side) ------------------------------- //

/**
 * The OTHER set shape, and deliberately not the one above: `engine/routing.js loadSets()`,
 * a port of the routing-relevant slice of Python `config._load_sets_yaml`.
 *
 * Why it differs, field by field, and why merging it with `SetRegistryEntry` would be a
 * behaviour change rather than a cleanup:
 *   * `sections` becomes `episodic_sections`, and a QUEUE with no sections defaults to
 *     `[SEC_MOVIES]` — the web shape leaves it `[]`.
 *   * bindings are `EngineBinding` (ratings as `Set`), not `Binding`.
 *   * a GATED queue set has an EMPTY binding. Its `requires_profile` is a provider-scoped
 *     display name, so `Provider.profileBinding()` joins it to the account. An ungated queue
 *     keeps its historical hardcoded admin identity.
 *   * the optional passthroughs below are only SET WHEN PRESENT (mirroring config.py's
 *     truthiness) instead of being normalized to null — `cfg.requires_profile` reading
 *     `undefined` versus `null` is the difference, and a field the loader forgets is a
 *     SILENTLY DISABLED feature, not a missing one.
 *   * `starts` / `weights` / `members` are carried VERBATIM off the YAML here, not cleaned
 *     — so their values are less constrained than the web shape's.
 *
 * Consumers: session.js, engine/resolve.js, engine/select.js, playback.js.
 */
interface RoutingSetCfgCommon {
  label: string
  kind: string | null
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  enabled: boolean
  mode: string | null
  behavior: string | null
  /** The set's episodic library ids. Named for what Python calls them. */
  episodic_sections: number[]
  item_sections: number[]
  plex_user: string | null
  account_id: number | null
  user_uuid: string | null
  allowed_ratings: Set<string> | null
  movie_ratings: Set<string> | null
  watch_count_accounts: number[] | null
  /** Present on the queue branch and on the rotation branch's mirrored default binding. */
  movie_excludes?: string[]
  // --- optional passthroughs: ABSENT, not null, when the file omits them --------
  requires_profile?: string
  /** True when the queue announces, as it finishes, that the room should power off. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  power_off_when_done?: true
  remove_completed_after?: string
  /**
   * `MM-DD` — the day each year this queue clears its own watched state, read on the PLAY
   * path and never on a timer
   * (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year).
   * Trimmed and otherwise UNINTERPRETED, the same posture as `promote_window`:
   * `seasonalReset.parseResetDate` owns the reading, so an unrecognised value reads as "this
   * queue does not reset" at the consumer.
   */
  reset_watched_on?: string
  /**
   * The Plex Home profiles whose plays made outside QueuePilot count toward this queue's own
   * watch history. ABSENT when the file names none, which is the setting switched off
   * (decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles).
   */
  watch_history_profiles?: string[]
  /**
   * The Picks lane knobs, trimmed and lower-cased and otherwise UNINTERPRETED —
   * `kind.normalizeAddAs` and `leadWindow.parsePromoteWindow` own the reading, so an
   * unrecognised value falls back at the consumer instead of being frozen here. `add_as` is
   * the set's DEFAULT lane for an entry that names none; `promote_window` is how long a
   * promoted entry stays led-out. Both are `string` and not the narrowed union for that
   * reason.
   */
  promote_window?: string
  add_as?: string
  /**
   * THE SEASON WINDOW — `MM-DD` and `MM-DD`, repeating every year. Both ends or neither.
   *
   * Read by `season.isSetAvailable`, which is the ONE answer to "is this queue available
   * right now" and is what all six former `cfg.enabled === false` sites ask now. Carried RAW
   * and trimmed — `season.parseSeasonDay` owns the reading, so an unrecognised value falls
   * back to "no window" at the consumer rather than being frozen into the cfg here, the same
   * discipline `promote_window` and `batch_stops_at` follow.
   *
   * ⚠️ They never write `enabled`. The window is a SECOND gate over the stored flag, and
   * folding one into the other is the failure the decision record exists to prevent
   * (`2026-09-08-a-season-window-gates-the-existing-enabled-flag`).
   */
  season_start?: string
  season_end?: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  include_specials?: true
  /** Selective replacement for the legacy all-specials switch. */
  included_specials?: string[]
  batch_stops_at?: string
  /**
   * A FILTERED queue's parent — whose `queues.yaml` entries and done flags this queue reads.
   * Absent on an ordinary queue. See `filteredQueues.ts`.
   */
  filtered_from?: string
  /**
   * The provider library ids a filtered queue narrows its parent's entries to. Absent on an
   * ordinary queue; present-and-empty on one whose filter says nothing yet, which narrows
   * nothing. `providers/pullLineup.ts` hands it to the provider's `buckets()`.
   */
  filter_libraries?: string[]
  /** The set's default batch — how many items one entry contributes per visit. See
   *  resolve.ts `setBatch()`; entry `episodes:` overrides it, env is the floor. */
  episodes?: string
  /**
   * How many VOLUMES one volume-based entry contributes per visit. Independent of
   * `episodes` — a volume is not a chapter. Absent = 1.
   */
  volumes?: string
  /**
   * How many items this set's LINEUP holds — the whole scan, not one entry's share. The
   * SIZE to `episodes`'s per-entry share: a rotation channel of `length: 30` still hands
   * each show `episodes` at a time, it just keeps going until it has 30.
   *
   * Per SET and not global, because the right number depends on how long an item runs.
   * `ROTATION_LENGTH` = 12 is four hours of Shows and half an hour of Shorts, and the
   * Shorts card ran out mid-evening (owner, 2026-08-17). Absent = env ROTATION_LENGTH.
   *
   * Rotation channels only, today. Curated queues size themselves from their entries, and
   * Kavita reads `limit ?? max_items ?? ROTATION_LENGTH` — both are follow-up work.
   */
  length?: string
  /**
   * `refill: true` — keep this channel's lineup topped up instead of letting it end.
   *
   * `length` stops meaning "the whole evening" and starts meaning "the WINDOW": how many
   * items are queued ahead at any moment. A top-up tick tops it back up to that window
   * whenever fewer than `TOPUP_AT` remain.
   *
   * Not spelled `length: all`. A single infinite lineup would mean queueing the entire
   * eligible pool up front — 442 items on the live Shorts channel — which is a slow scan on
   * a card someone just tapped and is stale the moment progress moves. The owner asked for
   * exactly the window shape: "it'd load up X number in the queue, and then add more as you
   * started getting close to the end of the queue" (2026-08-17).
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  refill?: true
  /**
   * What happens to a SERIES that has no unwatched episodes left, on a refilling channel:
   * `restart` puts it back at episode 1, `drop` retires it from the lineup. Absent = drop.
   *
   * Only consulted when the show is genuinely finished — NOT when the current lineup merely
   * stopped drawing from it. Those are different questions and conflating them would restart
   * a show every window.
   */
  on_complete?: string
  audio_language?: string
  /** Always set (null when uncapped), unlike the passthroughs above it. */
  max_items: number | null
  /** Carried VERBATIM and uninterpreted; providers/blocks.js owns normalization, and
   * absence is NOT defaulted to a Plex block here. */
  providers?: unknown[]
}

export interface RoutingQueueCfg
  extends RoutingSetCfgCommon {
  source: "queue"
  /** Mirrors of `episodic_sections` that resolve.js reads first. */
  queue_sections: number[]
  queue_section: number | undefined
  item_sections: []
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  reel: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  keep_completed: boolean
  /**
   * Clear this queue's watched state when the last entry finishes, so a new round starts.
   * Effective: false whenever `keep_completed`/`reel` is on, because those never mark
   * anything done and so can never exhaust. Read by `finished.applyQueueWriteSide`.
   */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML key of the same name
  restart_when_exhausted: boolean
  /** Effective queue default. Absent on disk is normalized to provider. */
  watch_history: "provider" | "queue"
  /**
   * The ratingKeys this queue never plays — a rotation's `blocklist`, for a curated set.
   * Always a list (possibly empty), like `blocklist` and unlike the nullable ratings caps.
   * Read by `engine/resolve.ts`, which drops a skipped LEAF: one episode of a show entry, or
   * one child of a `{collection: X}` entry.
   */
  skipped: string[]
}

export interface RoutingRotationCfg
  extends RoutingSetCfgCommon {
  source: "rotation"
  /** Raw off the YAML: `{ratingKey: {season?, episode?, series?}}`, uncleaned. */
  starts: Record<string, Start>
  /** Raw off the YAML: `{ratingKey | 'section-<id>': n}`, uncleaned. */
  weights: Record<string, number>
  /** Raw off the YAML: `{ratingKey | 'section-<id>': 'restart'|'drop'}`, uncleaned.
   *  Absent, or unrecognised, follows the set's own `on_complete`. */
  on_complete_by_show: Record<string, string>
  blocklist: string[]
  /** Raw queues.yaml-style member values; `describe()` parses them. */
  members: MemberValue[]
  /**
   * How a `Collection:` MEMBER enters this pool: `'whole'` (the default, and what `null`
   * means) plays it as one ordered member; `'split'` turns each of its children into a
   * member of its own. Either way the children leave the rule pool — see
   * `engine/rotation.ts collectionCover`.
   *
   * Lower-cased on the way in but otherwise uninterpreted: `isSplittingCollections()` owns
   * the "anything unrecognised is whole" rule, so a hand-edited typo cannot be frozen here.
   */
  collection_members: string | null
  profiles: EngineBinding[]
  has_explicit_profiles: boolean
  superseded_by: string | null
}

export type RoutingSetCfg =
  | RoutingQueueCfg
  | RoutingRotationCfg

/** `engine/routing.js loadSets()` returns this, or null to KEEP CURRENT SETS (file absent,
 * unreadable, or empty) — matching Python. null is not "no sets". */
export interface RoutingRegistry {
  sets: Record<string, RoutingSetCfg>
  order: string[]
}

// --- queues.yaml entries ----------------------------------------------------- //

/**
 * Everything an entry mapping can carry BESIDES its identity (`queues.js splitEntry()`).
 * Rewrites preserve extras verbatim, so setting one override never drops another writer's
 * field — which is why this is open-ended rather than a closed set.
 */
export interface EntryExtras {
  /** Plex machine ID for an item on another server. Absent means this server. */
  plex_server?: string
  /**
   * An opaque id for this LINE — `queues.entryKey()`'s FIRST branch, when it is present.
   *
   * Optional and additive (2026-09-01). An entry without one keys on its `ratingKey`/`title`
   * exactly as it always did, so nothing on disk re-keyed; an entry WITH one keys as
   * `id:<opaque>`, which is what lets a queue hold the same file more than once with a
   * separate progress row, lead cooldown and `?only=` address per line.
   *
   * `addItem` mints one only for an add that would otherwise be refused as a duplicate. A hand
   * edit may write any short unique text; a duplicate key with no id is refused by
   * `loadEntries()` per ENTRY (decision
   * `2026-09-01-an-entry-can-carry-an-id-so-one-file-can-hold-two-lines`).
   */
  id?: string
  /** How many episodes this entry contributes per visit. */
  episodes?: number
  /**
   * Order of playable leaves inside this show or Collection. `shuffle` includes watched
   * items; absence is the existing next-unwatched, in-order behavior.
   */
  item_order?: string
  /**
   * How many VOLUMES this entry contributes per visit. Independent of `episodes:` —
   * a volume is a collection of chapters, not a chapter, so the chapter count must
   * not apply to a volume-based series. Absent / 1 = one volume.
   */
  volumes?: number
  /** Slots per round when the set is randomized. */
  weight?: number
  start?: Start
  /**
   * Where this entry's first played unit STOPS. Absent means "play to the end of the unit",
   * which is what every entry written before 2026-09-01 says.
   *
   * Paired with `start.position_ms`, but neither requires the other — see `End`.
   */
  end?: End
  /** Per-entry history override. Absent means follow the queue's watch_history default. */
  watch_history?: "provider" | "queue"
  /** Written only for 'member'/'season'; "none" DROPS the key. */
  batch_stops_at?: string
  /** The Python service's keep-and-tag marker for a finished entry. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a YAML config key users already have
  done?: boolean
  /** Epoch SECONDS, stamped alongside `done: true`. A hand-marked done with no timestamp
   * reads as null and is never auto-swept. */
  done_at?: number
  /**
   * Epoch SECONDS this entry joined the queue.
   *
   * Load-bearing for any provider whose backend counts LIFETIME progress. A board game
   * with twenty plays behind it and a batch of three would be finished the moment it was
   * queued; progress is counted from this stamp instead. Absent on a hand-written entry,
   * which is stamped on first read rather than treated as "since the beginning of time".
   */
  queued_at?: number
  collection?: string
  /**
   * Which LANE of a Picks queue this entry is in — `priority` (guaranteed, ordered) or
   * `random` (the pool). Absent means "follow the set's `add_as`", which is what every entry
   * written before promote existed says (decision `2026-08-23-kind-is-picks-or-rules` §2).
   */
  placement?: string
  /** Priority lane only: `always` = sticky head every sitting, `once` = lead at most once per
   *  `promote_window`. Absent follows `kind.normalizeLead`. */
  lead?: string
  /** Priority lane only: this entry's lead cooldown (`24h`, `7d`, …). Absent follows the set,
   *  then `leadWindow.DEFAULT_PROMOTE_WINDOW_MS`. */
  promote_window?: string
  [extra: string]: unknown
}

/**
 * One entry MAPPING — the only shape `queues.yaml` holds since 2026-08-21
 * (decision `2026-08-21-a-queue-entry-is-an-object-and-carries-its-rating-key`).
 */
export type EntryObject = {
  ratingKey?: string | number
  title?: string
} & EntryExtras

/**
 * One entry as it may reach a WRITER: the mapping above, or a bare title/ratingKey scalar.
 *
 * The scalar arm is still here because the HTTP API and MQTT still accept one — `POST
 * /api/queues/:set/items` takes `{value: "Some Title"}` and always has. `queues.toEntryObject()`
 * normalizes it at the write boundary, so what lands ON DISK is always a mapping.
 * `entryKey()` is identical either side of that normalization.
 */
export type EntryValue = string | number | EntryObject

/** One entry as `queues.js entriesOf()` reports it. Entries whose key is null are dropped
 * before this, so `key` is non-null here. */
export interface QueueEntry {
  /**
   * `id:<opaque>`, else `server:<plex_server>:rk:<ratingKey>` for a shared Plex item, else
   * `rk:<ratingKey>`, else `title:<title>` — this LINE's identity.
   *
   * `queues.entryKey()` and its read-side twin `engine/resolve.entryKey()` are the two
   * implementations and MUST agree; `e2e/play-one-entry-test.ts` is what notices when they do
   * not. There is no second WRITER any more — the Python `queue_builder.queues.entry_key` this
   * used to have to match was deleted with `queue_builder/` in `7bf01e0`.
   *
   * The key names ONE line, and roughly sixty call sites are written against that: every
   * `rewriteEntry` setter takes the first match, `removeItem`/`markDone`/`clearDone` take all
   * matches, `queue_entry_history` and `lead_cooldown` are keyed on it, and the web app uses it
   * as a React key, a selection id and a `?only=` URL segment. The optional entry `id` exists
   * to KEEP that true when one queue holds the same file twice.
   */
  key: string
  value: EntryValue
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the HTTP `done` field
  done: boolean
  /** null when absent or non-numeric. */
  doneAt: number | null
}

/** `queues.js splitEntry()` — an entry decomposed into identity + everything else. */
export interface EntryIdentity {
  ratingKey: string | null
  title: string | null
  extras: EntryExtras
}

// --- Plex wire + client seam ------------------------------------------------- //

/**
 * The subset of a Plex `MediaContainer` the engine reads. Every field is optional because
 * Plex omits rather than zeroes (`viewCount` is simply absent at 0), and a corpus replay
 * returns exactly what was recorded.
 */
export interface PlexMediaContainer {
  Metadata?: PlexMetadata[]
  Directory?: PlexDirectory[]
  size?: number
  totalSize?: number
}

export interface PlexDirectory {
  key?: string | number
  type?: string
  title?: string
}

/** One Plex item. Only the fields `engine/select.js`, `plex.js` and `tiles.js` actually
 * read are named; the index signature is what keeps a raw container usable without a cast. */
export interface PlexMetadata {
  ratingKey?: string | number
  key?: string
  guid?: string
  type?: string
  title?: string
  year?: number
  index?: number
  parentIndex?: number
  grandparentTitle?: string
  grandparentRatingKey?: string | number
  /** History rows carry the PATH (`/library/metadata/<rk>`), not the bare key. */
  grandparentKey?: string
  duration?: number
  extraType?: number
  contentRating?: string
  /** Plex's EDITION label ("3D", "Director's Cut", …) — the `{edition-…}` folder tag. Absent
   * on the plain edition, which is why two library items can share a title and a year and
   * only one of them names itself. */
  editionTitle?: string
  viewCount?: number
  viewOffset?: number
  leafCount?: number
  viewedLeafCount?: number
  childCount?: number
  thumb?: string
  Collection?: { tag?: string }[]
  [field: string]: unknown
}

/**
 * The engine's Plex seam — the ONLY thing engine/*.js is allowed to know about Plex I/O.
 * Undeclared until now; inferred from its two implementations, which is what makes the
 * parity gates meaningful:
 *   * `engine/plex-live.js liveClient()` — async, undici, via server/src/plex.js.
 *   * `engine/plex-replay.js replayClient()` — SYNCHRONOUS, reads the recorded corpus off
 *     disk. Its methods return plain values, not Promises.
 *
 * Both are valid: every engine call site awaits, and `await` on a plain value is a no-op.
 * That is why the return types are `T | Promise<T>` and must stay that way — narrowing
 * them to `Promise<T>` would make the replay client (and therefore the parity gate)
 * untypable.
 */
export interface PlexClient {
  /**
   * GET `path` and return the response's `MediaContainer` (`{}` when absent).
   * `token` null = the admin/default `X-Plex-Token`; a managed account's token otherwise.
   * The replay client buckets by token identity, so passing null vs a token picks a
   * different corpus directory — it is not an optimization detail.
   */
  container(
    path: string,
    token?: string | null,
  ): PlexMediaContainer | Promise<PlexMediaContainer>
  /**
   * Mint (or, in replay, echo) the managed-user token for `uuid`. A null/empty uuid means
   * "use the default token" and returns null.
   */
  accountToken(
    uuid: string | null | undefined,
  ): string | null | Promise<string | null>
}

// --- selection engine pool --------------------------------------------------- //

/**
 * One playable item inside a bucket.
 *
 * Two producers with deliberately different fill:
 *   * `engine/select.js showEpisodes()` — a real episode, everything populated.
 *   * `engine/select.js unwatchedBuckets()`'s item-section branch (Shorts) — only
 *     ratingKey/title/show, with `season`/`episode` explicitly null.
 * So everything past the first three is optional, and `season`/`episode` are nullable.
 */
export interface PoolItem {
  ratingKey: string
  title?: string
  /** The SERIES title for an episode; the literal 'Shorts' for an item-section entry. */
  show?: string
  season?: number | null
  episode?: number | null
  duration?: number
  type?: string
  extraType?: number
  viewCount?: number
  viewOffset?: number
  /** Plex air date. Used only to place an explicitly included special in viewing order. */
  originallyAvailableAt?: string | null
}

/**
 * One bucket of the rotation pool — a show and its ordered unwatched episodes, an item
 * section as a single bucket, or (engine/rotation.js memberBuckets) one explicit member.
 *
 * `weight` is the whole weight contract: `engine/weight.js weightOf(bucket)` reads
 * `bucket.weight` and normalizes absent/blank/<1 to 1, so an unweighted channel is
 * bit-for-bit what it was before weights existed. Anything that constructs a bucket may
 * therefore omit it, but must never set it to 0.
 */
export interface Bucket {
  /** Display name: the show title, or 'Shorts' for an item-section bucket. */
  show: string
  /** A ratingKey, or the synthetic `section-<id>` for an item-section bucket. */
  ratingKey: string
  episodes: PoolItem[]
  // eslint-disable-next-line @typescript-eslint/naming-convention -- copies the YAML-style `multi_season` field, which an e2e golden file records
  multi_season?: boolean
  weight?: number
}

// --- provider seam ----------------------------------------------------------- //

/** One library row for the queue editor's provider block. Ids are provider-scoped strings. */
export interface ProviderLibrary {
  id: string
  title: string
  /** Kavita passes its numeric library type through; Plex omits it. */
  type?: number
}

/** One search hit from a provider's own search (`providers/kavita.js search()`). */
export interface ProviderSearchHit {
  id: string
  title: string
  libraryId: string
  libraryTitle?: string | null
  format?: number | null
  type: string
}

/** `providers/kavita.js cover()` — bytes, so the API key never reaches the browser. */
export interface ProviderCover {
  buffer: Buffer
  contentType: string
}

/**
 * One row from a provider's `tiles()` — the provider-side answer `providers/tiles.js`
 * turns into a poster tile. Deliberately NOT a `Tile`: it is the provider's own vocabulary
 * (its item id, its unread count, its next chapter), and the mapping to tile fields —
 * including `cover` and `unit`, which only the tile shape has — happens in one place above
 * the seam. A vanished item resolves to `null` rather than throwing.
 */
/** Set-wide context for `Provider.tiles()` — things that are true of the QUEUE, not the item. */
export interface ProviderTileOpts {
  /**
   * The set's `skipped` list — leaf ids this queue never plays, in the provider's OWN id
   * space (a Plex ratingKey for Plex, a Kavita chapter id for Kavita). One namespace per set
   * is safe because a queue draws from exactly one provider
   * (decision `2026-08-13-a-queue-draws-from-exactly-one-provider`).
   *
   * A provider applies it for the same reason the engine does: the tile's next-up must not
   * name something the next launch is going to refuse to play.
   */
  skipped?: readonly string[]
  /**
   * Re-read the provider instead of serving its cached rows.
   *
   * Set only by the browser's revalidation pass (`GET /api/queues?fresh=1`), which runs right
   * after the page paints. A provider that caches nothing may ignore it
   * (decision `2026-08-26-a-provider-read-is-cached-and-the-page-revalidates-after-it-paints`).
   */
  isFresh?: boolean
}

export interface ProviderTileRow {
  id: string
  /** Optional for the same reason `ProviderSearchHit.title` is asserted: `name` is a remote
   * field, and a nameless series is a provider-side anomaly, not a shape this invents. */
  title?: string
  libraryId: string
  format?: number | null
  /** Items left to consume — chapters for Kavita, the "how much is waiting" a tile means. */
  unreadCount: number
  /** The next item to play/read, or null when there is nothing left. */
  next:
    | KavitaPlayItem
    | BoardGamesPlayItem
    | SteamPlayItem
    | MisterPlayItem
    | null
}

/**
 * One pool entry from a PULL provider's `pool()`. Deliberately the Plex preview bucket
 * shape (`ratingKey`/`show`/`unwatched`/`next`) so the Channels grid needs no second
 * render path — here `ratingKey` is an OPAQUE provider item id (a Kavita seriesId), which
 * is unambiguous only because a queue draws from exactly one provider.
 */
export interface ProviderPoolBucket {
  ratingKey: string
  show: string
  /** Chapters left, not series left. */
  unwatched: number
  isMember: boolean
  libraryId: string
  next: {
    ratingKey: string
    title: string
    /** Chapters have no season; `episode` carries the chapter number. */
    episode: number | null
    season: null
  } | null
}

/**
 * What `buckets()` hands back. `play` is the ordered lineup and is the only field every
 * provider sets; the rest are the curated-queue resolver's own bookkeeping, returned
 * UNCHANGED because session.js's write side (markDone/clearDone/sweepCompleted against
 * queues.yaml) is provider-neutral.
 */
export interface BucketsResult {
  play: PlayItem[]
  /** Resume offset in ms for the HEAD item (curated queues). */
  offset?: number
  /** The item to publish as last-played. */
  last?: PlayItem | null
  /** Entry keys that finished. */
  done?: string[]
  /** Entry keys that could not be resolved this scan. */
  unresolved?: string[]
  /** Entry keys marked done that are playable again — cleared before the scan plays. */
  revived?: string[]
  /** Entry keys to persist as done after this scan. */
  newlyDone?: string[]
  /**
   * Priority-lane entry keys that LED this lineup on a `lead: once` window: Priority supplied
   * the head, and these batches contributed inside the playback cap. The caller stamps their
   * cooldown only once playback actually starts. A lineup that is built and never played (a
   * preview, a failed profile gate, a cancelled scan), an eligible batch beyond the cap, or a
   * Priority batch behind an in-progress pool head must not burn the window (decisions
   * `2026-08-26-the-lead-window-is-stamped-when-playback-starts` and
   * `2026-09-08-a-priority-cooldown-is-spent-only-when-priority-leads`).
   */
  led?: string[]
  /**
   * For each key in `led` that a later scan can settle, the ratingKeys it contributed to this
   * lineup — recorded as a pending lead at the handoff, and stamped as of the handoff once a
   * scan sees one of them watched. A key in `led` with no entry here is stamped at the handoff
   * (decision `2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched`).
   */
  ledItems?: Record<string, string[]>
  /** Priority-lane entry keys held back this scan by an unexpired lead window. */
  suppressed?: string[]
  /** Unfinished entries left out because the lineup already holds every item they resolved to. */
  shadowed?: string[]
  /** Set by the rewatch branch, which returns a single pick rather than a lineup. */
  isRewatch?: boolean
  /** Kavita returns its buckets alongside `play` so the caller can render the pool. */
  buckets?: unknown[]
  /**
   * The `only` entry key that named an entry the set no longer holds — set INSTEAD of a
   * lineup, and only on the one-entry path. session.js branches on it for its own error
   * sentence ("has no entry X any more"), which is why it is a key rather than a boolean.
   */
  unknownEntry?: string
}

/** A Plex lineup item, as session.js consumes it. */
export interface PlexPlayItem {
  ratingKey: string | number
  /** Plex machine ID when this leaf lives on a shared server. */
  plexServer?: string
  title?: string
  show?: string
  season?: number | null
  episode?: number | null
  type?: string
  viewOffset?: number
  duration?: number
}

/**
 * A Kavita lineup item (`providers/kavita.js chapterItem()` + the interleave's additions).
 *
 * NOTE: it has NO `ratingKey`, no `season`, no `episode` — see the note on `PlayItem`.
 */
export interface KavitaPlayItem {
  chapterId: number | string
  seriesId: number | string
  title: string
  number?: number | string
  /** `volume` when this item is a whole volume rather than a chapter — see `MediaUnit`. */
  unit?: MediaUnit
  pages?: number
  pagesRead?: number
  bucket?: string
  seriesFormat?: number | null
  libraryId?: number | string | null
}

/**
 * A lineup item, from either provider.
 *
 * LATENT MISMATCH (do not paper over): `session.js` treats every play item as Plex-shaped
 * — it builds `SESSION.queue` with `String(it.ratingKey)` and reads `it.season`/`it.episode`
 * — and a Kavita item has none of those. Today that is unreachable because the pull path
 * never runs through `startSession`, but the union is what makes the gap visible instead of
 * letting `any` hide it.
 */
/**
 * A board-game lineup item: one PLAY of one game.
 *
 * There is nothing to build on the picker's side — no reading list, no play queue — so an
 * item is only ever "this game, play N of M". `slot` is which play of the entry's batch
 * this is, so a tile can say "Play 2 of 3" without re-counting.
 */
export interface BoardGamesPlayItem {
  gameId: string
  title: string
  /** Always `'play'`. Present so a mixed lineup can be told apart by unit alone. */
  unit?: MediaUnit
  /** Which play of the entry's batch this is. Named `number` to match what the tile layer
   * already reads off a next-up item, so a game needs no second mapping path. */
  number?: number | string
  slot?: number
  of?: number
  bucket?: string
}

/** One Steam session. Shaped like the picker's play item, keyed by appid instead of gameId. */
export interface SteamPlayItem {
  appid: string
  title: string
  /** Always `'play'`. Present so a mixed lineup can be told apart by unit alone. */
  unit?: MediaUnit
  /** Which play of the entry this is. Named `number` to match what the tile layer already
   * reads off a next-up item, so a game needs no second mapping path. */
  number?: number | string
  slot?: number
  of?: number
  bucket?: string
}

/** One MiSTer session. Keyed by the ROM's absolute path — see providers/mister-client.ts. */
export interface MisterPlayItem {
  path: string
  title: string
  unit?: MediaUnit
  number?: number | string
  slot?: number
  of?: number
  bucket?: string
}

export type PlayItem =
  | PlexPlayItem
  | KavitaPlayItem
  | BoardGamesPlayItem
  | SteamPlayItem
  | MisterPlayItem

/** Plex's runtime artifact: a playQueue descriptor. Fused with the push in `handoff()`. */
export interface PlexArtifact {
  provider: string
  kind: "plex"
  /** The ordered lineup with each item's source server preserved. */
  items: PlexPlayItem[]
  /** Compatibility projection for logs and consumers that only need item ids. */
  ratingKeys: string[]
  offset: number
  setName: string | null
  /** The account the lineup was SELECTED as must be the account it is PLAYED as, so the
   * binding's uuid rides on the artifact rather than being re-derived from the set. */
  userUuid: string | null
  /** The same binding's numeric account id. `userUuid` picks the token playback is BUILT
   * with; this is what the post-play audit holds the running session TO. Both, because a
   * correct token has never implied a correct session — the Shield scrobbles as whoever it
   * is signed in as, whatever token built the playQueue. */
  accountId: number | null
}

/** Kavita's runtime artifact: a persistent Reading List, rebuilt per launch. */
export interface KavitaArtifact {
  provider: string
  kind: "kavita"
  readingListId: number | string | null
  title: string
  setName: string
  head: KavitaPlayItem | null
  count: number
}

/**
 * Board Game Picker's runtime artifact: a DESCRIPTOR, and deliberately nothing more.
 *
 * Plex materializes a playQueue and Kavita rebuilds a Reading List because both of those
 * backends own a lineup object. The picker does not, and inventing a "tonight's list"
 * inside it would put a second queue in the app whose whole job is to not be one. So
 * `materialize()` here just names the head game and how many plays it still owes.
 */
export interface BoardGamesArtifact {
  provider: string
  kind: "board-game-picker"
  gameId: string
  url: string
  setName: string
  /** Plays still owed on the head entry when the lineup was built. */
  remaining: number
  head: BoardGamesPlayItem | null
  count: number
}

/**
 * Steam's runtime artifact: a descriptor and a `steam://` URL.
 *
 * There is no lineup object on Steam's side to rebuild — no playQueue, no reading list — so
 * like the picker's, this describes the ONE game that is next.
 */
export interface SteamArtifact {
  provider: string
  kind: "steam"
  appid: string
  /** `steam://rungameid/<appid>`. Empty when there is nothing left to play. */
  url: string
  setName: string
  head: SteamPlayItem | null
  count: number
}

/**
 * MiSTer's runtime artifact: which ROM is next.
 *
 * Carries no URL, unlike every other provider's. A MiSTer launch is performed by Home
 * Assistant, so this describes WHAT to launch and stops there — see providers/mister.ts.
 */
export interface MisterArtifact {
  provider: string
  kind: "mister"
  /** The ROM's absolute path on the MiSTer. Empty when there is nothing left to play. */
  path: string
  /** The system id the path sits under (`SNES`), for a caller that wants to name it. */
  system: string
  setName: string
  head: MisterPlayItem | null
  count: number
}

export type ProviderArtifact =
  | PlexArtifact
  | KavitaArtifact
  | BoardGamesArtifact
  | SteamArtifact
  | MisterArtifact

/** What a PUSH handoff returns (playback.js playRatingKeys / castPlay, and driver.js
 * driveToPlaying, which returns the same object or its own error/cancel form). */
export interface PushResult {
  queued?: number
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
  played?: boolean
  mode?: "client" | "cast"
  client?: string | null
  error?: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
  cancelled?: boolean
  /**
   * Which app the start went to. Absent means Plex, as every start was before QueuePilot TV
   * took remote starts (`tvAppStart.ts`).
   */
  app?: "queuepilot-tv"
  /**
   * QueuePilot TV only: the start reached the app, which plays (or asks for the TV PIN) on its
   * own. Deliberately not `played`, which means the media is playing.
   */
  isDispatched?: boolean
  /** QueuePilot TV only: the queue the app was asked to start. */
  queue?: string
  /** driver.js internals, surfaced for the log/state payload only. */
  _profile?: string | null
  _diag?: unknown
}

/** What a PULL handoff returns: a URL to open, and no device/session to wait for. */
export interface PullResult {
  mode: "pull"
  url: string | null
  readingListId?: number | string | null
  awaiting?: null
  error?: string
}

export type HandoffResult = PushResult | PullResult

/** Context for `buckets()`. The two providers read disjoint subsets of it: Plex uses
 * setName/cfg/binding/token/kind/lastMovieRk, Kavita uses cfg/libraries/batch/limit. */
/**
 * One curated entry, reduced to what a PULL provider needs to build a lineup from it.
 *
 * `batch` is the entry's own per-visit override; absent means "follow the queue's default".
 */
export interface CuratedEntryRef {
  /** The provider's own item id (a Kavita seriesId), off the entry's `ratingKey`. */
  id: string
  /**
   * The entry's explicit Picks lane. Absent / null follows the set's `add_as` default.
   */
  placement?: "priority" | "random" | null
  /** Plex-only today: order of items inside one show or Collection entry. */
  itemOrder?: "shuffle" | null
  batch?: number | null
  /**
   * Epoch seconds this entry was queued — `EntryExtras.queued_at`. Providers that count
   * lifetime progress on their own side measure from here; the rest ignore it.
   */
  queuedAt?: number | null
  /**
   * Per-visit VOLUME count for a volume-based series. Independent of `batch`
   * (which is chapters). Absent = follow the queue's volume default (1).
   */
  volumes?: number | null
  /**
   * The entry's manual START floor, if any. Earlier unread chapters are skipped
   * from the pick and never marked read — the same rule Plex's start floor has
   * always meant. Absent = automatic next-unread.
   */
  start?: Start | null
}

export interface BucketsContext {
  setName?: string
  cfg?: RoutingSetCfg | Record<string, unknown>
  binding?: EngineBinding
  token?: string | null
  kind?: string
  lastMovieRk?: string | null
  libraries?: string[]
  /**
   * The curated ENTRIES of a `source: queue` set, in stored order, with their explicit lanes.
   *
   * When present these ARE the lineup. `libraries` is the pool a set draws from when it has
   * no entries of its own — which is the RULE-based case, not the curated one. Conflating
   * the two is what made the live "Manga & Webtoons" reading list hold twelve series off the
   * library shelf and only one of the ninety-three the owner had actually added.
   */
  entries?: CuratedEntryRef[]
  /**
   * A FILTERED queue's narrowing, in the provider's own library ids.
   *
   * DISTINCT from `libraries`, and the two must not be folded together. `libraries` is where a
   * RULE-based set draws its pool FROM, and it is ignored the moment `entries` is present —
   * entries beat libraries, which is the note above. This is the opposite direction: it takes
   * the entries the parent queue already holds and drops the ones that are not in one of these
   * libraries. Absent / empty = no narrowing, which is every ordinary queue.
   */
  filterLibraries?: string[]
  /**
   * Shuffle which entries lead this launch. True for a `kind: anime` set — the same rule
   * `playbackRoutes` uses to tell the engine a curated set plays in random order, and the
   * one the editor's own copy promises ("members play in random order").
   */
  isRandomOrder?: boolean
  batch?: number | null
  /**
   * How many VOLUMES one volume-based series contributes per visit. Separate from
   * `batch` (chapters). Absent / null = 1. The chapter count must not leak onto
   * a volume — a volume is a collection of chapters, not a chapter.
   */
  volumeBatch?: number | null
  limit?: number | null
  /**
   * "Play THIS entry": an ENTRY KEY that narrows a curated set's lineup to one member.
   * Web-only — no physical card sends it, and only the curated-queue branch reads it.
   */
  only?: string | null
}

/** Options for `handoff()`. Plex reads all of them; Kavita ignores them entirely. */
export interface HandoffOptions {
  isFsmUsed?: boolean
  requiredProfile?: string | null
  device?: Device | null
  cancel?: CancelFlag | null
  setLabel?: string | null
}

/**
 * THE PLUGIN SEAM. Documented until now only as a comment at the top of
 * `providers/index.js`; the two real implementations are `providers/plex.js` and
 * `providers/kavita.js`.
 *
 * Nothing above this interface may branch on `kind` — if it does, the seam has leaked.
 *
 * REQUIRED vs OPTIONAL is not a style choice: the optional members below are the ones
 * call sites actually guard with `typeof p.<m> !== 'function'` (server.js:431/863/879/896),
 * and `pool` is reached only on the `delivery === 'pull'` branch (server.js:946). Declaring
 * one of those required would let a third backend typecheck and then 500 at runtime.
 */
/** One play from a provider's own history. */
export interface ProviderPlay {
  /** The provider's id for the history row — unique on that server. */
  id: string
  /** The leaf that was played: a movie or an episode. */
  itemKey: string
  /** The leaf's containers, nearest first — an episode's season, then its show. */
  parentKeys: string[]
  /** Epoch SECONDS. */
  viewedAt: number
}

/** What `Provider.outsidePlays` returns. */
export interface OutsidePlaysResult {
  plays: ProviderPlay[]
  /** Profile names the provider could not join to an account. */
  unknownProfiles: string[]
}

export interface Provider {
  id: string
  kind: string
  label: string
  /** Static, not a method — the UI reads it to decide whether "Play on <device>" exists. */
  delivery: Delivery
  /**
   * Static, like `delivery`, and OPTIONAL for the same reason the members below are: every
   * reader spells it `provider.unit || 'episode'`, so a provider that predates the field
   * keeps counting in episodes rather than failing to typecheck.
   */
  unit?: MediaUnit
  /**
   * Does this provider count progress from WHEN AN ENTRY WAS QUEUED rather than from the
   * backend's lifetime total?
   *
   * A capability, not a kind check — the launcher stamps `queued_at` only for a provider
   * that says it needs one, so no other queue's YAML grows a key it will never read.
   * Board Game Picker needs it because its play log is the household's book of record and
   * goes back years.
   */
  isStampingQueuedAt?: boolean
  /**
   * Can this provider play a SECTION of an item — begin at an offset and stop at one?
   *
   * A capability, not a kind check, and it is Plex alone. A section is a seek plus a stop on a
   * timeline QueuePilot can COMMAND. Kavita, Board Game Picker, Steam and MiSTer are all
   * `delivery: 'pull'`: QueuePilot hands over an artifact or a URL and loses control at that
   * moment, so it can neither start one part-way in nor stop one.
   *
   * A provider that cannot serve a section offers NO CONTROL for it rather than accepting one
   * and ignoring it, following
   * `2026-08-30-the-watch-history-source-is-a-provider-capability-and-queuepilot-is-the-fallback`.
   * `providers/config.ts PLAYS_SECTIONS` is the same fact keyed by KIND, so the API can report
   * it without instantiating anything — which is what lets the web app hide the control for a
   * reading queue whose token is not configured
   * (decision `2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror`).
   */
  hasSectionPlayback?: boolean

  // --- required -------------------------------------------------------------- //
  buckets(ctx: BucketsContext): Promise<BucketsResult>
  /** Plex returns the watched ratingKey set; Kavita returns per-item read state. */
  progressState(
    ctx: BucketsContext & {
      artifactId?: string | number | null
    },
  ): Promise<Set<string>> | Promise<KavitaProgressState>
  /** SYNC on Plex (it returns a descriptor), ASYNC on Kavita (it builds the list) — so both
   * shapes are declared and every caller must await. */
  materialize(
    items: PlayItem[],
    opts?: {
      offset?: number
      setName?: string | null
      /** The set's HUMAN label. Kavita paints it on the list's cover; the other providers
       *  have no persistent artifact to name and ignore it. */
      setLabel?: string | null
      binding?: EngineBinding | null
    },
  ): ProviderArtifact | Promise<ProviderArtifact>
  /** ASYNC on Plex (it performs the drive), SYNC on Kavita (it builds a URL). */
  handoff(
    artifact: ProviderArtifact,
    opts?: HandoffOptions,
  ): HandoffResult | Promise<HandoffResult>

  // --- optional: every call site guards these -------------------------------- //
  libraries?(): Promise<ProviderLibrary[]>
  search?(
    q: string,
    opts?: { libraries?: string[] },
  ): Promise<ProviderSearchHit[]>
  cover?(itemId: string): Promise<ProviderCover>
  /**
   * Record ONE unit consumed, on the provider's own side.
   *
   * Only a provider whose progress is a WRITE is expected to have this. Plex and Kavita
   * learn what was watched or read from the device that did it; Board Game Picker cannot —
   * a table has no telemetry — so "we played this" is a button someone presses, and it may
   * be pressed here rather than only in the picker.
   *
   * Guarded at the call site like every optional member; a provider without it answers 404.
   */
  logProgress?(
    itemId: string,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  ): Promise<{ ok: boolean; remaining?: number }>
  pool?(opts: {
    libraries?: string[]
    members?: string[]
  }): Promise<ProviderPoolBucket[]>
  /**
   * Top up a PULL provider's persistent artifact — Kavita's reading list.
   *
   * Only a pull provider has one to top up: the push side's runtime artifact is a Plex
   * playQueue, which `topup.ts` extends directly because its id lives on the session rather
   * than being discoverable from the set. Guarded at the call site like every optional
   * member here.
   *
   * `build` is injected rather than called internally so the provider does not have to
   * re-derive the set's libraries and batch — the caller already resolved those to run
   * `buckets()`.
   */
  topupList?(opts: {
    setName: string
    /** The set's human label. Kavita's list is TITLED with it, so a top-up that omits it
     *  cannot find a list built since the 2026-08-17 rename. */
    setLabel?: string | null
    /** How many unread items to keep queued ahead. */
    window: number
    /** Top up only when unread has fallen to this or below. */
    at: number
    build: () => Promise<PlayItem[]>
  }): Promise<{
    // eslint-disable-next-line @typescript-eslint/naming-convention -- copied into the MQTT `resp/topup` answer
    ok: boolean
    reason?: string
    added?: number
    trimmed?: number
    unread?: number
  }>
  /**
   * Resolve stored item ids to poster rows, INDEX-ALIGNED with `ids`. Optional and guarded
   * (`providers/tiles.ts` checks `typeof provider.tiles !== 'function'` and degrades the
   * whole set to unresolved tiles), because a provider that cannot answer this is a grid
   * of bare titles, not a 500.
   */
  tiles?(
    ids: Iterable<string>,
    entries?: CuratedEntryRef[],
    opts?: ProviderTileOpts,
  ): Promise<(ProviderTileRow | null)[]>
  /**
   * This item's page in the provider's own UI, resolved on demand.
   *
   * Called by `GET /api/providers/:id/open/:itemId` at the moment of navigation, NOT while
   * drawing a tile: a provider's base URL must not travel in a JSON body (Kavita's image
   * endpoint carries the API key as a query parameter, and `e2e/kavita-covers-test.ts` gates
   * on it), and one extra round trip on a click is cheaper than one per tile on every render.
   *
   * Absent on a provider with no web UI; null for an item it cannot address.
   */
  webUrl?(itemId: string): Promise<string | null>
  /**
   * The "Start from…" picker's list of playable units, grouped the way the
   * modal already consumes (`seasons[].episodes[]`). Optional: a provider that
   * cannot answer degrades the picker to its "could not read" note rather than
   * a 500. `uuid` scopes watched/read marks to a profile, the same way the
   * Plex-only route did.
   */
  listUnits?(
    itemId: string,
    opts?: {
      uuid?: string | null
      isIncludingSpecialChoices?: boolean
    },
  ): Promise<UnitList | null>
  /**
   * Optional per the guarded-call-site rule, but note session.js:170 calls it UNGUARDED on
   * the push path — a push provider without it throws at start. Both real providers define
   * it, so this is a latent requirement of the push path rather than of the interface.
   */
  profileToken?(
    userUuid: string | null,
  ): Promise<string | null> | string | null
  /**
   * Fill in a binding that names a profile but carries no ACCOUNT for it — the shape every
   * curated queue has, since `requires_profile` stores a display name and nothing else.
   * Returns the binding to use (the same object, or a filled copy); a provider that has no
   * per-profile identity simply omits this and the binding is used as-is.
   *
   * Called on the engine side of the seam, so `profileTitle` is a NAME and the provider owns
   * every media-specific step of turning it into one (Plex: the plex.tv Home-users join).
   */
  profileBinding?(
    binding: EngineBinding,
    profileTitle: string | null,
  ): Promise<EngineBinding> | EngineBinding
  /**
   * The plays the provider's OWN history recorded for these profiles since `sinceSec` — the
   * watching done outside QueuePilot that a queue keeping its own history may count
   * (decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles).
   *
   * `profiles` are NAMES, as `requires_profile` stores one, and the provider owns turning each
   * into an account (Plex: the plex.tv Home-users join). A name it cannot resolve is returned
   * in `unknownProfiles` and contributes nothing — never the owner's history as a fallback.
   * Only a COMPLETED play is a row: the provider has already judged it watched.
   *
   * Read-only. A provider with no per-profile history omits this, and the setting does
   * nothing on its queues.
   */
  outsidePlays?(query: {
    profiles: readonly string[]
    sinceSec: number
  }): Promise<OutsidePlaysResult>
  /**
   * The item keys each named collection holds, found in the libraries `cfg` reads, for matching
   * a play to a collection entry. A collection of shows answers show keys. A name it cannot
   * find, or a read that fails, answers an empty set rather than throwing.
   */
  collectionMembers?(query: {
    cfg: RoutingSetCfg | Record<string, unknown>
    names: readonly string[]
  }): Promise<Map<string, ReadonlySet<string>>>
  /** Kavita only, and currently called by nothing — kept declared so a future members
   * endpoint reaches for the existing method instead of inventing a second one. */
  resolveMembers?(ids: Iterable<string>): Promise<unknown[]>
}

/** `providers/kavita.js progressState()` — the whole queue's completion state in one call. */
export interface KavitaProgressState {
  items: {
    chapterId: number | string
    seriesId: number | string
    order: number
    pagesRead: number
    pagesTotal: number
    // eslint-disable-next-line @typescript-eslint/naming-convention -- an e2e harness reads it through a cast that TypeScript does not link
    done: boolean
    lastReadAt: string | null
  }[]
}

// --- tiles ------------------------------------------------------------------- //

/** The next-up leaf a tile shows: `plex.nextEpisode()` for a show, `plex.collectionNext()`
 * for a collection. Optional throughout — a collection hit sets member fields a show hit
 * never does, and vice versa. */
export interface NextEp {
  season?: number | null
  episode?: number | null
  title?: string | null
  /**
   * The LEAF's own ratingKey — the episode, or the collection child, that would actually play.
   *
   * Distinct from the tile's `ratingKey` (the show / collection the ENTRY names) and from
   * `memberRatingKey` (which collection child it came from). It is what "Skip this one" adds
   * to the set's `skipped` list, so the grid can name the item it is about to drop rather than
   * the container it lives in. Absent on a provider that does not resolve a leaf key.
   */
  ratingKey?: string | null
  /** The total this next-up counts towards: "Play 2 OF 3". Only a provider that counts a
   * finite per-entry batch sets it; absent everywhere else. */
  of?: number | null
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  multiSeason?: boolean
  member?: string
  memberRatingKey?: string
  memberYear?: number | null
  position?: number | null
  kind?: "show" | "movie"
  /** Which member the stored start point named — may be EARLIER than `member`. */
  startMember?: string
  /**
   * The MEMBER's own Plex edition ("Extended Cut"), collection entries only.
   *
   * A collection tile borrows its next-up member's identity for the title line, so without
   * this the tile cannot say which of three cuts of one film is the one about to play — and
   * a collection that holds all three (the live case, 2026-08-26) printed the same title
   * whichever it picked. Null for a show member and for a member with no edition.
   */
  memberEdition?: string | null
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  partiallyWatched?: boolean
  viewOffset?: number
  duration?: number
}

/**
 * The COMMON tile fields — the return of `tiles.js resolveTile()`, which is the one
 * resolver shared by `/api/queues` and `/api/sets/:id/members`.
 *
 * The per-endpoint extras are NOT merged in here on purpose: each endpoint adds its own
 * (server.js ~:264 and ~:386), and folding them together would claim every tile carries
 * fields that only one route emits. See `QueueTile` / `MemberTile`.
 */
export interface Tile {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  resolved: boolean
  ratingKey: string | null
  type: string | null
  /** The resolved title, or `displayFor(value)` when unresolved. */
  title: string
  year: number | null
  /**
   * Plex's EDITION label, when the resolved item has one — `null` on a collection, on an
   * unresolved entry, and on the plain edition of a pair (only the tagged item names
   * itself, which is Plex's own shape).
   *
   * Two editions of one film are two library items with the same title and the same year,
   * so without this the two tiles are identical and the grid cannot tell them apart. The
   * field was already on `PosterFields` and was dropped here, one layer short of the wire.
   */
  editionTitle: string | null
  /** Collections only; null for everything else. */
  childCount: number | null
  nextEp: NextEp | null
  /**
   * The next-up LOOKUP threw, as opposed to answering "nothing left". A null `nextEp` means
   * both, and the tile says something different for each ("All watched" vs the neutral
   * "N in order"), so the failure is carried rather than collapsed into the same null.
   */
  isNextEpFailed: boolean
  /**
   * How many of the SET's skipped keys belong to this entry — a collection member, an
   * episode of this show. Zero for a movie, and zero on a set that skips nothing.
   *
   * The list itself lives on the set (like a pool's `blocklist`), so this is the only thing
   * that ties a skip back to the entry it came from: the entry sheet prints "2 skipped" and
   * points at the member list, which is where a skip is undone. Direct members only — see
   * `plex.countSkippedInside`.
   */
  skippedCount: number
  /** Mid-playback and unwatched — the exact state the engine resumes from. Per-EPISODE:
   * a movie reads its own viewOffset, a show/collection reads the next-up leaf's. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  partiallyWatched: boolean
  /** ms; 0 when not started / unknown. */
  viewOffset: number
  duration: number
  /**
   * Where this item lives in the app that owns it — a Plex details page on
   * `PLEX_API_SERVER_URL`, a Kavita series page. The SHOW or the FILM, never the next
   * episode (decision `2026-08-22-a-tile-links-to-its-item-in-plex-or-kavita`; host choice
   * `2026-08-25-plex-tile-links-use-the-server-url-not-app-plex-tv`).
   *
   * null on an unresolved entry, and on a resolved one whose owner could not be addressed
   * (no machineIdentifier read yet). The tile then renders its title as plain text.
   */
  webUrl: string | null
}

/** A tile as `GET /api/queues` emits it (server.js ~:264-279). */
export interface QueueTile extends Tile {
  /** The queue entry's stable key. */
  key: string
  /** `tiles.displayFor(value)` — the raw title string, for the editor. */
  raw: string
  /**
   * Per-entry override of the set's chapter/episode batch. `null` = follow the set.
   * A stored `1` is a real override when the set default is not 1.
   */
  episodes: number | null
  /** Per-entry override of the set's volume batch. `null` = follow the set. */
  volumes: number | null
  weight: number
  batch_stops_at: BatchStop
  start: Start | null
  /** A finished-but-kept entry; the grid greys it. */
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
  done: boolean
}

/** A tile as `GET /api/sets/:id/members` emits it (server.js ~:386-395). */
export interface MemberTile extends Tile {
  /** Index into the STORED (unsorted) members array — what a write must address. */
  index: number
  /** The ORIGINAL stored value (not the collection-mapped one), so a PATCH round-trips. */
  raw: MemberValue
  start: Start | null
  episodes: number
  weight: number
}

// --- devices ----------------------------------------------------------------- //

/**
 * An announced playback target — `devices.js`. Two producers, one shape:
 * `shieldEntry()` (the env-default Shield, always `default: true`, never de-registered)
 * and the plex.tv row mapping, which is always `mode: 'client'` / `default: false`.
 *
 * `default` is a wire field name and stays as-is despite the workspace `is`-prefix rule.
 */
export interface Device {
  /** Explicit authorized ADB endpoint, supplied by deployment configuration. */
  adbTarget?: string
  id: string
  name: string
  /** `''` when the env didn't provide one (and the plex.tv sweep didn't fill it in). */
  machineIdentifier: string
  uri: string | null
  /** 'cast' is the Shield's own sidecar path and cannot be inferred for a foreign device,
   * so every plex.tv row is announced as 'client'. */
  mode: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
  default: boolean
  /** Epoch seconds, one value per announce round. */
  seen?: number
}

// --- now playing ------------------------------------------------------------- //

/**
 * The retained `queuepilot/now-playing` payload.
 *
 * It arrives off MQTT from a Home Assistant automation — there is NO schema, no validator,
 * and no version on the wire. Every field is therefore optional, deliberately: the only
 * thing the code actually requires is that `ratingKey` and `state` MAY be there
 * (`server.js withContext()` bails when `ratingKey` is falsy, and only resolves context
 * while `state` is 'playing' or 'paused'). Do not promote a field to required because the
 * live automation happens to send it.
 */
export interface NowPlaying {
  state?: string
  ratingKey?: string
  /** Server of the queued item, when attribution is unambiguous. */
  plexServer?: string | null
  title?: string
  showTitle?: string
  show?: string
  /** Added by `server.js withContext()`, not by HA: null when not playing/paused or when
   * the lookup failed. */
  context?: PlayingContext | null
  [field: string]: unknown
}

/**
 * Which TILE the on-screen item belongs to — `plex.js playingContext()`. Cached per
 * ratingKey because the answer is immutable, so pause/resume storms cost nothing.
 */
export interface PlayingContext {
  ratingKey: string
  type: string | null
  /** An episode's grandparent IS its series, which is what a series tile stores. */
  showRatingKey: string | null
  /** Collection membership comes back as name TAGS, and a collection tile is stored by
   * name ("Collection: <name>") — names are the only join available. */
  collections: string[]
}

// --- session ----------------------------------------------------------------- //

/**
 * `session.js SESSION.asDict()` — exactly these five fields, no more. Note the snake_case
 * `queue_len`: it is a wire name (it crosses MQTT to HA), not a local.
 */
export interface SessionState {
  /** Active playback device; absent means the existing default player. */
  deviceId?: string | null
  kind: string | null
  set: string | null
  profile: string | null
  queue_len: number
  cursor: number
}

/**
 * What actually lands on the state topic — `mqttd.js publishState()` merges `asDict()`
 * with a per-call `extra` and stamps `engine`. The `extra` keys below are every one any
 * caller passes (session.js, mqttd.js, driver.js).
 */
export interface PublishedSessionState
  extends SessionState {
  engine: string
  /**
   * A human sentence, read aloud verbatim by the HA status announcement automation. The
   * publisher sends `null` when there is none, so the field is on every message and a consumer
   * that reads it as an attribute always finds it.
   */
  error?: string | null
  /** `profile:<name>` while waiting for that profile, `queuepilot-tv` while waking the TV app. */
  awaiting?: string
  playback?: HandoffResult
}

/**
 * The `extra` half of a state publish: everything a caller may merge on top of `asDict()`
 * before the publisher stamps `engine`. `boot` is mqttd's own connect marker and is the only
 * key not declared above.
 *
 * ONE declaration, shared by every side of the publish seam — the type of `session.js`'s
 * injected publisher, of `mqttd.js publishState()` that gets injected into it, and of the
 * copy `session.js` hands on to `driver.js`. It is deliberately not re-spelled per file:
 * three separate hand-written versions are how the driver came to call this publisher with
 * an argument list it never had (see the arity fix, 2026-08-15).
 */
export type PublishedStateExtra = Partial<
  Omit<PublishedSessionState, "engine">
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
> & { boot?: boolean }

/**
 * The MQTT/API payload that starts a session (`session.js startSession()`).
 *
 * LATENT BUG: `target` is EITHER a device-registry id string OR a resolved `Device`
 * object, depending on who calls. `mqttd.js handleStart()` (~:54-58) swaps a string id for
 * the announced entry before calling in — but `session.js` itself does no such resolution
 * and passes `payload.target` straight to `playback`/`driver`, which read `.uri`, `.mode`
 * and `.name` off it. So an HTTP caller (or any future caller that skips mqttd) that sends
 * a string id gets a "device" whose every field is undefined, and playback silently falls
 * back to the env default instead of failing. This union is the honest type. DO NOT fix it
 * here — the fix is to resolve in one place, and that is a behaviour change.
 */
export interface SessionStartPayload {
  set?: string
  /**
   * One Plex title to start in place of a queue (`titleStart.ts`): a movie, a show, or an
   * episode. Digits only. It needs `profile`, and is refused beside `set` or `only`.
   */
  rating_key?: string | number
  /** Product kind picks|rules (legacy anime|movie|cartoons still accepted on read). */
  kind?: string
  profile?: string
  target?: string | Device | null
  /**
   * "Play THIS entry" — an entry key from the web grid's per-tile ▶. A physical card never
   * sends it; it only ever arrives from the UI, via `mqttc.play()`'s 5th argument.
   */
  only?: string
}

// --- SSE --------------------------------------------------------------------- //

/** The `now` payload: the enriched now-playing snapshot plus which queue we STARTED
 * (authoritative in a way the Plex-side payload can't be). */
export interface SseNowPayload {
  now: NowPlaying | null
  set: string | null
}

/**
 * The five events `server.js broadcast()` (and the /api/events handshake) emit.
 *
 *   * `hello` — sent once on connect, payload always `{}`.
 *   * `now`   — the playing tile + active-queue badge. Also REPLAYED to a single client on
 *               (re)connect, so a slept phone tab reconciles without a refresh.
 *   * `state` — a play RESULT landing; drives toasts only, and is deliberately NOT replayed.
 *   * `data`  — the config changed (web edit, prune, SMB hand-edit). Payload always `{}`;
 *               receiving it also kicks the warm cache server-side.
 *   * `board-game` — the board game that is being timed, or that none is. The same body as
 *               `GET /api/board-games/plays/running`. REPLAYED on (re)connect, like `now`.
 */
export type SseEvent =
  | { type: "hello"; data: Record<string, never> }
  | { type: "now"; data: SseNowPayload }
  | {
      type: "state"
      data: PublishedSessionState | Record<string, never>
    }
  | { type: "data"; data: Record<string, never> }
  | { type: "board-game"; data: RunningGameState }

// --- known trouble spots ----------------------------------------------------- //

/**
 * The cancel flag, duck-typed THREE different ways across the codebase and never declared:
 *   * `session.js cancelFlag()` (~:51-59) builds an object with all four members.
 *   * `session.js` reads `.isSet()` and calls `.set()` to cancel the prior start.
 *   * `driver.js isCancelled()` (~:44-50) probes `.isSet()` THEN `.is_set()`.
 *
 * The snake_case twin is a Python-parity artifact: `threading.Event` exposes `is_set`, and
 * the port kept accepting it so a caller written against the Python service still cancels.
 * Both names are therefore optional, and a caller may legitimately supply only one — use
 * `isCancelled()` from ./errors.js rather than probing by hand.
 */
export interface CancelFlag {
  /** Node/JS spelling. */
  isSet?: () => boolean
  /** Python `threading.Event` spelling, still honoured by driver.js. */
  is_set?: () => boolean
  /** Raise the flag. `session.js` calls this on the PREVIOUS start when a new one arrives. */
  set?: () => void
  clear?: () => void
}

/**
 * The genuine TRI-STATE returned by `cache.js getResolved()`:
 *
 *   * `undefined` — cache MISS (no row, an expired row, or the cache isn't ready).
 *   * `null`      — a cached NULL result: we asked Plex, Plex had nothing, and that answer
 *                   is itself cached so the miss isn't re-fetched every request.
 *   * `T`         — a hit.
 *
 * COLLAPSING THESE IS A BUG. `undefined ?? fetch()` and `null ?? fetch()` are the same
 * expression, so any `??`/`||` fallback turns every cached negative back into a live Plex
 * round-trip — which is precisely the cost the negative cache exists to avoid. Callers
 * must test `=== undefined` explicitly.
 */
export type CachedResolved<T> = T | null | undefined
