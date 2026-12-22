import { mergeRefs, useFlipList } from "@charcuterie/logic"
import { BadgeButton } from "@charcuterie/ui"
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react"

import { TypeBadge } from "../components/badges"
import { CountPicker } from "../components/CountPicker"
import { EditionBadge } from "../components/EditionBadge"
import { EditionChip } from "../components/EditionChip"
import { WEIGHT_MAX } from "../components/EntrySettings"
import { Poster } from "../components/Poster"
import { PosterTile } from "../components/PosterTile"
import { SearchDropdown } from "../components/SearchDropdown"
import { Tip } from "../components/Tip"
import { api } from "../lib/api"
import { activeBinding } from "../lib/channels"
import { titleWithYear } from "../lib/mediaTitle"
import {
  entryTitle,
  type GroupedHit,
  groupHits,
  libraryTitle,
  poolSections,
} from "../lib/searchGroups"
import {
  byTitle,
  collectionOrderCount,
  isStartable,
  runtimeLabel,
  startLabel,
  tileFace,
} from "../lib/tileFace"
import type {
  ChannelMember,
  RegistrySet,
  SearchHit,
} from "../lib/types"
import {
  saveMembers,
  unsavedMembers,
  useSettledMemberSaves,
} from "../state/memberSaves"
import {
  type EntryActions,
  openStartModal,
  openTileMenu,
} from "../state/overlays"
import { getState, setStatus } from "../state/store"

/**
 * Explicit CURATED MEMBERS of a rotation channel.
 *
 * A member is a manual **include**: the mirror image of the blocklist's exclude, and
 * it plays ON TOP of the rule pool rather than replacing it — so one channel can be
 * "the whole Shows library, PLUS these hand-picked Anime shows".
 * (decision `2026-07-31-curated-members-are-additive-includes`)
 *
 * Consequences visible here:
 *
 * - The picker searches **every** library (`scope=all`), because a manual include is
 *   not bound to the channel's pool libraries.
 * - An empty list means the channel plays purely by its rule, so the grid hides
 *   entirely and a slim one-liner takes its place rather than a poster-sized empty
 *   tile.
 * - Tiles are listed ALPHABETICALLY for lookup — random playback means the stored
 *   order is lookup-only. Display-only: each tile's `index` still points at the
 *   stored (unsorted) array, so removes stay exact.
 *
 * Both writes are OPTIMISTIC. The PATCH + members re-resolve round-trip is seconds
 * when Plex is cold, and this grid was the last place an add still froze the page.
 */

export function ChannelMembers({
  channel,
  currentProfile,
}: {
  channel: RegistrySet
  /** The selected tier, so member tiles' next-up "watched" state is scoped to THAT
   * profile's account (matching the pool below), not the admin's. */
  currentProfile: string | null
}) {
  // The active binding's Plex Home uuid — threaded to the members fetch (so tile next-up is
  // per-account) and onto each entry (so the start picker's watched marks match). Null on a
  // legacy single-binding channel => admin view, unchanged.
  const accountUuid = activeBinding(
    channel,
    currentProfile,
  ).user_uuid
  const isRewatch = channel.behavior === "rewatch"
  const [members, setMembers] = useState<ChannelMember[]>(
    [],
  )
  const gridRef = useRef<HTMLUListElement>(null)
  const reqRef = useRef(0)
  /** What `members` holds right now, for an edit that starts before the next render. */
  const tilesRef = useRef<ChannelMember[]>([])
  const settledSaves = useSettledMemberSaves()
  const paintedRef = useRef<string | null>(null)

  const isSamePaint = paintedRef.current === channel.id

  /*
   * FLIP is `@charcuterie/logic`'s now — see the longer note in
   * `QueueView`. `keyAttribute` points at the `data-key` PosterTile
   * already renders, and the ref is merged because `gridRef` is
   * read elsewhere in this view.
   */
  const flipRef = useFlipList<HTMLUListElement>({
    isAnimating: isSamePaint,
    itemSelector: "li.tile",
    keyAttribute: "data-key",
    signature: `${channel.id}:${members.map((member) => member.ratingKey ?? member.title).join("|")}`,
  })

  const paint = (tiles: ChannelMember[]) => {
    tilesRef.current = tiles
    setMembers(tiles)
  }

  const rawMembers = () =>
    unsavedMembers(channel.id)?.raw ??
    ((getState().reg?.sets.find(
      (set) => set.id === channel.id,
    )?.members ?? []) as unknown[])

  const reload = async (
    chId: string,
    uuid: string | null = accountUuid,
  ) => {
    const req = ++reqRef.current

    try {
      const { members: found } = await api<{
        members: ChannelMember[]
      }>(
        "GET",
        `/api/sets/${chId}/members${
          uuid ? `?uuid=${encodeURIComponent(uuid)}` : ""
        }`,
      )

      if (req !== reqRef.current) return // switched away

      found.sort(byTitle)
      paint(found)
      paintedRef.current = chId
    } catch (error) {
      if (req === reqRef.current) {
        paint([])
        setStatus(
          `Members failed: ${(error as Error).message}`,
          "err",
        )
      }
    }
  }

  const memberCount = (channel.members || []).length
  // The load reads the current closure, and only the four keys below start it.
  const loadMembers = useEffectEvent(reload)

  // `settledSaves` is a signal, not a value the body reads: a save settled, so read the tiles.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    // A save is on its way, so the server's answer is older than these tiles. This comes before
    // the empty check: a live refresh can report the count as it was before the save.
    const pending = unsavedMembers(channel.id)

    if (pending) {
      reqRef.current += 1
      paint(pending.tiles)
      paintedRef.current = channel.id

      return
    }

    if (!memberCount) {
      reqRef.current += 1
      paint([])
      paintedRef.current = channel.id

      return
    }

    void loadMembers(channel.id, accountUuid)
  }, [channel.id, memberCount, accountUuid, settledSaves])

  /** Show the edit at once and save it. Rejects when the save was refused. */
  const writeMembers = async (
    next: unknown[],
    tiles: ChannelMember[],
  ) => {
    // A read that is already on its way answers from before this edit.
    reqRef.current += 1
    paint(tiles)

    await saveMembers(channel.id, next, tiles)
  }

  /** `writeMembers`, with a refusal reported in the status line. Answers whether it saved. */
  const saveMembersLive = async (
    next: unknown[],
    tiles: ChannelMember[],
  ) => {
    try {
      await writeMembers(next, tiles)

      return true
    } catch (error) {
      setStatus(
        `Save failed: ${(error as Error).message}`,
        "err",
      )

      return false
    }
  }

  const removeMember = (member: ChannelMember) => {
    const gone = member.index

    // Tile closures hold these objects, so removals fix up the surviving `index`
    // values IN PLACE — a stale index would edit the wrong array slot.
    const tiles = tilesRef.current.filter(
      (other) => other !== member,
    )

    for (const survivor of tiles)
      if (survivor.index > gone) survivor.index -= 1

    setStatus(`Removed “${member.title}”`, "ok")
    void saveMembersLive(
      rawMembers().filter((_, index) => index !== gone),
      tiles,
    )
  }

  /**
   * A member's WEIGHT — how many slots it takes per round when this channel is shuffled.
   * Written the same way its start point is: the whole members array goes back with this
   * one entry promoted to a mapping that carries the field. A weight of 1 deletes the key,
   * so an untouched channel's members list keeps its plain shape on disk.
   */
  const saveMemberWeight = async (
    member: ChannelMember,
    weight: number,
  ) => {
    const current = rawMembers().slice()
    const value = current[member.index]
    const base: Record<string, unknown> =
      value && typeof value === "object"
        ? { ...(value as Record<string, unknown>) }
        : /^\d+$/.test(String(value))
          ? { ratingKey: String(value) }
          : { title: String(value) }

    if (weight > 1) base.weight = weight
    else delete base.weight

    current[member.index] = base
    setStatus("Saving…")

    const isSaved = await saveMembersLive(
      current,
      tilesRef.current.map((existing) =>
        existing === member
          ? { ...existing, weight }
          : existing,
      ),
    )

    if (isSaved) setStatus("Saved", "ok")
  }

  const entryFor = (
    member: ChannelMember,
  ): EntryActions => ({
    // Scope the start picker's watched marks to this channel's profile (matches the tile
    // next-up above), not the admin account.
    accountUuid,
    item: member,
    setId: channel.id,
    // Every write here re-reads the tiles by itself once it settles.
    refresh: () => {},
    remove: () => removeMember(member),
    removeLabel: "Remove this member",
    // A member's start is written by replacing the whole members array (the raw
    // entry becomes a mapping that carries it).
    save: async (start) => {
      const current = rawMembers().slice()
      const value = current[member.index]
      const base: Record<string, unknown> =
        value && typeof value === "object"
          ? { ...(value as Record<string, unknown>) }
          : /^\d+$/.test(String(value))
            ? { ratingKey: String(value) }
            : { title: String(value) }

      if (start) base.start = start
      else delete base.start

      current[member.index] = base
      await writeMembers(current, tilesRef.current)
    },
  })

  return (
    <section
      className={`chmembers${members.length ? "" : " no-members"}`}
      id="chmembers-box"
    >
      <h2 id="chmembers-title">
        {members.length
          ? `Members — curated (${members.length})`
          : "Members"}
      </h2>
      <div className="add chmadd">
        <SearchDropdown<GroupedHit>
          doSearch={async (query) => {
            // scope=all: a curated member is a manual include, not bound to the
            // channel's pool libraries — so search every library (e.g. add an Anime
            // show to a Shows-only channel).
            const { results } = await api<{
              results: SearchHit[]
            }>(
              "GET",
              `/api/search?scope=all&set=${channel.id}&q=${encodeURIComponent(query)}&collections=1`,
            )

            // Grouped HERE rather than in `rowFor`, because the order is a property of the
            // whole result set and a row cannot see its neighbours.
            return groupHits(
              isRewatch
                ? results.filter(
                    (hit) => hit.type === "movie",
                  )
                : results,
              poolSections(channel),
              {
                inPool: "In this queue's libraries",
                rest: "Other libraries",
              },
            )
          }}
          inputId="chmsearch"
          listId="chmresults"
          placeholder={
            isRewatch
              ? "Add a movie — search every library…"
              : "Add a member — search every library…"
          }
          rowFor={({ hit, separator }, _index, close) => {
            const isCollection = hit.type === "collection"
            // `entryTitle` adds the EDITION when Plex gave the item one — two editions of a
            // film are two library items with the same title and year, so without it the
            // rows are identical and the stored entry title is ambiguous too.
            const label = entryTitle(hit)

            return {
              separator,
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
                  <span className="ginfo">
                    <span className="gtitle">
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
                          <EditionBadge hit={hit} />
                        </>
                      )}
                    </span>
                    {/* Which library this came from. The picker searches EVERY library, so
                        without it a result says nothing about whether this pool can reach
                        it — and two libraries can hold the same title. */}
                    <span className="glib">
                      {libraryTitle(
                        getState().reg?.libraries ?? [],
                        hit.sectionId,
                      )}
                    </span>
                  </span>
                </>
              ),
              pick: () => {
                close()

                const current = rawMembers()
                // Members store by ratingKey (a Collection stays the literal string
                // the Python resolver expands) — the same write shapes as the queue
                // add flow.
                const value = isCollection
                  ? `Collection: ${hit.title}`
                  : {
                      ratingKey: hit.ratingKey,
                      title: label,
                    }
                const isDuplicate = current.some(
                  (existing) =>
                    isCollection
                      ? String(existing)
                          .trim()
                          .toLowerCase() ===
                        `collection: ${hit.title}`.toLowerCase()
                      : String(
                          existing &&
                            typeof existing === "object"
                            ? (
                                existing as {
                                  ratingKey?: string
                                }
                              ).ratingKey
                            : existing,
                        ) === String(hit.ratingKey),
                )

                if (isDuplicate) {
                  setStatus(
                    `Already a member — “${hit.title}”`,
                    "ok",
                  )

                  return
                }

                const optimistic: ChannelMember = {
                  childCount: isCollection
                    ? (hit.childCount ?? null)
                    : null,
                  index: current.length,
                  nextEp: null,
                  ratingKey: hit.ratingKey,
                  resolved: true,
                  start: null,
                  title: hit.title,
                  type: isCollection
                    ? "collection"
                    : hit.type,
                  year: isCollection
                    ? null
                    : hit.year || null,
                }

                const tiles = [...tilesRef.current]
                const at = tiles.findIndex(
                  (existing) =>
                    byTitle(existing, optimistic) > 0,
                )

                tiles.splice(
                  at < 0 ? tiles.length : at,
                  0,
                  optimistic,
                )
                setStatus(`Added “${hit.title}”`, "ok")

                // Its read-back fills in what only the server knows (a collection's
                // next-up member, a show's next episode).
                void saveMembersLive(
                  [...current, value],
                  tiles,
                )
              },
            }
          }}
        />
      </div>
      {/* Shown only when the channel has no curated members: a slim one-liner
          instead of a poster-sized empty tile. */}
      <p className="chmhint muted">
        {isRewatch
          ? "Optional manual movie includes — the opposite of Excluded from rewatch. "
          : "Optional manual includes — a show, Plex Collection, movie, or short; the opposite of Blocked. "}
        Members can come from any library, not just this
        queue&apos;s. Leave empty to play purely by the
        rule.
      </p>
      <ul
        className="grid editable"
        hidden={!members.length}
        id="chmembers"
        ref={mergeRefs(gridRef, flipRef)}
      >
        {members.map((member) => {
          const face = tileFace(member)
          const entry = entryFor(member)

          return (
            <PosterTile
              badges={
                <>
                  <TypeBadge face={face} item={member} />
                  {/* Which EDITION this member is — a pool that holds both cuts of one
                      film had two identical member tiles. */}
                  <EditionChip face={face} />
                  {/* One control, not the queue editor's four: a member has no batch to cap
                      or stop, so weight is the only per-member number there is. */}
                  <Tip label="How often this member comes up — a 3x member takes about three slots for every one a normal member takes when the eligible titles are shuffled.">
                    <span className="eps">
                      <CountPicker
                        label={`Weight for ${member.title}`}
                        max={WEIGHT_MAX}
                        onChange={(weight) =>
                          void saveMemberWeight(
                            member,
                            weight,
                          )
                        }
                        unit="x"
                        value={member.weight ?? 1}
                      />
                    </span>
                  </Tip>
                  {member.start ? (
                    <Tip
                      label={`Manual start point${
                        member.nextEp?.startMember
                          ? ` — begins at “${member.nextEp.startMember}”`
                          : ""
                      }. Click to change it or go back to automatic.`}
                    >
                      <BadgeButton
                        appearance="outline"
                        className="badge startbadge"
                        intent="accent"
                        onClick={() =>
                          openStartModal(entry)
                        }
                        size="sm"
                      >
                        {startLabel(member.start)}
                      </BadgeButton>
                    </Tip>
                  ) : null}
                </>
              }
              className={
                member.resolved ? undefined : "unresolved"
              }
              dataKey={String(
                member.ratingKey || member.title,
              )}
              key={String(member.ratingKey || member.title)}
              next={{
                isDone: face.isNextDone,
                onStart: isStartable(member)
                  ? () => openStartModal(entry)
                  : undefined,
                text: face.next,
                tooltip: `${
                  face.from &&
                  collectionOrderCount(member) != null
                    ? `${face.next} — ${collectionOrderCount(member)} in order`
                    : face.next
                }${
                  isStartable(member)
                    ? `\nTap to choose where this ${
                        member.type === "collection"
                          ? "collection"
                          : "show"
                      } starts`
                    : ""
                }`,
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                openTileMenu(
                  event.clientX,
                  event.clientY,
                  entry,
                )
              }}
              onRemove={() => removeMember(member)}
              posterCover={member.cover}
              // The same runtime line the queue grid carries. A member's batch is its own
              // `episodes` (1 = the channel default), so there is no set-level fallback here.
              runtime={runtimeLabel(
                member.nextEp?.duration,
                member.episodes ?? 1,
              )}
              posterRatingKey={
                member.resolved ? face.ratingKey : null
              }
              title={titleWithYear(face.title, face.year)}
              // The member's own page in Plex / Kavita — the same link the queue grid's
              // tiles carry, because it is the same tile component and the same entry.
              titleHref={member.webUrl}
              titleTooltip={
                face.from
                  ? `${face.fullTitle || face.title} — from the “${face.from}” collection`
                  : titleWithYear(face.title, face.year)
              }
            />
          )
        })}
      </ul>
    </section>
  )
}
