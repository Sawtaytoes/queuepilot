// The Plex provider, on the media-neutral shape from decision
// 2026-08-12-backends-are-providers-behind-a-media-neutral-seam.
//
// THIS FILE IS A REWRAP, NOT A REWRITE. It lands before the Kavita provider precisely so that
// any diff the golden-corpus gates catch is unambiguously the refactor's fault (ADR
// "Sequencing", obligation 3). It therefore calls select/resolve/rotation in exactly the
// order session.js called them in, with the same arguments, and returns the same shapes.
// A refactor at this seam that moves a single episode is a family-TV regression.
//
// What it does NOT do: it does not touch select.js / resolve.js / rotation.js. Those keep
// speaking Plex's `container(path, token)` wire format internally, which is now correctly a
// PRIVATE implementation detail of this provider rather than the engine's interface. That is
// the whole point of the widening — the engine above this line no longer knows what a
// MediaContainer is.

import { drawRandom } from "../drawRandom.js"
import * as driver from "../driver.js"
import {
  initialQueueSize,
  playbackLength,
} from "../engine/playbackLength.js"
import { liveClient } from "../engine/plex-live.js"
import * as resolve from "../engine/resolve.js"
import * as rotation from "../engine/rotation.js"
import * as routing from "../engine/routing.js"
import * as select from "../engine/select.js"
import { toWeight } from "../engine/weight.js"
import * as playback from "../playback.js"
import {
  sections as plexSections,
  profileUser,
  showEpisodes,
} from "../plex.js"
import {
  plexServerAccessForProfile,
  plexServerClient,
} from "../plexSources.js"
import * as promote from "../promote.js"
import * as queueEntryHistory from "../store/db/queueEntryHistory.js"
import type {
  BucketsResult,
  EngineBinding,
  HandoffOptions,
  OutsidePlaysResult,
  PlexArtifact,
  PlexClient,
  PlexMetadata,
  PlexPlayItem,
  Provider,
  ProviderDefinition,
  ProviderLibrary,
  ProviderPlay,
  PushResult,
  RoutingSetCfg,
  UnitList,
} from "../types.js"
import { queueMetadataClient } from "./queueMetadata.js"

/**
 * What `buckets()` actually needs, which is NARROWER than `BucketsContext`.
 *
 * `BucketsContext` declares every field optional because Kavita reads a disjoint subset; the
 * Plex side dereferences `cfg` and `binding` unconditionally, so they are REQUIRED here and
 * `cfg` is the real `RoutingSetCfg` union rather than the interface's `| Record<string,
 * unknown>` escape hatch — that union is what makes `cfg.source === 'queue'` narrow to the
 * queue branch's fields. Declaring the implementation narrower than the interface is legal
 * (method parameters are bivariant) and is the honest statement of what a Plex scan needs.
 */
interface PlexBucketsContext {
  /** REQUIRED here, optional on `BucketsContext`: the curated-queue branch loads the entry
   *  file by this name, so a scan without one has nothing to resolve. */
  setName: string
  cfg: RoutingSetCfg
  binding: EngineBinding
  token?: string | null
  kind?: string
  lastMovieRk?: string | null
  /** The one-entry override — see `BucketsContext.only`. Curated-queue branch only. */
  only?: string | null
}

/** The rng seam. A seeded test injects its own object with both members. */
interface Rng {
  shuffle: (arr: unknown[]) => void
  random: () => number
}

export interface PlexProviderOptions {
  def?: ProviderDefinition | null
  client?: PlexClient | null
  resolveProfileUser?: typeof profileUser
  clientForServer?: (
    serverId: string,
  ) => Promise<PlexClient | null>
}

// The 1/n² rewatch pick, moved verbatim from session.js. Memberless channels weight by
// 1/(count²) so a film seen once is far likelier than one seen three times.
function pickRewatch(
  counts: Iterable<[string | number, number]>,
  titles: Map<string | number, string | null | undefined>,
  excludes: Set<string>,
  excludeRk: string | null,
  weights: Record<string, number> = {},
): {
  ratingKey: string | number
  title: string | null
} | null {
  const candidates: [string | number, number][] = []
  for (const [rk, playCount] of counts) {
    if (excludes.has(String(rk))) continue
    if (excludeRk && String(rk) === String(excludeRk))
      continue
    if (playCount < 1) continue
    candidates.push([rk, playCount])
  }
  if (!candidates.length) return null
  // The channel's `weights:` map MULTIPLIES the 1/n² least-watched bias rather than replacing
  // it: a 3x film is three times as likely as it would otherwise have been, but a film seen
  // once still beats the same film seen three times. There is no round to take slots in here —
  // the card plays exactly one movie — so this is the one place a weight is odds, not slots.
  const odds = candidates.map(
    ([rk, candidate]) =>
      toWeight(weights[String(rk)]) /
      (candidate * candidate),
  )
  let total = 0
  for (const odd of odds) total += odd
  let remaining = drawRandom() * total
  for (
    let index = 0;
    index < candidates.length;
    index += 1
  ) {
    // Both index reads are in-bounds by the loop bound; `odds` is built one-for-one off
    // `candidates`. The assertions are what `noUncheckedIndexedAccess` costs, not a change.
    remaining -= odds[index] as number
    if (remaining <= 0) {
      const rk = (
        candidates[index] as [string | number, number]
      )[0]
      return {
        ratingKey: rk,
        title: titles.get(rk) || null,
      }
    }
  }
  const [rk] = candidates[candidates.length - 1] as [
    string | number,
    number,
  ]
  return { ratingKey: rk, title: titles.get(rk) || null }
}

function defaultShuffle(arr: unknown[]): void {
  for (
    let iteration = arr.length - 1;
    iteration > 0;
    iteration -= 1
  ) {
    const swapIndex = Math.floor(
      drawRandom() * (iteration + 1),
    )
    const held = arr[iteration]
    arr[iteration] = arr[swapIndex]
    arr[swapIndex] = held
  }
}

// The production rng. `random` is what the WEIGHTED member shuffle draws from (engine/weight.js);
// a seeded test injects its own object with both members.
const defaultRng: Rng = {
  shuffle: defaultShuffle,
  random: () => drawRandom(),
}

/**
 * `client` is injectable so the parity gates can substitute plex-replay.js exactly as they
 * do today — the replay client is what proves this seam is real rather than decorative.
 */
/** The rating key at the end of a `/library/metadata/<rk>` path, or null. */
function ratingKeyOfPath(path: unknown): string | null {
  const match = /\/library\/metadata\/(\d+)$/.exec(
    String(path ?? ""),
  )
  return match ? (match[1] ?? null) : null
}

/**
 * One `/status/sessions/history/all` row as a provider play, or null for a row that names no
 * item (Plex keeps history for items deleted since; those have nothing a queue could hold).
 */
export function playOfHistoryRow(
  row: PlexMetadata,
): ProviderPlay | null {
  const itemKey =
    row.ratingKey != null
      ? String(row.ratingKey)
      : ratingKeyOfPath(row.key)
  const viewedAt = Number(row.viewedAt)
  if (!itemKey || !Number.isFinite(viewedAt)) return null
  const parentKeys = [
    row.parentRatingKey != null
      ? String(row.parentRatingKey)
      : ratingKeyOfPath(row.parentKey),
    row.grandparentRatingKey != null
      ? String(row.grandparentRatingKey)
      : ratingKeyOfPath(row.grandparentKey),
  ].filter((key): key is string => Boolean(key))
  // `historyKey` is the row's own id. A row without one is keyed by what it records, which is
  // still one play: one account cannot finish one item twice in the same second.
  const id = row.historyKey
    ? String(row.historyKey)
    : `${String(row.accountID ?? "")}:${itemKey}:${viewedAt}`
  return { id, itemKey, parentKeys, viewedAt }
}

export function plexProvider({
  def = null,
  client = null,
  clientForServer,
  resolveProfileUser = profileUser,
}: PlexProviderOptions = {}): Provider {
  const plexClient: PlexClient = client || liveClient()

  return {
    id: def?.id || "plex",
    kind: "plex",
    label: def?.label || "Plex",

    /** Push, not pull: a card starts the show on a screen that is already on. */
    delivery: "push",

    /** Episodes — see kavita.js's `unit`. */
    unit: "episode",

    /**
     * THE ONLY provider that can play a SECTION of an item.
     *
     * A section is a seek plus a stop on a timeline this app can command, and Plex is the one
     * backend that hands one back: a companion `playMedia` takes an offset, and `transport`
     * can stop the item and advance the lineup. The other four are `delivery: 'pull'` — a URL
     * or an artifact goes out and control goes with it — so they offer no section control
     * rather than accepting one and playing the item in full
     * (decision `2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror`).
     *
     * `providers/config.ts PLAYS_SECTIONS` is the same fact keyed by kind, for the API paths
     * that must answer without a token.
     */
    hasSectionPlayback: true,

    /**
     * Libraries, for the queue editor's provider block.
     *
     * Only VIDEO libraries: membership is opt-in and every video library is eligible, but a
     * Music or Photos section can never hold something this app plays. Ids are stringified
     * because a block's `libraries` are provider-scoped strings — the number/string split
     * belongs to Plex's wire format, not to the block schema.
     */
    async libraries(): Promise<ProviderLibrary[]> {
      const secs = await plexSections()
      return (
        secs
          .filter((sec) => sec.video)
          // `title as string`: a Plex section's title is optional on the wire shape, while
          // ProviderLibrary declares `title: string`. Asserted rather than defaulted to '' —
          // a blank-titled library in the editor's picker is worse than the untyped status quo,
          // and this maps a LIVE `/library/sections` row, which always carries one.
          .map((sec) => ({
            id: String(sec.id),
            title: sec.title as string,
          }))
          .sort((left, right) =>
            left.title.localeCompare(right.title),
          )
      )
    },

    /**
     * Plex's per-profile identity is a managed-user token minted against plex.tv. The engine
     * above this line never sees it — it asks for a profile and gets items back.
     */
    profileToken: (userUuid: string | null) =>
      plexClient.accountToken(userUuid),

    /**
     * A CURATED QUEUE has no `profiles[]` and no binding fields — only `requires_profile`,
     * which is a display name. So `bindingFor()` hands back an empty binding, and an empty
     * binding meant two wrong things at once: `watch_count_accounts: null` fell through to
     * env `WATCH_COUNT_ACCOUNTS` (a UNION that starts at the admin), and `user_uuid: null`
     * read every episode's viewCount under the owner's token. A queue gated to "Older Kids"
     * therefore played from BOB's history — the thing decision 2026-07-16 reverted the
     * cross-account union for in the first place.
     *
     * The profile is joined to its Plex Home row here, on the Plex side of the seam, because
     * "a name -> an accountID" is a plex.tv fact. The owner resolves to `{id: 1, uuid: null}`,
     * so every pre-existing `requires_profile: sawtaytoes` queue keeps the admin token and
     * lands on `[1]` — the same account the env union already collapsed to on this server.
     *
     * A binding that already names an account is returned UNTOUCHED: a rotation channel's
     * profiles[] is explicit and authoritative, and this must never second-guess it.
     */
    async profileBinding(
      binding: EngineBinding,
      profileTitle: string | null,
    ): Promise<EngineBinding> {
      if (
        binding.user_uuid ||
        binding.account_id ||
        binding.watch_count_accounts
      )
        return binding
      const user = await resolveProfileUser(profileTitle)
      // No row (ungated, hand-typed, or plex.tv unreachable) => unchanged, i.e. the admin
      // fallback this has always had. A gate that names a profile Plex does not know is
      // already a scan that hangs at the picker, so it is not this function's failure to fix.
      if (!user) return binding
      return {
        ...binding,
        plex_user: user.name,
        account_id: user.id,
        user_uuid: user.uuid,
        // `[id]` and never a union: watched state is PER-PROFILE (decision 2026-07-16).
        watch_count_accounts:
          user.id != null ? [user.id] : null,
      }
    },

    /**
     * Plays these Plex Home profiles made, from the server's own history, since `sinceSec`
     * (decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles).
     *
     * A profile NAME becomes an accountID here, on the Plex side of the seam, through the same
     * join `profileBinding` uses — so the owner's username and a managed profile's title both
     * resolve, exactly as `requires_profile` does. Only the named accounts are read: an account
     * outside the Plex Home is never asked for, so its plays can never count.
     *
     * One bounded read per account (`viewedAt>=`), read with the admin token because only the
     * admin can read another account's history. A history row is Plex's own verdict that the
     * item was watched, so nothing here second-guesses completion.
     */
    async outsidePlays({
      profiles,
      sinceSec,
    }: {
      profiles: readonly string[]
      sinceSec: number
    }): Promise<OutsidePlaysResult> {
      const accounts = new Set<number>()
      const unknownProfiles: string[] = []
      for (const name of profiles) {
        const user = await resolveProfileUser(name)
        if (user?.id == null) unknownProfiles.push(name)
        else accounts.add(Number(user.id))
      }
      const reads = await Promise.all(
        [...accounts].map((accountId) =>
          select.historySince(
            plexClient,
            accountId,
            sinceSec,
          ),
        ),
      )
      const plays: ProviderPlay[] = []
      const seen = new Set<string>()
      for (const row of reads.flat()) {
        const play = playOfHistoryRow(row)
        // The filter is on the server too; this keeps a Plex that ignored it from counting
        // last season.
        if (!play || play.viewedAt < sinceSec) continue
        if (seen.has(play.id)) continue
        seen.add(play.id)
        plays.push(play)
      }
      return { plays, unknownProfiles }
    },

    /**
     * Resolved the way `resolve.collectionItems` resolves a `{collection: <name>}` entry — the
     * first of the queue's libraries that holds the name — so a play counts toward exactly the
     * members the queue would play. Read per COLLECTION and never per play: a play's own item
     * may be gone from Plex by now, and an episode carries none of its show's collections.
     */
    async collectionMembers({
      cfg,
      names,
    }: {
      cfg: RoutingSetCfg | Record<string, unknown>
      names: readonly string[]
    }): Promise<Map<string, ReadonlySet<string>>> {
      const sections = resolve.resolveSections(
        cfg as resolve.ResolveCfg,
      )
      const membersOf = async (name: string) => {
        for (const section of sections) {
          if (section == null) continue
          const key = await select.findCollection(
            plexClient,
            section,
            name,
            null,
          )
          if (!key) continue
          const children = await select.collectionChildren(
            plexClient,
            key,
            null,
          )
          return new Set(
            children.map((child) =>
              String(child.ratingKey),
            ),
          )
        }
        return new Set<string>()
      }
      return new Map(
        await Promise.all(
          names.map(
            async (name) =>
              [name, await membersOf(name)] as const,
          ),
        ),
      )
    },

    /**
     * The "Start from…" picker's list. Same answer `/show/:id/episodes` has always
     * given; living on the provider is what lets that route stop assuming Plex.
     */
    async listUnits(
      itemId: string,
      {
        uuid = null,
        isIncludingSpecialChoices = false,
      }: {
        uuid?: string | null
        isIncludingSpecialChoices?: boolean
      } = {},
    ): Promise<UnitList | null> {
      let scope = {}
      if (uuid) {
        try {
          scope = {
            token: await plexClient.accountToken(uuid),
            account: uuid,
          }
        } catch {
          scope = {}
        }
      }
      return showEpisodes(
        itemId,
        scope,
        isIncludingSpecialChoices,
      )
    },

    /**
     * Watched state for a set+profile. Only the curated-queue path consumes this directly;
     * the rotation path folds it into buckets().
     */
    progressState: ({
      cfg,
      binding,
    }: PlexBucketsContext): Promise<Set<string>> =>
      select.watchedForSet(plexClient, cfg, binding),

    /**
     * The ordered lineup for one set under one profile.
     *
     * Returns the resolver's own shape unchanged — { play, offset, last, done, unresolved,
     * revived, newlyDone } — because session.js's write-side bookkeeping (markDone /
     * clearDone / sweepCompleted against queues.yaml) is provider-NEUTRAL: it is about
     * entries in the shared recipe store being finished, not about Plex. Keeping it above
     * this seam is what lets Kavita reuse it verbatim.
     */
    async buckets({
      setName,
      cfg,
      binding,
      token,
      kind,
      lastMovieRk = null,
      only = null,
    }: PlexBucketsContext): Promise<BucketsResult> {
      if (cfg.source === "queue") {
        let entries = resolve.loadEntries(setName)
        let queueClient = plexClient
        const sharedClients = new Map<
          string,
          Promise<PlexClient | null>
        >()
        const clientForEntry: resolve.EntryClientResolver =
          async (entry) => {
            if (!entry.plexServer) return queueClient
            if (clientForServer)
              return clientForServer(entry.plexServer)
            let pending = sharedClients.get(
              entry.plexServer,
            )
            if (!pending) {
              pending = plexServerAccessForProfile(
                binding.user_uuid,
                entry.plexServer,
              )
                .then((access) =>
                  access ? plexServerClient(access) : null,
                )
                .catch(() => null)
              sharedClients.set(entry.plexServer, pending)
            }
            return pending
          }
        // "Play THIS one" (the grid's per-tile ▶). Narrowing the ENTRY LIST — rather than
        // adding a branch inside nextQueue — is what keeps this honest: the one entry still
        // goes through the same resolve/watched/batch machinery, so it gets the same next
        // unwatched episode, the same episodes-per-play count and the same resume offset it
        // would have got when the queue reached it on its own. A one-entry queue IS the
        // normal path with a shorter list.
        if (only) {
          entries = entries.filter(
            (entry) => entry.key === only,
          )
          if (!entries.length)
            return { play: [], unknownEntry: only }
        }
        if (cfg.reel)
          return resolve.buildReel(
            plexClient,
            setName,
            cfg,
            entries,
            token,
            60,
            clientForEntry,
          )
        // The watch history and the entries' own reads do not depend on each other, so Plex
        // answers both at once. Neither draws from the RNG.
        const [watched, prefetched] = await Promise.all([
          select.watchedForSet(plexClient, cfg, binding),
          queueMetadataClient(
            plexClient,
            entries,
            token,
            cfg,
          ),
        ])
        queueClient = prefetched
        // The rng is REQUIRED, not optional: a channel (kind: anime) plays its members in a
        // shuffled order, and nextQueue only shuffles when handed one. Python defaulted it to
        // the `random` module; this call site did not, so every channel quietly played in
        // queues.yaml file order from the Python retirement until this fix.
        // The lead gate is BOUND here, not imported by the engine: it reads the book of
        // record, and it WRITES there too — it settles a pending lead before it answers, on
        // every scan that asks it, preview or play. `engine/resolve.ts` holds no database
        // handle (see `resolve.LeadGate`).
        return resolve.nextQueue(
          queueClient,
          setName,
          cfg,
          entries,
          watched,
          token,
          defaultRng,
          (entryKey, windowMs, itemKeys) =>
            promote.canLeadAfterSettling(
              setName,
              entryKey,
              windowMs,
              itemKeys,
            ),
          (entryKey) =>
            queueEntryHistory.progressFor(
              setName,
              entryKey,
            ),
          clientForEntry,
        )
      }

      // Rotation channel. `behavior` is the newer knob and wins; `mode` is the legacy one.
      let mode: string
      if (cfg.behavior === "rewatch") mode = "rewatch"
      else if (cfg.behavior === "progress")
        mode = "episodic"
      else {
        // Legacy: a start payload's wire kind `movie` meant rewatch. Product kind is
        // picks|rules and cannot carry that; prefer cfg.mode, else treat legacy `movie`
        // (and only that) as rewatch for one release.
        mode =
          cfg.mode ||
          (kind === "movie" ? "rewatch" : "episodic")
      }

      if (mode === "rewatch") {
        const { counts, titles } =
          await select.rewatchCounts(
            plexClient,
            routing.rewatchSections(cfg),
            binding.movie_ratings,
            // `?? null`, not `|| null`: `token` is optional on the context and select.js's
            // signature is `string | null`. An absent token and a null token already meant the
            // same thing to every reader (the admin/default X-Plex-Token), so this normalizes
            // the ABSENCE without touching the empty-string case.
            binding.watch_count_accounts,
            token ?? null,
          )
        const excludes = new Set(
          (binding.movie_excludes || []).map(String),
        )
        const rewatchWeights =
          await rotation.mergeManualMoviesIntoRewatch(
            plexClient,
            cfg,
            binding,
            counts,
            titles,
            excludes,
            cfg.weights || {},
          )
        // A rewatch pool used to `return { play: [item] }` — exactly one film, forever, and the
        // one kind of set whose length was not merely un-configurable but hardcoded. It now
        // draws its playback length like everything else (owner, 2026-08-17: "Movies are gonna
        // be 1 based on _my_ configuration today, but we _should_ be able to change that").
        //
        // Drawn one at a time rather than by weighting once and taking N: `pickRewatch` is a
        // weighted RANDOM draw, so a second call could return the film already drawn. Each pick
        // joins the exclusion set so the sitting never repeats itself — a COPY of it, because
        // the binding's own `movie_excludes` is the owner's config and not scratch space.
        const drawn = new Set(excludes)
        const want = initialQueueSize(playbackLength(cfg))
        const play: PlexPlayItem[] = []

        for (
          let iteration = 0;
          iteration < want;
          iteration += 1
        ) {
          // The exclusion of the previously-played film is SESSION state, threaded in by the
          // caller — a provider is stateless across starts and must not hold it.
          const pick = pickRewatch(
            counts,
            titles,
            drawn,
            lastMovieRk,
            rewatchWeights,
          )

          // The pool ran out of films it has not already drawn. A real terminator, not an
          // error: a sitting can come up shorter than its length asked for.
          if (!pick) break

          drawn.add(String(pick.ratingKey))
          // `PlexPlayItem.title` is `string | undefined`, but this branch has ALWAYS emitted an
          // explicit `title: null` for a pick whose title did not resolve, and that null crosses
          // to MQTT. Asserted rather than switched to `undefined`, which JSON.stringify would
          // drop from the payload — a wire change, not a typing one. (Reported.)
          play.push({
            ratingKey: pick.ratingKey,
            title: pick.title,
          } as PlexPlayItem)
        }

        return { play, isRewatch: true }
      }

      // What goes in the queue UP FRONT — one window at most. An infinite lineup cannot be
      // queued at all (a playQueue is fixed once created) and a long finite one should not be,
      // because every item is a Plex round trip on a card someone just tapped. Top-up carries
      // the rest, and derives itself from this same number.
      const queue = await rotation.buildRotation(
        plexClient,
        cfg,
        binding,
        initialQueueSize(playbackLength(cfg)),
        defaultRng,
      )
      return { play: queue }
    },

    /**
     * Plex's runtime artifact is a playQueue.
     *
     * NOTE, honestly: playback.js fuses playQueue creation and the push into one call
     * (playRatingKeys -> createPlayQueue -> playMedia), and driver.driveToPlaying wraps that
     * again with the profile FSM. Splitting them for real means reordering production
     * playback code, which is exactly the behaviour change this rewrap must not make. So
     * materialize() returns a DESCRIPTOR and handoff() performs the fused drive. The seam is
     * media-neutral at the interface, which is what Kavita needs; making it literal inside
     * playback.js is follow-up work, not a prerequisite.
     */
    materialize(
      items: PlexPlayItem[],
      {
        offset = 0,
        setName = null,
        binding = null,
      }: {
        offset?: number
        setName?: string | null
        binding?: EngineBinding | null
      } = {},
    ): PlexArtifact {
      return {
        provider: this.id,
        kind: "plex",
        items,
        ratingKeys: items.map((it) => String(it.ratingKey)),
        offset,
        setName,
        // The account this lineup was SELECTED as must also be the account it is PLAYED as —
        // carry the resolved binding's uuid on the artifact rather than letting playback
        // re-derive it from the set (which only knows the default binding).
        userUuid: binding?.user_uuid || null,
        accountId: binding?.account_id ?? null,
      }
    },

    /** Push the playQueue at the Shield. Returns the playback result session.js publishes. */
    async handoff(
      artifact: PlexArtifact,
      {
        isFsmUsed = false,
        requiredProfile = null,
        device = null,
        cancel = null,
        setLabel = null,
      }: HandoffOptions = {},
    ): Promise<PushResult> {
      if (isFsmUsed) {
        return driver.driveToPlaying({
          items: artifact.items,
          ratingKeys: artifact.ratingKeys,
          requiredProfile,
          offset: artifact.offset,
          device,
          setName: artifact.setName,
          cancel,
          setLabel,
          userUuid: artifact.userUuid,
          accountId: artifact.accountId,
        })
      }
      return playback.playRatingKeys(artifact.items, {
        setName: artifact.setName,
        device,
        offset: artifact.offset,
        userUuid: artifact.userUuid,
      })
    },
  }
}
