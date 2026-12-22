import { Hono } from "hono"
import * as cache from "../cache.js"
import * as plex from "../plex.js"
import {
  plexServerAccessForProfile,
  plexServerEpisodes,
  plexServerSearch,
  plexServerThumb,
  plexSourcesForProfile,
} from "../plexSources.js"
import * as providerBlocks from "../providers/blocks.js"
import {
  coverUrl,
  providerFor,
} from "../providers/index.js"
import {
  parseSearchQuery,
  rankByYear,
} from "../searchQuery.js"
import * as sets from "../sets.js"
import { binaryResponse } from "./binaryResponse.js"

/** The member ORDER as one comparable string — the only field a Plex re-order moves. */
const memberOrder = (
  children: readonly plex.CollectionChild[] | null,
): string =>
  (children || []).map((ch) => ch.ratingKey).join(",")

/**
 * The read-only Plex-facing lookups: search, the profile/rating facets, the "Start from…"
 * pickers, and the two binary proxies that keep the Plex token server-side.
 */
export function plexMetadataRoutes(): Hono {
  const app = new Hono()

  const profileUser = async (
    profile: string | null | undefined,
  ) => {
    const users = await plex.homeUsers()
    if (!users.length) return null
    const wanted = String(profile || "").trim()
    return wanted
      ? users.find(
          (user) =>
            (user.admin ? user.username : user.name) ===
            wanted,
        ) || null
      : users.find((user) => user.admin) || null
  }

  // Server grants belong to the selected Plex account. Resolve a profile against the
  // Home roster before switching so a caller cannot supply an arbitrary user UUID.
  app.get("/plex-sources", async (context) => {
    const profile = (
      context.req.query("profile") || ""
    ).trim()
    try {
      const user = await profileUser(profile)
      if (!user)
        return context.json(
          { error: "Unknown Plex profile" },
          400,
        )
      const [sources, localServerId] = await Promise.all([
        plexSourcesForProfile(user.uuid),
        plex.machineIdentifier(),
      ])
      if (!localServerId)
        return context.json(
          { error: "Plex server identity is unavailable" },
          503,
        )
      return context.json({
        profile: user.admin
          ? user.username || user.name
          : user.name,
        sources: sources.map((source) => ({
          ...source,
          local: source.id === localServerId,
        })),
      })
    } catch (error) {
      return context.json(
        {
          error:
            error instanceof Error
              ? error.message
              : String(error),
        },
        503,
      )
    }
  })

  // --- search ------------------------------------------------------------------ //
  // With ?set= : scoped to that set's sections (the in-queue add box).
  // Without    : the Home header's add-to-ANY-queue search — spans every section any set
  //              draws from, deduped; each result carries its sectionId so the UI can
  //              offer only the queues whose libraries include it.
  // `?collections=1` also returns Plex Collections (type=18) in the same sections, tagged
  // {type:'collection', ratingKey, title, sectionId, childCount}. Movie/show results carry
  // type:'movie'|'show'. Default (no flag) is unchanged — items only.
  // `?scope=all` searches EVERY video library, ignoring the set's own sections — the member
  // picker uses it because a curated member is a manual INCLUDE, not bound to the channel's
  // pool libraries (e.g. adding an Anime show to a Shows-only channel).
  //
  // `?profile=<Plex Home profile>` searches the home server AS that profile, so a caller that
  // will play the hit as it (a title start) never offers one it may not see. A profile Plex does
  // not know, or gives no token for, is an error: the admin's answer would show what the
  // profile's library limits hide. Collections are left out: their cached listing is the admin's.
  // `set` and `plex_server` beside it are refused, because each of them already searches as
  // somebody: the queue's own profile, or its provider's account.
  //
  // A trailing `(YYYY)` is split off before matching and used to RANK the hits, never to
  // filter them — see searchQuery.ts. `Title (Year)` is this app's own entry format, so the
  // box has to accept the string the tiles print.
  app.get("/search", async (context) => {
    const setId = context.req.query("set") ?? ""
    const raw = (context.req.query("q") ?? "").trim()
    const { text: query, year } = parseSearchQuery(raw)
    const isIncludingCollections =
      context.req.query("collections") === "1" ||
      context.req.query("collections") === "true"
    const isSearchingAllLibraries =
      context.req.query("scope") === "all"
    const plexServer = (
      context.req.query("plex_server") || ""
    ).trim()
    const remoteSection = (
      context.req.query("section") || ""
    ).trim()
    const asProfile = (
      context.req.query("profile") || ""
    ).trim()
    if (asProfile && (setId || plexServer))
      return context.json(
        {
          error:
            "Search as a profile, or within a queue or a server, but not both",
        },
        400,
      )
    let scopedSet: Awaited<ReturnType<typeof sets.getSet>> =
      null
    if (!query) return context.json({ results: [] })
    try {
      // A PULL set searches ITS provider, not Plex. Routed here rather than at the four call
      // sites so every existing caller (queue add, channel members, channel filters) gets
      // provider-correct results without knowing providers exist — searching Plex for a Kavita
      // queue is what made "dungeon port" return nothing while the series sat in Webtoons.
      if (setId) {
        const set = await sets.getSet(setId)
        if (!set)
          return context.json({ error: "unknown set" }, 400)
        scopedSet = set
        if (set.delivery === "pull") {
          // Spread, not `s`: see the note in providers/launcher.ts — `BlockSourceCfg`'s index
          // signature is satisfied by an anonymous object type but never by an interface.
          const block = providerBlocks.resolveSingle({
            ...set,
          })
          const provider = providerFor(block.provider)
          if (typeof provider.search !== "function")
            return context.json({ results: [] })
          // Scoped to the queue's own libraries unless the caller explicitly asked to see
          // everything (the members picker's `scope=all`).
          const libraries = isSearchingAllLibraries
            ? []
            : block.libraries
          const found = await provider.search(query, {
            libraries,
          })
          return context.json({
            results: found.map((searchHit) => ({
              // `ratingKey` is the shape every caller already stores and renders; here it
              // carries the provider's own item id, which is unambiguous because a queue draws
              // from exactly one provider.
              ratingKey: searchHit.id,
              title: searchHit.title,
              type: "show",
              librarySectionTitle: searchHit.libraryTitle,
              librarySectionID: searchHit.libraryId,
              // The dropdown's artwork. It must be sent, not derived: the frontend's only other
              // move is /api/thumb/<id>, which is PLEX's proxy and answers 502 for a Kavita
              // seriesId — the broken-image row the owner hit on 2026-08-15.
              cover: coverUrl(block.provider, searchHit.id),
            })),
          })
        }
        if (plexServer) {
          const user = await profileUser(
            set.requires_profile,
          )
          if (!user)
            return context.json(
              { error: "The queue profile is unavailable" },
              503,
            )
          const access = await plexServerAccessForProfile(
            user.uuid,
            plexServer,
          )
          if (!access)
            return context.json(
              {
                error:
                  "This profile cannot reach that Plex server",
              },
              403,
            )
          if (
            remoteSection &&
            !access.libraries.some(
              (library) => library.id === remoteSection,
            )
          ) {
            return context.json(
              {
                error:
                  "That Plex library is not available to this profile",
              },
              403,
            )
          }
          const selected = isSearchingAllLibraries
            ? []
            : (set.shared_libraries?.[plexServer] ?? [])
          if (
            remoteSection &&
            selected.length &&
            !selected.includes(remoteSection)
          ) {
            return context.json(
              {
                error:
                  "That Plex library is not selected for this queue",
              },
              403,
            )
          }
          const allowed = selected.filter((id) =>
            access.libraries.some(
              (library) => library.id === id,
            ),
          )
          if (
            !remoteSection &&
            selected.length &&
            !allowed.length
          )
            return context.json({ results: [] })
          const found = rankByYear(
            await plexServerSearch(
              access,
              remoteSection ? [remoteSection] : allowed,
              query,
            ),
            year,
          )
          return context.json({
            results: found.map((hit) => ({
              ...hit,
              cover: hit.hasThumb
                ? `/api/shared-plex-thumb/${encodeURIComponent(setId)}` +
                  `/${encodeURIComponent(access.id)}/${encodeURIComponent(hit.ratingKey)}`
                : null,
            })),
          })
        }
      }

      // Every video library (movie + show). The `scope=all` answer, and also what an
      // UNSCOPED set falls back to below — no boxes checked means all of them
      // (decision `2026-08-17-no-libraries-checked-means-every-library`).
      const everyVideoSection = async (): Promise<
        number[]
      > => {
        let libs: Awaited<
          ReturnType<typeof plex.sections>
        > = []
        try {
          libs = await plex.sections()
        } catch {
          /* Plex down: empty search */
        }
        return libs
          .filter((library) => library.video)
          .map((library) => library.id)
      }

      const scope: plex.AccountScope = {}
      if (asProfile) {
        const user = await plex.profileUser(asProfile)
        const token = await plex.accountToken(user?.uuid)
        // Only the owner reads with the server's own token. Asked by the admin flag and not by
        // a missing uuid, which is also what an incomplete plex.tv row has.
        if (!user || !(user.admin || token))
          return context.json(
            { error: "That Plex profile is unavailable" },
            503,
          )
        if (!user.admin)
          Object.assign(scope, {
            token,
            account: user.uuid,
          })
      }

      let sections: number[]
      let collectionSections: number[]
      if (isSearchingAllLibraries) {
        // Regardless of any set's configured sections — so a manual include can come from a
        // library no channel's rule pool draws from.
        sections = await everyVideoSection()
        collectionSections = sections
      } else if (setId) {
        const set = await sets.getSet(setId)
        if (!set)
          return context.json({ error: "unknown set" }, 400)
        // Every section the set draws from: a rotation channel's members can be shorts/movies
        // out of its item_sections, not just shows (queue sets have item_sections: [] — no change).
        // A set that names NONE searches every video library rather than nothing, which is
        // what its empty checkbox group told the owner it would do.
        const named = [
          ...new Set([
            ...set.sections,
            ...set.item_sections,
          ]),
        ]
        sections = named.length
          ? named
          : await everyVideoSection()
        // Collections can live in either the show sections OR the item (shorts/movie) sections.
        collectionSections = sections
      } else {
        const reg = await sets.getRegistry()
        const named = [
          ...new Set(
            reg.sets.flatMap((set) => [
              ...set.sections,
              ...set.item_sections,
            ]),
          ),
        ]
        sections = named.length
          ? named
          : await everyVideoSection()
        collectionSections = sections
      }
      // An unchanged queue searches only the home server. Checked shared libraries join
      // its default Add search; choosing a Server above still searches that server alone.
      const sharedSearch = async () => {
        if (!scopedSet || isSearchingAllLibraries) return []
        const scopes = Object.entries(
          scopedSet.shared_libraries || {},
        )
        if (!scopes.length) return []
        let user: Awaited<ReturnType<typeof profileUser>>
        try {
          user = await profileUser(
            scopedSet.requires_profile,
          )
        } catch {
          return []
        }
        if (!user) return []
        return Promise.all(
          scopes.map(async ([serverId, chosen]) => {
            try {
              const access =
                await plexServerAccessForProfile(
                  user.uuid,
                  serverId,
                )
              if (!access) return []
              const allowed = chosen.filter((id) =>
                access.libraries.some(
                  (library) => library.id === id,
                ),
              )
              if (!allowed.length) return []
              return rankByYear(
                await plexServerSearch(
                  access,
                  allowed,
                  query,
                ),
                year,
              ).map((hit) => ({
                ...hit,
                cover: hit.hasThumb
                  ? `/api/shared-plex-thumb/${encodeURIComponent(setId)}` +
                    `/${encodeURIComponent(access.id)}/${encodeURIComponent(hit.ratingKey)}`
                  : null,
              }))
            } catch {
              // An unavailable shared server must not hide home-server results.
              return []
            }
          }),
        )
      }
      const [localHits, sharedGroups] = await Promise.all([
        plex.search(sections, query, scope),
        sharedSearch(),
      ])
      const localResults = rankByYear(localHits, year)
      // All three hit shapes keep their distinct item identities on the wire.
      const results: (
        | Awaited<ReturnType<typeof plex.search>>[number]
        | Awaited<
            ReturnType<typeof plex.collections>
          >[number]
        | (Awaited<
            ReturnType<typeof plexServerSearch>
          >[number] & { cover: string | null })
      )[] = []
      if (isIncludingCollections && !asProfile) {
        try {
          // Collections lead the list: typing a franchise name ("Mobile Suit Gundam") turns up
          // dozens of individual show/movie hits, and the frontend caps the dropdown — so a
          // collection appended AFTER the items was pushed past the cap and never shown. The
          // collection is usually the higher-level thing the user wants, so it goes first.
          // ALWAYS fresh. Everything else reads this listing through its cache, but a SEARCH is
          // somebody typing the name of a collection they may have made in Plex a minute ago,
          // and "it is not there" is indistinguishable from "it does not exist". A search is
          // one call and is not on the page-load path
          // (decision `2026-08-26-a-provider-read-is-cached-and-the-page-revalidates-after-it-paints`).
          results.push(
            ...(await plex.collections(
              collectionSections,
              query,
              { isFresh: true },
            )),
          )
        } catch {
          /* collections are additive — a Plex hiccup there never fails item search */
        }
      }
      // The dropdown shows only 30 rows. Alternate the source groups so local matches
      // cannot fill that window before a checked shared library gets a row.
      const groups = [localResults, ...sharedGroups]
      const longest = Math.max(
        0,
        ...groups.map((group) => group.length),
      )
      for (
        let iteration = 0;
        iteration < longest;
        iteration++
      ) {
        for (const group of groups) {
          const hit = group[iteration]
          if (hit) results.push(hit)
        }
      }
      return context.json({ results })
    } catch (error) {
      return context.json({ error: String(error) }, 500)
    }
  })

  // --- Plex Home users (the channel form's profile dropdown) -------------------- //
  // Lists the account's Plex Home users so the dynamic-channel form offers a dropdown that
  // fills plex_user/account_id/user_uuid, instead of three hand-typed fields (workstream #1,
  // Bob: "Gimme a dropdown"). Best-effort: an empty list means the form falls back to the
  // manual advanced inputs (so a plex.tv hiccup never blocks channel authoring).
  app.get("/profiles", async (context) => {
    try {
      return context.json({
        profiles: await plex.homeUsers(),
      })
    } catch (error) {
      return context.json({ error: String(error) }, 500)
    }
  })

  // --- content ratings (per-account facet) ------------------------------------- //
  // The contentRating values actually available to a set's ACCOUNT across all video
  // libraries (a managed user sees only its allowed content; admin sees all). An explicit
  // sections query can narrow the lookup, but the default is the account-wide vocabulary.
  // Feeds the rating checkboxes so each channel offers only the ratings its account can pick.
  // Falls back to a small static list when Plex/plex.tv is unreachable.
  app.get("/ratings", async (context) => {
    const setId = context.req.query("set") ?? ""
    const uuidQ = (context.req.query("uuid") ?? "").trim()
    const sectionsQ = (
      context.req.query("sections") ?? ""
    ).trim()
    try {
      let sections: number[] = []
      let token = null
      if (setId) {
        const set = await sets.getSet(setId)
        if (!set)
          return context.json({ error: "unknown set" }, 400)
        if (set.user_uuid) {
          try {
            token = await plex.accountToken(set.user_uuid)
          } catch {
            token = null // managed-token mint failed → admin token / static fallback
          }
        }
      } else if (uuidQ) {
        try {
          token = await plex.accountToken(uuidQ)
        } catch {
          token = null
        }
      }
      if (sectionsQ) {
        sections = [
          ...new Set(
            sectionsQ
              .split(",")
              .map((sectionId) => parseInt(sectionId, 10))
              .filter(
                (sectionId) => !Number.isNaN(sectionId),
              ),
          ),
        ]
      }
      // No sections means every video library. This is also the default for a rules queue:
      // its library checkboxes control the queue contents, not the profile's rating list.
      if (!sections.length) {
        try {
          sections = (await plex.sections())
            .filter((section) => section.video)
            .map((section) => section.id)
        } catch {
          /* Plex down: the static fallback below still answers */
        }
      }
      let ratings: string[] = []
      try {
        ratings = await plex.contentRatings(sections, token)
      } catch {
        ratings = []
      }
      if (!ratings.length) ratings = STATIC_RATINGS
      return context.json({ ratings })
    } catch (error) {
      return context.json({ error: String(error) }, 500)
    }
  })

  // --- the "Start from…" editor's pickers -------------------------------------- //
  // A series' playable episodes grouped by season, and a collection's members in play order.
  // Both are read-only lookups the start modal fills its dropdowns from, so a start point is
  // PICKED (season + real episode title) instead of typed blind into a tiny number box.

  /**
   * WHOSE watched marks these pickers show, resolved from the request in one place because
   * both routes need the same answer and got it wrong in the same way.
   *
   * `?uuid=` wins — a rotation channel's member grid already knows the active binding's
   * user_uuid and passes it. A CURATED QUEUE has no binding to read one from, so the profile
   * comes from the set's `requires_profile` instead (decision
   * 2026-08-16-a-curated-queue-plays-as-the-profile-it-is-gated-to). Deriving it server-side
   * rather than teaching the grid to send a uuid keeps one definition of who a queue plays as.
   *
   * Empty for an ungated set, for the owner, and for a mint failure — all three mean "read as
   * admin", which is what these routes have always done.
   */
  async function pickerScope(context: {
    req: { query(k: string): string | undefined }
  }): Promise<{
    scope: plex.AccountScope
    uuid: string | null
  }> {
    const uuidQ = (context.req.query("uuid") ?? "").trim()
    if (uuidQ) {
      try {
        return {
          scope: {
            token: await plex.accountToken(uuidQ),
            account: uuidQ,
          },
          uuid: uuidQ,
        }
      } catch {
        return { scope: {}, uuid: null } // a mint failure degrades to admin, never a 500
      }
    }
    const setId = (context.req.query("set") ?? "").trim()
    if (!setId) return { scope: {}, uuid: null }
    const set = await sets.getSet(setId)
    const scope = await plex.profileScope(
      set?.requires_profile ?? null,
    )
    return { scope, uuid: scope.account ?? null }
  }

  app.get("/show/:ratingKey/episodes", async (context) => {
    try {
      const setId = (context.req.query("set") ?? "").trim()
      const remoteServer = (
        context.req.query("plex_server") ?? ""
      ).trim()
      if (remoteServer) {
        if (!setId)
          return context.json(
            {
              error:
                "A queue is required for shared Plex items",
            },
            400,
          )
        const set = await sets.getSet(setId)
        if (set?.delivery !== "push")
          return context.json(
            { error: "unknown Plex queue" },
            400,
          )
        const user = await profileUser(set.requires_profile)
        if (!user)
          return context.json(
            { error: "The queue profile is unavailable" },
            503,
          )
        const access = await plexServerAccessForProfile(
          user.uuid,
          remoteServer,
        )
        if (!access)
          return context.json(
            {
              error:
                "This profile cannot reach that Plex server",
            },
            403,
          )
        const out = await plexServerEpisodes(
          access,
          context.req.param("ratingKey"),
          context.req.query("specials") === "choices",
        )
        return out
          ? context.json(out)
          : context.json({ error: "no episodes" }, 404)
      }
      // Resolved BEFORE the provider branch, so a Kavita/Plex set alike hands its provider the
      // profile the queue plays as rather than only an explicitly-passed one.
      const { scope, uuid } = await pickerScope(context)
      // A named set goes through ITS provider. Without this a Kavita series id is handed
      // to plex.showEpisodes, which cannot see it, and the picker says it could not
      // read the series from Plex — the live bug on Multi-mind Mayhem.
      if (setId) {
        const set = await sets.getSet(setId)
        if (set) {
          const block = providerBlocks.resolveSingle({
            ...set,
          })
          const provider = providerFor(block.provider)
          if (typeof provider.listUnits === "function") {
            const out = await provider.listUnits(
              context.req.param("ratingKey"),
              {
                uuid,
                isIncludingSpecialChoices:
                  context.req.query("specials") ===
                  "choices",
              },
            )
            if (!out)
              return context.json(
                { error: "no episodes" },
                404,
              )
            return context.json(out)
          }
        }
      }
      const out = await plex.showEpisodes(
        context.req.param("ratingKey"),
        scope,
        context.req.query("specials") === "choices",
      )
      if (!out)
        return context.json({ error: "no episodes" }, 404)
      return context.json(out)
    } catch (error) {
      return context.json({ error: String(error) }, 500)
    }
  })

  /**
   * A collection's members, in the collection's own order.
   *
   * `?fresh=1` re-reads them from Plex and rewrites the cache row. The "What plays" panel
   * asks for the cached copy first and then for this, so the list paints at once and
   * CORRECTS itself a moment later — the owner asked for that shape over a blocking live
   * read, so the panel never sits empty waiting on Plex
   * (decision `2026-08-26-a-collection-re-order-is-invisible-so-the-panel-re-reads`).
   *
   * Why the panel and not a shorter TTL: a re-order changes no timestamp Plex reports, so no
   * validator and no clock can see one. Opening the panel is the moment the answer has to be
   * right, and it is a single container read.
   *
   * A CHANGED order also bumps the cache generation, so the grid behind the panel re-reads
   * too. Its tile names the next member by position — that is the field a re-order moves, and
   * leaving it stale is the bug reported on 2026-08-26 in a different place.
   */
  app.get(
    "/collection/:ratingKey/children",
    async (context) => {
      try {
        // Every progress field on a member row is the querying account's: a movie's `watched`,
        // and the "154/155 watched" a show member prints in the series picker.
        const { scope } = await pickerScope(context)
        const rk = context.req.param("ratingKey")
        const isFresh = ["1", "true", "yes"].includes(
          (context.req.query("fresh") ?? "").toLowerCase(),
        )
        // Read BEFORE the drop, so the comparison below is against what the grid is painting.
        const stale = isFresh
          ? await cache.getCollectionChildren<
              plex.CollectionChild[]
            >(rk, null, scope.account ?? "")
          : null
        if (isFresh) await cache.dropCollectionChildren(rk)
        const children = await plex.collectionChildren(
          rk,
          scope,
        )
        if (!children)
          return context.json(
            { error: "no collection" },
            404,
          )
        const isChanged =
          Boolean(stale) &&
          memberOrder(stale) !== memberOrder(children)
        if (isChanged) await cache.bumpGeneration()
        return context.json({ children, isChanged })
      } catch (error) {
        return context.json({ error: String(error) }, 500)
      }
    },
  )

  // Minimal metadata for one ratingKey — the blocklist chips need display titles.
  app.get("/item/:ratingKey", async (context) => {
    try {
      const md = await plex.resolveValue([], {
        ratingKey: context.req.param("ratingKey"),
      })
      if (!md)
        return context.json({ error: "not found" }, 404)
      return context.json(md)
    } catch (error) {
      return context.json({ error: String(error) }, 500)
    }
  })

  // Poster proxy — the Plex token stays server-side, never handed to the browser.
  app.get("/thumb/:ratingKey", async (context) => {
    try {
      const thumb = await plex.thumb(
        context.req.param("ratingKey"),
      )
      if (!thumb) return context.body(null, 404)
      return binaryResponse({
        buffer: thumb.buffer,
        cacheControl: "public, max-age=86400",
        contentType: thumb.contentType,
      })
    } catch {
      return context.body(null, 502)
    }
  })

  app.get(
    "/shared-plex-thumb/:setId/:serverId/:ratingKey",
    async (context) => {
      try {
        const set = await sets.getSet(
          context.req.param("setId"),
        )
        if (!set) return context.body(null, 404)
        const user = await profileUser(set.requires_profile)
        if (!user) return context.body(null, 403)
        const access = await plexServerAccessForProfile(
          user.uuid,
          context.req.param("serverId"),
        )
        if (!access) return context.body(null, 403)
        const thumb = await plexServerThumb(
          access,
          context.req.param("ratingKey"),
        )
        if (!thumb) return context.body(null, 404)
        return binaryResponse({
          buffer: thumb.buffer,
          cacheControl: "private, max-age=86400",
          contentType: thumb.contentType,
        })
      } catch {
        return context.body(null, 502)
      }
    },
  )

  return app
}

const STATIC_RATINGS = [
  "TV-Y",
  "TV-Y7",
  "TV-Y7-FV",
  "TV-G",
  "G",
  "TV-PG",
  "PG",
  "PG-13",
  "TV-14",
  "R",
  "TV-MA",
  "NC-17",
]
