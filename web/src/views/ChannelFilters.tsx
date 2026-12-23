import { Button } from "@charcuterie/ui"
import {
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react"

import { CheckboxGroup } from "../components/CheckboxGroup"
import { EditionBadge } from "../components/EditionBadge"
import { Poster } from "../components/Poster"
import { SearchDropdown } from "../components/SearchDropdown"
import { api } from "../lib/api"
import {
  activeBinding,
  cachedRatings,
  fetchRatings,
  librariesToSave,
  libSelection,
} from "../lib/channels"
import type { RegistrySet, SearchHit } from "../lib/types"
import {
  fetchAll,
  setState,
  setStatus,
  useStore,
} from "../state/store"
import { BlocklistRow } from "./BlocklistRow"
import { patchActiveBinding } from "./ChannelPool"
import { ExcludeRow } from "./ExcludeRow"

/**
 * The channel filter panel. Libraries + audio are CHANNEL-level; the ratings and
 * the rewatch excludes live on the ACTIVE BINDING (per channel × profile), so
 * switching the Profile picker switches which values you are editing.
 *
 * The blocklist and the rewatch excludes are behavior-specific — `.showsonly` and
 * `.moviesonly` are toggled by a body class rather than by unmounting, because the
 * e2e suites read their computed `display`.
 *
 * A currently-checked rating always renders even if Plex stops listing it (the
 * options are a union): a Save must never silently drop a value just because the
 * facet list shrank.
 */
export function ChannelFilters({
  channel,
  currentProfile,
  isMovies,
  onChanged,
}: {
  channel: RegistrySet
  currentProfile: string | null
  isMovies: boolean
  onChanged: () => void
}) {
  const { reg } = useStore()
  const binding = activeBinding(channel, currentProfile)

  const stored = useMemo(
    () =>
      (isMovies
        ? binding.movie_ratings
        : binding.allowed_ratings) || [],
    [binding, isMovies],
  )

  const profileKey = channel.has_explicit_profiles
    ? `${channel.id}::${binding.plex_user || ""}`
    : channel.id

  const libraries = libSelection(channel)
  const audioLanguage = channel.audio_language || ""

  /**
   * What the queue has SAVED, as one string, and the identity of every box below. The page gets a
   * new `channel` object from each background refresh, and most of them change nothing here, so
   * the object must not reset the form: a box that was checked and not yet saved stayed checked on
   * screen, and Save sent the value from before.
   */
  const savedKey = JSON.stringify([
    profileKey,
    stored,
    libraries,
    audioLanguage,
  ])

  // Render the ratings checkboxes SYNCHRONOUSLY from the cache/fallback so they
  // exist immediately, then upgrade to the per-account list from Plex when it
  // arrives — the checked set is the same either way.
  const [known, setKnown] = useState<string[]>(() =>
    cachedRatings(profileKey),
  )
  const [seededKey, setSeededKey] = useState(savedKey)
  const [ratings, setRatings] = useState<string[]>(stored)
  const [audio, setAudio] = useState(audioLanguage)
  const [showSections, setShowSections] = useState(
    libraries.show,
  )
  const [itemSections, setItemSections] = useState(
    libraries.item,
  )

  // While rendering and not in an effect. A box reads `isChecked` once, when it is first drawn, so
  // the values must be there before it is.
  if (seededKey !== savedKey) {
    setSeededKey(savedKey)
    setRatings(stored)
    setAudio(audioLanguage)
    setShowSections(libraries.show)
    setItemSections(libraries.item)
  }

  // Ask again when the channel row or the profile key changes. `binding` is read when it does.
  const loadKnownRatings = useEffectEvent(
    (forChannel: RegistrySet, forProfileKey: string) => {
      setKnown(cachedRatings(forProfileKey))

      let isStale = false

      void fetchRatings(forChannel, binding).then(
        (found) => {
          if (!isStale) setKnown(found)
        },
      )

      return () => {
        isStale = true
      }
    },
  )

  useEffect(
    () => loadKnownRatings(channel, profileKey),
    [channel, profileKey],
  )

  const ratingOptions = [
    ...new Set([...known, ...stored, ...ratings]),
  ].map((rating) => ({
    label: rating,
    value: rating,
  }))

  const showLibs = (reg?.libraries ?? []).filter(
    (library) => library.video && library.type === "show",
  )
  // Both groups are Plex movie-type sections feeding the same `item_sections` —
  // split in the UI the way Plex does: real Movie libraries vs "Other Videos".
  const movieLibs = (reg?.libraries ?? []).filter(
    (library) =>
      library.video &&
      library.type === "movie" &&
      !library.other,
  )
  const otherLibs = (reg?.libraries ?? []).filter(
    (library) =>
      library.video &&
      library.type === "movie" &&
      library.other,
  )

  const resync = async () => {
    const [data, nextReg] = await fetchAll()

    setState({ data, reg: nextReg })
    onChanged()
  }

  const chosenLibraries = librariesToSave(
    { item: itemSections, show: showSections },
    reg?.libraries ?? [],
    channel,
  )

  const onSave = async () => {
    if (!ratings.length) {
      setStatus("Pick at least one rating", "err")

      return
    }

    // Libraries are optional: none ticked pools from every video library
    // (decision `2026-08-17-no-libraries-checked-means-every-library`). Ratings are NOT —
    // an empty rating list is a real cap of nothing, not "any rating".

    setStatus("Saving filters…")

    try {
      // Libraries drive BOTH behaviors now (a rewatch channel pools from the ones
      // it names), so only the rating key differs: a rewatch channel caps films, a
      // progress one shows.
      await patchActiveBinding(
        channel,
        currentProfile,
        isMovies
          ? { movie_ratings: ratings }
          : { allowed_ratings: ratings },
        {
          audio_language: audio.trim(),
          ...chosenLibraries,
        },
      )
      await resync()
      setStatus("Filters saved", "ok")
    } catch (error) {
      setStatus(
        `Save failed: ${(error as Error).message}`,
        "err",
      )
    }
  }

  const excludes = binding.movie_excludes || []

  return (
    <aside id="chfilters">
      <h2>Eligibility filters</h2>

      {/* F5: the 7 fieldsets scroll inside here; `#ch-save` stays OUTSIDE as the aside's
          pinned footer, always on screen. Every fieldset id and `.showsonly` is untouched,
          so rules-page-test / verify-pr4-cutover keep passing. */}
      <div className="chfilters-scroll">
        <fieldset>
          <legend>Allowed ratings</legend>
          <CheckboxGroup
            checked={ratings}
            id="ch-ratings"
            onToggle={(rating, isChecked) =>
              setRatings((prev) =>
                isChecked
                  ? [...prev, rating]
                  : prev.filter(
                      (existing) => existing !== rating,
                    ),
              )
            }
            options={ratingOptions}
            seedKey={savedKey}
          />
        </fieldset>

        <fieldset>
          <legend>Show libraries</legend>
          <CheckboxGroup
            checked={showSections}
            id="ch-showlibs"
            onToggle={(sectionId, isChecked) =>
              setShowSections((prev) =>
                isChecked
                  ? [...prev, sectionId]
                  : prev.filter(
                      (existing) => existing !== sectionId,
                    ),
              )
            }
            options={showLibs.map((showLibrary) => ({
              label: showLibrary.title,
              value: showLibrary.id,
            }))}
            seedKey={savedKey}
          />
          {/* On a rewatch channel a show library means its FILMS: entries scanned as a
            single-episode series (that is how anime movies land in Plex).
            (decision 2026-07-29-rewatch-pool-follows-the-channels-own-libraries) */}
          <p className="moviesonly hint">
            Films only — one-episode entries (anime movies).
          </p>
        </fieldset>

        <fieldset>
          <legend>Movie libraries</legend>
          <CheckboxGroup
            checked={itemSections}
            id="ch-movielibs"
            onToggle={(sectionId, isChecked) =>
              setItemSections((prev) =>
                isChecked
                  ? [...prev, sectionId]
                  : prev.filter(
                      (existing) => existing !== sectionId,
                    ),
              )
            }
            options={movieLibs.map((movieLibrary) => ({
              label: movieLibrary.title,
              value: movieLibrary.id,
            }))}
            seedKey={savedKey}
          />
        </fieldset>

        <fieldset
          hidden={!otherLibs.length}
          id="ch-otherbox"
        >
          <legend>Other videos</legend>
          <CheckboxGroup
            checked={itemSections}
            id="ch-otherlibs"
            onToggle={(sectionId, isChecked) =>
              setItemSections((prev) =>
                isChecked
                  ? [...prev, sectionId]
                  : prev.filter(
                      (existing) => existing !== sectionId,
                    ),
              )
            }
            options={otherLibs.map((otherLibrary) => ({
              label: otherLibrary.title,
              value: otherLibrary.id,
            }))}
            seedKey={savedKey}
          />
        </fieldset>

        {/* The three library groups are ONE scope, and it is optional (decision
            `2026-08-17-no-libraries-checked-means-every-library`).

            `hint`, not `subhint`. `.subhint` is only ever written `#startmodal .subhint`
            / `#setmodal .subhint` / `#dynmodal .subhint`, and this panel is none of them,
            so the paragraph rendered at body size and full contrast — the same borrowed-
            class defect the Pending tile had. There is no Charcuterie component for a
            standing hint that belongs to SEVERAL sibling control groups rather than to
            one: `Field`/`FieldGroup` are the only slots for it and both attach to exactly
            one group, and `FieldGroup` renders a `<fieldset>`, which `#chfilters fieldset`
            paints as a bordered box — so adopting it here would draw a fourth box around
            the three library boxes. `.hint` is this panel's OWN hint class, correctly
            scoped for it (`#chfilters .hint`), and is what the sibling note under "Show
            libraries" already wears.
            (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`) */}
        <p className="hint" id="ch-alllibs">
          {!chosenLibraries.sections.length &&
          !chosenLibraries.item_sections.length
            ? "Every video library — check a box to narrow it."
            : "Uncheck every box to draw from all of them."}
        </p>

        <fieldset className="showsonly">
          <legend>Blocked</legend>
          <div className="add chmadd">
            <SearchDropdown<SearchHit>
              doSearch={async (query) => {
                // Scoped to THIS channel's libraries + collections — you exclude from
                // the channel's own pool, so there is no point offering titles it
                // never draws from.
                const { results } = await api<{
                  results: SearchHit[]
                }>(
                  "GET",
                  `/api/search?set=${channel.id}&q=${encodeURIComponent(query)}&collections=1`,
                )

                return results
              }}
              inputId="ch-blocksearch"
              listId="ch-blockresults"
              placeholder="Exclude a show or collection…"
              rowFor={(hit, _index, close) => {
                const isCollection =
                  hit.type === "collection"

                return {
                  content: (
                    <>
                      <Poster
                        cover={hit.cover}
                        fallback={
                          <span
                            aria-hidden="true"
                            className="noposter"
                          />
                        }
                        // A collection with no artwork of its own has nothing to ask for.
                        ratingKey={
                          isCollection && !hit.hasThumb
                            ? null
                            : hit.ratingKey
                        }
                      />
                      <span>
                        {hit.title}{" "}
                        {isCollection ? (
                          <>
                            <span className="collbadge">
                              Collection
                            </span>{" "}
                            <span className="y">{`${hit.childCount || 0} items`}</span>
                          </>
                        ) : (
                          <>
                            <span className="y">
                              {hit.year || ""}
                            </span>
                            {/* A movie library holds two editions of one film as two items
                                with the same title and year. Blocking is by ratingKey, so it
                                excludes exactly ONE of them — the row has to say which. */}
                            <EditionBadge hit={hit} />
                          </>
                        )}
                      </span>
                    </>
                  ),
                  pick: async () => {
                    close()

                    // A collection blocks by NAME (expanded at scan time, so the whole
                    // collection goes); a show/item blocks by ratingKey.
                    const value = isCollection
                      ? `Collection: ${hit.title}`
                      : String(hit.ratingKey)

                    if (
                      (channel.blocklist || []).includes(
                        value,
                      )
                    ) {
                      setStatus(
                        `Already excluded — “${hit.title}”`,
                        "ok",
                      )

                      return
                    }

                    setStatus(`Excluding ${hit.title}…`)

                    try {
                      await api(
                        "PATCH",
                        `/api/sets/${channel.id}`,
                        {
                          blocklist: [
                            ...(channel.blocklist || []),
                            value,
                          ],
                        },
                      )
                      await resync()
                      setStatus(
                        `Excluded “${hit.title}”`,
                        "ok",
                      )
                    } catch (error) {
                      setStatus(
                        "Exclude failed: " +
                          (error as Error).message,
                        "err",
                      )
                    }
                  },
                }
              }}
            />
          </div>
          <ul id="ch-block">
            {channel.blocklist.length === 0 ? (
              <li className="empty">Nothing blocked.</li>
            ) : (
              channel.blocklist.map((entry) => (
                <BlocklistRow
                  channel={channel}
                  entry={entry}
                  key={entry}
                  onChanged={resync}
                />
              ))
            )}
          </ul>
        </fieldset>

        <fieldset className="moviesonly">
          <legend>Excluded from rewatch</legend>
          <div className="add chmadd">
            <SearchDropdown<SearchHit>
              doSearch={async (query) => {
                // A rewatch exclusion addresses the playable MOVIE leaf. Limit this
                // picker to movie hits because a show-library search result names the
                // parent show, while the rewatch engine addresses its one episode.
                const { results } = await api<{
                  results: SearchHit[]
                }>(
                  "GET",
                  `/api/search?set=${channel.id}&q=${encodeURIComponent(query)}`,
                )

                return results.filter(
                  (hit) => hit.type === "movie",
                )
              }}
              inputId="ch-movieexclude-search"
              listId="ch-movieexclude-results"
              placeholder="Exclude a movie from rewatch…"
              rowFor={(hit, _index, close) => ({
                content: (
                  <>
                    <Poster
                      cover={hit.cover}
                      fallback={
                        <span
                          aria-hidden="true"
                          className="noposter"
                        />
                      }
                      ratingKey={hit.ratingKey}
                    />
                    <span>
                      {hit.title}{" "}
                      <span className="y">
                        {hit.year || ""}
                      </span>
                      <EditionBadge hit={hit} />
                    </span>
                  </>
                ),
                pick: async () => {
                  close()
                  const ratingKey = String(hit.ratingKey)

                  if (excludes.includes(ratingKey)) {
                    setStatus(
                      `Already excluded — “${hit.title}”`,
                      "ok",
                    )

                    return
                  }

                  setStatus(`Excluding ${hit.title}…`)

                  try {
                    await patchActiveBinding(
                      channel,
                      currentProfile,
                      {
                        movie_excludes: [
                          ...excludes,
                          ratingKey,
                        ],
                      },
                    )
                    await resync()
                    setStatus(
                      `Excluded “${hit.title}”`,
                      "ok",
                    )
                  } catch (error) {
                    setStatus(
                      `Exclude failed: ${(error as Error).message}`,
                      "err",
                    )
                  }
                },
              })}
            />
          </div>
          <ul id="ch-movieexcludes">
            {excludes.length === 0 ? (
              <li className="empty">Nothing excluded.</li>
            ) : (
              excludes.map((rk) => (
                <ExcludeRow
                  channel={channel}
                  currentProfile={currentProfile}
                  excludes={excludes}
                  key={rk}
                  onChanged={resync}
                  ratingKey={rk}
                />
              ))
            )}
          </ul>
        </fieldset>

        <fieldset>
          <legend>Audio language</legend>
          <input
            id="ch-audio"
            onChange={(event) =>
              setAudio(event.target.value)
            }
            placeholder="e.g. jpn, eng — blank = default"
            type="text"
            value={audio}
          />
        </fieldset>
      </div>

      {/* A Charcuterie `Button`. `#ch-save` painted a solid accent, full-width control by
          hand; that is `intent="accent"` plus `isFullWidth`. The id STAYS — the panel is a
          flex column with an inner scroller and `#ch-save` is its pinned footer
          (`flex: 0 0 auto; margin-top: 12px`), which is app layout and the reason the button
          is always on screen. */}
      <Button
        id="ch-save"
        intent="accent"
        isFullWidth
        onClick={() => void onSave()}
      >
        Save filters
      </Button>
    </aside>
  )
}
