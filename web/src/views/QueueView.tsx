import { mergeRefs, useFlipList } from "@charcuterie/logic"
import {
  Badge,
  BadgeButton,
  Button,
  Checkbox,
  EmptyState,
  SearchInput,
  SegmentedControl,
} from "@charcuterie/ui"
import {
  ChevronDown,
  ListVideo,
  Play,
  Settings,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Link } from "react-router"
import { TypeBadge } from "../components/badges"
import { ClearIcon } from "../components/ClearIcon"
import { EditionBadge } from "../components/EditionBadge"
import { EditionChip } from "../components/EditionChip"
import { EntryEditor } from "../components/EntryEditor"
import {
  PLEX_WORDS,
  SettingTags,
} from "../components/EntrySettings"
import {
  isPullSet,
  OpenQueueButton,
} from "../components/OpenQueueButton"
import { PencilGlyph } from "../components/PencilGlyph"
import { Poster } from "../components/Poster"
import { PosterTile } from "../components/PosterTile"
import { QueueActionsMenu } from "../components/QueueActionsMenu"
import { SearchDropdown } from "../components/SearchDropdown"
import { SelectListbox } from "../components/SelectListbox"
import { SkippedPanel } from "../components/SkippedPanel"
import { Tip } from "../components/Tip"
import { useGridDrag } from "../hooks/useGridDrag"
import { api } from "../lib/api"
import { filteredParent } from "../lib/filteredQueues"
import { flashTile } from "../lib/flip"
import { isRandomOrder } from "../lib/kind"
import { titleWithYear } from "../lib/mediaTitle"
import { activeSet, isPlayingItem } from "../lib/nowPlaying"
import { queueListNumbers, queueTitle } from "../lib/people"
import { queueItemAddBody } from "../lib/searchGroups"
import {
  collectionOrderCount,
  isCompleted,
  isStartable,
  progressLabel,
  runtimeLabel,
  tileFace,
} from "../lib/tileFace"
import type {
  PlexSource,
  QueueItem,
  SearchHit,
} from "../lib/types"
import { usePlaysSections } from "../state/capabilities"
import { refreshData } from "../state/live"
import {
  closeEntryEditor,
  type EntryActions,
  openEntryEditor,
  openPlayMenu,
  openSetModal,
  openStartModal,
  openTileMenu,
  useOverlays,
} from "../state/overlays"
import { usePeople } from "../state/people"
import {
  moveEntryLane,
  queueEntryActions,
  removeQueueItem,
  setPriorityPosition,
} from "../state/queueEntry"
import {
  applyFilters,
  type Density,
  splitLanes,
  useQueueView,
} from "../state/queueView"
import {
  toggleSelectThrough,
  useSelected,
} from "../state/selection"
import {
  bumpRevision,
  getState,
  setStatus,
  useStore,
} from "../state/store"

/**
 * QUEUE — one set as a wrapped poster grid.
 *
 * Queues reorder and move; anime CHANNELS use the same grid as a membership editor
 * with no ordering at all, and list alphabetically for lookup (random playback ⇒
 * the stored order is lookup-only). Display-only: the stored order is untouched.
 *
 * Both mutations are OPTIMISTIC, because the resolve round-trip is ~1.5 s and the
 * grid used to freeze for all of it:
 *
 * - **Add** drops a stand-in tile in immediately (poster + title come straight from
 *   the search hit) and lets the background refresh swap it for the resolved entry.
 * - **Remove** pulls the tile now and DELETEs behind it; FLIP slides the neighbours
 *   up to close the gap.
 *
 * A failure re-syncs from the server, so an optimistic tile can never linger.
 */

/**
 * The queue key a search hit WOULD have — the same identity the server stores, so a hit can be
 * matched against the entries already in the queue. Collections are addressed by title (they
 * have no stable per-queue ratingKey in the file), everything else by ratingKey.
 */
const keyOfHit = (hit: SearchHit) =>
  hit.type === "collection"
    ? `title:Collection: ${hit.title}`
    : hit.plexServer
      ? `server:${hit.plexServer}:rk:${hit.ratingKey}`
      : `rk:${hit.ratingKey}`

/** Is a hit's release year inside one of the add box's bands? An unknown year matches none. */
function inYearBand(
  year: number | null | undefined,
  band: string,
) {
  if (!year) return false
  if (band === "2020s") return year >= 2020
  if (band === "2010s") return year >= 2010 && year <= 2019
  if (band === "2000s") return year >= 2000 && year <= 2009
  if (band === "older") return year < 2000
  return true
}

/**
 * A hit's watch state, from what the section listing already carries — no extra request. A
 * MOVIE reports its own `viewCount`/`viewOffset`; a SHOW reports the aggregate
 * `viewedLeafCount` / `leafCount`. A collection reports neither, so it is always "unknown"
 * and drops out of a state-filtered search rather than pretending to be unwatched.
 */
function watchState(hit: SearchHit): string {
  if (hit.type === "movie") {
    if ((hit.viewCount ?? 0) > 0) return "watched"
    return (hit.viewOffset ?? 0) > 0
      ? "inprogress"
      : "unwatched"
  }
  if (hit.type === "show") {
    const seen = hit.viewedLeafCount ?? 0
    const total = hit.leafCount ?? 0
    if (!total) return "unknown"
    if (seen === 0) return "unwatched"
    return seen >= total ? "watched" : "inprogress"
  }
  return "unknown"
}

/** An instant, un-resolved stand-in for a just-added search hit. */
function optimisticItem(hit: SearchHit): QueueItem {
  const isCollection = hit.type === "collection"

  return {
    childCount: isCollection
      ? (hit.childCount ?? null)
      : null,
    done: false,
    episodes: null,
    weight: 1,
    queuedAt: Math.floor(Date.now() / 1000),
    key: isCollection
      ? `title:Collection: ${hit.title}`
      : hit.plexServer
        ? `server:${hit.plexServer}:rk:${hit.ratingKey}`
        : `rk:${hit.ratingKey}`,
    plexServer: hit.plexServer ?? null,
    nextEp: null,
    ratingKey: hit.ratingKey,
    resolved: true,
    start: null,
    title: hit.title,
    type: isCollection ? "collection" : hit.type,
    year: hit.year || null,
  }
}

export function QueueView({
  setId,
}: {
  setId: string | null
}) {
  const { data, now, reg } = useStore()
  const people = usePeople()
  const selected = useSelected()
  const lanesRef = useRef<HTMLDivElement>(null)
  const lastPaintedSet = useRef<string | null>(null)
  // Density + filter, remembered per queue (state/queueView.ts).
  const view = useQueueView(setId)
  const { entryEditor } = useOverlays()
  // The add box's own filters. NOT persisted: they belong to the search you are running right
  // now, and a stale "Movies only" silently hiding shows the next time you open the box is the
  // exact failure the queue filter's always-visible count exists to prevent.
  const [searchType, setSearchType] = useState("")
  const [searchSource, setSearchSource] = useState("")
  const [searchLibrary, setSearchLibrary] = useState("")
  const [searchYear, setSearchYear] = useState("")
  const [searchState, setSearchState] = useState("")
  const [isQueuedHidden, setHideQueued] = useState(false)

  const queueSet = setId ? data?.sets[setId] : undefined
  // The REGISTRY entry (not the queue contents) — it carries `delivery`, which decides
  // whether this queue is pushed at a device or opened by a link.
  const regSet = setId
    ? reg?.sets.find((set) => set.id === setId)
    : undefined
  const [plexSources, setPlexSources] = useState<
    PlexSource[]
  >([])
  // Keyed on the registry row's three fields, not its identity: a store refresh hands a new
  // row object with the same values, and that must not reset the add box's filters.
  const regSetId = regSet?.id
  const regProviderKind = regSet?.provider_kind
  const regRequiresProfile = regSet?.requires_profile
  useEffect(() => {
    let isCancelled = false
    setSearchSource("")
    setSearchLibrary("")
    setPlexSources([])
    // A registry row always has an id, so `!regSetId` is "no registry row".
    if (!regSetId || regProviderKind !== "plex") return
    void api<{ sources: PlexSource[] }>(
      "GET",
      `/api/plex-sources?profile=${encodeURIComponent(regRequiresProfile ?? "")}`,
    )
      .then((result) => {
        if (!isCancelled)
          setPlexSources(result.sources ?? [])
      })
      .catch(() => {
        if (!isCancelled) setPlexSources([])
      })
    return () => {
      isCancelled = true
    }
  }, [regSetId, regProviderKind, regRequiresProfile])
  // Prefer the registry row when present — it always carries effective add_as.
  // The queues payload may still be the shelves skeleton for a beat.
  // The queue's OWN default lane — what an entry with no `placement` of its own means.
  // `isRandomOrder` already tolerates a registry row carrying only a legacy kind, so this
  // is that one answer named as a lane rather than as a boolean about order.
  const isChannel = isRandomOrder(regSet ?? queueSet)
  const setLane = isChannel ? "random" : "priority"
  // Pushed at a device, or opened by a link. Decides the whole start affordance — the
  // queue-level button AND every tile's ▶.
  const isPull = isPullSet(regSet)
  // The provider's own words. Falls back to Plex's so a registry response that predates
  // `vocabulary` renders exactly as it used to rather than rendering "undefined".
  const vocab = regSet?.vocabulary ?? PLEX_WORDS
  const verb = vocab.verb
  // The queue this one is a filtered VIEW of, when it is one. It decides three things on this
  // page: the banner below, whether the grid may be reordered, and nothing else — every other
  // control here edits an ENTRY, and an entry is the same entry in both queues.
  const filteredFrom = filteredParent(
    regSet,
    (id) => reg?.sets.find((set) => set.id === id) ?? null,
  )

  // WHAT THIS QUEUE IS CALLED, for anything that has to name it in a sentence — today the
  // Actions menu's confirm. `queueTitle`, never `label`: the registry makes `label` printable
  // by falling back to the ID, so a nameless queue's is `movies_shows` and a confirm naming
  // that reads like a bug rather than like the queue on screen (decision
  // `2026-08-26-a-queue-name-is-optional-and-the-activity-fills-in`). The duplicate NUMBER
  // comes off the whole registry, because "Movies & Shows 2" is only meaningful against its
  // siblings — `queueListNumbers`, the same numbering the Queues page draws.
  const queueName = regSet
    ? queueTitle(
        regSet,
        queueListNumbers(
          reg?.sets ?? [],
          people.byQueue,
        ).get(regSet.id) ?? null,
      )
    : (queueSet?.label ?? "this queue")

  // Can this queue's backend play PART of an item? Plex alone today. A reading queue or a
  // board-game queue therefore carries no section tag and no section filter — nothing
  // disabled, nothing to explain (`state/capabilities.usePlaysSections`).
  const hasSections = usePlaysSections(regSet)

  // The fourth argument is the poster tap: with no selection running, tapping a poster
  // opens that entry's sheet. See the hook for why the gesture is resolved there.
  // The CONTAINER, not a lane: the gesture spans both `ul.grid[data-lane]` under it,
  // because a drag across the divider is how an entry is promoted or demoted.
  // A FILTERED queue cannot set the order it shows — see `useGridDrag`'s `isReorderable`.
  useGridDrag(
    lanesRef,
    setId,
    setLane,
    openEntryEditor,
    !filteredFrom,
  )

  // A CHANNEL's members play in random order, so the grid lists them
  // alphabetically for lookup; a queue keeps its hand order (top plays next).
  // Display-only — the stored order is untouched.
  //
  // Deliberately NOT memoised on `q`. An optimistic add/remove mutates the set IN
  // PLACE and republishes the snapshot, so `q`'s identity never changes — a
  // `useMemo(…, [q])` here returned the stale array and the "optimistic" tile only
  // appeared when the background refetch landed ~400 ms later, which is exactly the
  // freeze the optimistic path exists to remove. Sorting a few dozen entries per
  // render costs nothing; being wrong costs the whole feature.
  // FILE order, always. The page-wide alphabetical sort a random-order set used to get
  // here moved INTO the pool lane (`splitLanes`): it was never true of the whole page once
  // half of it is a Priority queue whose order is the thing being edited.
  const allItems = queueSet ? queueSet.items : []

  // The libraries this queue actually draws from — the only ones its search can return, so
  // offering the whole server's list would be four dead options out of five. A queue that
  // names NONE draws from all of them (decision
  // `2026-08-17-no-libraries-checked-means-every-library`), so the filter is skipped
  // entirely rather than narrowing the dropdown to nothing.
  const queueSections = regSet?.sections ?? []
  const selectedSource = plexSources.find(
    (source) => source.id === searchSource,
  )
  const sharedScope = regSet?.shared_libraries ?? {}
  const sharedScopeKey = Object.entries(sharedScope)
    .map(
      ([server, libraries]) =>
        `${server}:${libraries.join(",")}`,
    )
    .join("|")
  const sharedSections = searchSource
    ? (sharedScope[searchSource] ?? [])
    : []
  const localLibraryOptions = (reg?.libraries ?? [])
    .filter(
      (library) =>
        !queueSections.length ||
        queueSections.includes(Number(library.id)),
    )
    .map((library) => ({
      label: Object.keys(sharedScope).length
        ? `${plexSources.find((source) => source.local)?.name ?? "Home server"} — ${library.title}`
        : library.title,
      value: String(library.id),
    }))
  const libraryOptions = selectedSource
    ? selectedSource.libraries
        .filter(
          (library) =>
            !sharedSections.length ||
            sharedSections.includes(library.id),
        )
        .map((library) => ({
          label: library.title,
          value: library.id,
        }))
    : [
        ...localLibraryOptions,
        ...plexSources
          .filter(
            (source) => !source.local && source.available,
          )
          .flatMap((source) =>
            source.libraries
              .filter((library) =>
                (sharedScope[source.id] ?? []).includes(
                  library.id,
                ),
              )
              .map((library) => ({
                label: `${source.name} — ${library.title}`,
                value: `server:${source.id}:${library.id}`,
              })),
          ),
      ]
  const libraryOptionValues = libraryOptions
    .map((option) => option.value)
    .join("|")
  useEffect(() => {
    if (
      searchLibrary &&
      !libraryOptionValues
        .split("|")
        .includes(searchLibrary)
    ) {
      setSearchLibrary("")
    }
  }, [searchLibrary, libraryOptionValues])

  // Entry keys already in this queue, for the add box's "already here" answer. An object rather
  // than a Set so it can be built inline without a memo; the lists are dozens of entries.
  const queuedKeys: Record<string, true> = {}
  for (const it of allItems) queuedKeys[it.key] = true

  // What you SEE: the queue narrowed by this queue's own filter. `allItems` stays the truth for
  // anything that must not lie about the queue's contents — the duplicate check when adding,
  // the "Remove all completed" affordance, and the "showing N of M" count.
  const items = applyFilters(allItems, view.filters)

  // FLIP only when re-rendering the SAME queue (add/remove/reconcile/live-update) —
  // opening a different queue is a plain first paint, not a shuffle of the current
  // one.
  const isSamePaint = lastPaintedSet.current === setId

  // THE SPLIT. One stored list, drawn as two lanes — an entry's lane is its own
  // `placement`, else the queue's `add_as` (`state/queueView.splitLanes`).
  const lanes = splitLanes(
    items,
    setLane,
    view.filters.sort,
  )
  // Position numbers describe the stored Priority queue, not only the entries that a
  // temporary view filter leaves visible. An item must keep its real number while a
  // filter hides one of its neighbours.
  const allLanes = splitLanes(allItems, setLane)
  const priorityPositions = new Map(
    allLanes.priority.map((item, index) => [
      item.key,
      index + 1,
    ]),
  )

  /*
   * FLIP is `@charcuterie/logic`'s now, not this repo's.
   *
   * There were two copies of this in the fleet — queuepilot's
   * `hooks/useFlipList.ts` and the one Docket needed — so the shape
   * moved to the library and this app adopts it. `lib/flip.ts` STAYS:
   * `flipMove` wraps a DRAG's own DOM mutation, transforms existing
   * nodes without re-rendering, and is what keeps the mid-drag
   * duplication bug from coming back. The library has no equivalent
   * and this is not that animation.
   *
   * `keyAttribute` points at the `data-key` these tiles have always
   * carried rather than emitting a second attribute with the same
   * value in it; `itemSelector` moves with it, because the library's
   * default looks for `data-flip-key`.
   *
   * The ref is MERGED rather than replacing `gridRef`: `useGridDrag`
   * claimed that ref first, and the drag needs the same element.
   */
  const flipRef = useFlipList<HTMLDivElement>({
    isAnimating: isSamePaint,
    itemSelector: "li.tile",
    keyAttribute: "data-key",
    // Each entry's LANE rides in the signature. Without it a move whose only effect is
    // which half a tile sits in does not read as a change, and the tile teleports across
    // the divider instead of gliding.
    signature: `${setId}:${[
      ...lanes.priority,
      ...lanes.random,
    ]
      .map(
        (queueItem) =>
          `${queueItem.key}@${queueItem.placement ?? setLane}`,
      )
      .join("|")}`,
  })

  if (setId) lastPaintedSet.current = setId

  const playingSet = activeSet(now, data)

  // Both live in `state/queueEntry` rather than here: the Home shelf renders the same
  // `PosterTile` and needs the same two, and a second copy of an optimistic write is a
  // second place for it to drift
  // (decision `2026-08-21-any-tile-in-an-editable-grid-gets-the-remove-control`).
  const removeTile = (item: QueueItem) =>
    removeQueueItem(setId, item)

  const entryFor = (item: QueueItem): EntryActions =>
    queueEntryActions(setId, item)

  /**
   * Add a SECOND line for something this queue already holds, and open its settings.
   *
   * `allow_duplicate: true` is the flag the server made the caller type, so this is the one
   * place in the app that sends it.
   *
   * It paints optimistically like the ordinary add, but only AFTER the answer, and that is
   * forced rather than chosen: the server MINTS an `id` for the new line and that id is what
   * keys it, so the browser cannot name the tile before it asks. The same round trip is what
   * makes the next step possible — a second line exists to carry a second SECTION, so the
   * entry sheet opens straight onto it rather than leaving somebody to work out which of two
   * identical tiles is the new one.
   */
  const addAnother = async (hit: SearchHit) => {
    if (!setId) return

    setStatus(`Adding another “${hit.title}”…`)

    try {
      const added = await api<{
        // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
        added?: boolean
        key?: string
      }>("POST", `/api/queues/${setId}/items`, {
        ...queueItemAddBody(hit),
        allow_duplicate: true,
      })
      const set = getState().data?.sets[setId]

      if (added.key && set) {
        // The stand-in wears the key the SERVER minted, not the one `optimisticItem` would
        // have derived: the whole point of this add is that the derived key is taken, and an
        // optimistic tile keyed the same as the line it repeats would collapse the two in
        // every `data-key` lookup, React key and selection id on the page.
        set.items = [
          { ...optimisticItem(hit), key: added.key },
          ...set.items,
        ]
        bumpRevision()
        flashTile(setId, added.key)
        openEntryEditor(setId, added.key)
      }

      setStatus(`Added another “${hit.title}”`, "ok")
      refreshData()
    } catch (error) {
      setStatus(
        `Add failed: ${(error as Error).message}`,
        "err",
      )
      refreshData()
    }
  }

  /**
   * ONE tile, rendered the same in either lane.
   *
   * It was inline in the grid's `.map()` until the page grew a second lane. Extracted
   * VERBATIM rather than rewritten: the two lanes have to be the same tile in every
   * density, with the same chrome and the same handlers, and a copy per lane is two places
   * for that to stop being true.
   */
  const renderTile = (
    item: QueueItem,
    priorityPosition?: number,
  ) => {
    const face = tileFace(item)
    const isPlaying =
      setId === playingSet && isPlayingItem(now, item)
    const entry = entryFor(item)

    return (
      <PosterTile
        badges={
          <>
            <TypeBadge face={face} item={item} />
            {/* Which EDITION this is, when Plex tagged one — the only thing that
                    tells two tiles of the same film in the same year apart. */}
            <EditionChip face={face} />
            {/* "In Progress" wins over "Completed": a mid-episode resume point
                    (Plex viewOffset, unwatched) means the item is being watched, not
                    finished — the Prison School OAD case must never read "Completed". */}
            {item.partiallyWatched ? (
              <Tip
                label={progressLabel(
                  item.viewOffset,
                  item.duration,
                )}
              >
                <Badge
                  appearance="outline"
                  className="badge progressbadge"
                  intent="accent"
                  size="sm"
                >
                  In Progress
                </Badge>
              </Tip>
            ) : isCompleted(item) ? (
              <Badge
                appearance="outline"
                className="badge donebadge"
                intent="success"
                size="sm"
              >
                Completed
              </Badge>
            ) : null}
            {/* Solid, not outline: this one has to win against the
                    type and Completed chips beside it. Green rather than
                    amber so it never reads as the selection outline. */}
            {isPlaying ? (
              <Badge
                appearance="solid"
                className="badge playingbadge"
                intent="info"
                size="sm"
              >
                {now.now?.state === "paused"
                  ? "Paused"
                  : "Now playing"}
              </Badge>
            ) : null}
            {/* The per-entry settings are TAGS now, not four controls per tile: a
                default entry says nothing, and every tag you do see is a deviation
                worth reading. Clicking one (or the pencil pill) opens the panel.
                The pencil sits HERE — by the labels — so it is not next to ✕.
                (decision 2026-08-14-entry-settings-are-tags-plus-a-panel;
                 decision 2026-08-25-checkmark-under-x-edit-by-the-labels) */}
            {item.resolved ? (
              <SettingTags
                hasSections={hasSections}
                item={item}
                onEdit={() =>
                  setId && openEntryEditor(setId, item.key)
                }
                vocab={vocab}
              />
            ) : null}
            {item.resolved && setId ? (
              <Tip
                label={`${vocab.units[0]?.toUpperCase()}${vocab.units.slice(1)} per turn, weight, where the batch stops, start point`}
              >
                <BadgeButton
                  appearance="outline"
                  className="badge editbtn"
                  intent="neutral"
                  onClick={() =>
                    openEntryEditor(setId, item.key)
                  }
                  size="sm"
                >
                  <PencilGlyph />
                </BadgeButton>
              </Tip>
            ) : null}
          </>
        }
        className={[
          // See QueuesView: a pending tile has not claimed to be missing.
          item.resolved || item.isPending
            ? null
            : "unresolved",
          isCompleted(item) ? "done" : null,
          isPlaying ? "playing" : null,
          setId && selected.has(`${setId}::${item.key}`)
            ? "selected"
            : null,
        ]
          .filter(Boolean)
          .join(" ")}
        dataKey={item.key}
        dataSet={setId ?? undefined}
        isPending={item.isPending}
        key={item.key}
        next={{
          isDone: face.isNextDone,
          onStart: isStartable(item)
            ? () => openStartModal(entry)
            : undefined,
          text: face.next,
          tooltip: `${
            face.from && collectionOrderCount(item) != null
              ? `${face.next} — ${collectionOrderCount(item)} in order`
              : face.next
          }${
            isStartable(item)
              ? `\nTap to choose where this ${
                  item.type === "collection"
                    ? "collection"
                    : "show"
                } starts`
              : ""
          }`,
        }}
        isChecked={Boolean(
          setId && selected.has(`${setId}::${item.key}`),
        )}
        isPriority={
          (item.placement ?? setLane) === "priority"
        }
        onCheck={(event) =>
          setId &&
          toggleSelectThrough(
            setId,
            item.key,
            [...lanes.priority, ...lanes.random].map(
              (visibleItem) => visibleItem.key,
            ),
            event.shiftKey,
          )
        }
        // The third control in the stack: into the Priority queue, or back out to the pool.
        // The drag across the divider does the same thing and stays — this is the answer for
        // a pointer that would rather press than drag, and the only one a touch device gets
        // without a long press (owner, 2026-08-26).
        // Every queue page draws BOTH lanes, whatever its own default is — a random-order
        // queue's Priority lane is exactly where a promote goes — so this is offered on all
        // of them and gated only on there being a set to write to.
        onLane={
          setId
            ? () => void moveEntryLane(setId, item, setLane)
            : undefined
        }
        onContextMenu={(event) => {
          event.preventDefault()
          openTileMenu(event.clientX, event.clientY, entry)
        }}
        // Only a RESOLVED entry can be played: an unresolved one has no library item
        // behind it, so the server would reject the start after the device menu had
        // already asked which TV. No ▶ is a clearer answer than a late error.
        //
        // PUSH only. A pull queue has no device to name, so its tile gets a link
        // (`playHref` below) instead of the device menu — which used to offer the
        // Shield, Plex Dash and a phone for a manga chapter.
        onPlay={
          setId && item.resolved && !isPull
            ? (anchor) =>
                openPlayMenu({
                  anchor,
                  only: item.key,
                  onlyLabel: face.title,
                  setId,
                })
            : undefined
        }
        onRemove={() => removeTile(item)}
        // "Read THIS one now": rebuild the reading list around this one entry and
        // 302 into the reader. The pull counterpart of the play-one-entry key.
        playHref={
          setId && item.resolved && isPull
            ? `/go/${encodeURIComponent(setId)}?only=${encodeURIComponent(item.key)}`
            : undefined
        }
        playTitle={`${verb} “${face.title}” now`}
        posterCover={item.cover}
        priorityPosition={
          priorityPosition && setId
            ? {
                count: allLanes.priority.length,
                onChange: (position) =>
                  void setPriorityPosition(
                    setId,
                    item,
                    position,
                  ),
                position: priorityPosition,
              }
            : undefined
        }
        // How long the next episode runs. The next-up leaf's runtime is the one Plex
        // sends for a show; a film reads its own. The batch is the entry's override,
        // else the queue's default — the same number the engine will queue.
        runtime={
          item.item_order === "shuffle"
            ? null
            : runtimeLabel(
                item.nextEp?.duration || item.duration,
                item.episodes ?? regSet?.episodes ?? 1,
              )
        }
        posterRatingKey={
          item.resolved ? face.ratingKey : null
        }
        title={titleWithYear(face.title, face.year)}
        // The item's own page in Plex / Kavita. `webUrl` is absent on an unresolved
        // entry, and the tile then renders the caption as plain text.
        titleHref={item.webUrl}
        titleHrefLabel={vocab.name ?? "Plex"}
        titleTooltip={
          face.from
            ? `${face.fullTitle || face.title} — from the “${face.from}” collection`
            : titleWithYear(face.title, face.year)
        }
      />
    )
  }

  /**
   * One lane — a heading, a count, and the grid of tiles under it.
   *
   * `data-lane` is the DRAG's handle as much as a style hook: `useGridDrag` finds the lanes
   * with `ul.grid[data-lane]` and reads the landed lane back off it, so the attribute is
   * load-bearing and must not be swapped for a class.
   *
   * An EMPTY lane renders a slim drop STRIP rather than the app's `EmptyState` box. It has
   * to render something with height: an empty `<ul>` is zero pixels tall, which leaves the
   * first promote on a fresh queue with nothing to aim at — and that is the case the whole
   * gesture exists for.
   */
  const renderLane = (
    lane: "priority" | "random",
    laneItems: QueueItem[],
  ) => {
    const isPriority = lane === "priority"

    return (
      <section className="lane" data-lane={lane}>
        <h2 className="lanehead">
          {isPriority ? "Priority queue" : "Random pool"}
          <Badge appearance="outline" size="sm">
            {laneItems.length}
          </Badge>
          <span className="lanehint">
            {/* The drag half of this hint is a LIE on a filtered queue: it shows a subset, so
                it cannot express an order for the queue it views, and the tiles do not lift.
                The order itself is still real and still the parent's, so the first clause
                stays. */}
            {isPriority
              ? `plays first, in this order${filteredFrom ? "" : " — drag to reorder"}`
              : "drawn at random to fill the rest"}
          </span>
        </h2>
        <ul
          className={`grid ${view.density}`}
          data-lane={lane}
          id={isPriority ? "grid-priority" : "grid-pool"}
        >
          {laneItems.length === 0 ? (
            <li className="dropstrip">
              {filteredFrom
                ? `Nothing here from ${filteredFrom.label} matches this filter`
                : isPriority
                  ? "Drag something here to play it first"
                  : "Drag something here to let it come up at random"}
            </li>
          ) : (
            laneItems.map((item) =>
              renderTile(
                item,
                isPriority
                  ? priorityPositions.get(item.key)
                  : undefined,
              ),
            )
          )}
        </ul>
      </section>
    )
  }

  return (
    <div
      className={`view editable${selected.size ? " move-mode" : ""}`}
      // The whole queue page wears its provider's accent — every ▶, ring, count and badge
      // under here is about THIS queue, so all of it is that service's colour. Page chrome
      // that belongs to no queue stays Charcuterie because it sits outside this element.
      // (decision `2026-08-15-a-queue-wears-its-providers-colour`)
      data-provider={regSet?.provider_kind || undefined}
      id="queue"
    >
      {/* WHAT THIS PAGE IS. Every control below writes to the parent, so the page says so
          before it offers any of them — and it names the one thing that does NOT work here,
          because a control that is simply missing reads as a bug. */}
      {filteredFrom ? (
        <p className="filtered-banner" id="qfiltered">
          <Badge intent="neutral" size="sm">
            Filtered
          </Badge>
          <span>
            This queue shows part of{" "}
            <Link to={`/q/${filteredFrom.id}`}>
              {filteredFrom.label}
            </Link>
            . What you add, remove or finish here counts in
            both. Set the order in {filteredFrom.label}.
          </span>
        </p>
      ) : null}
      <div className="add">
        <SearchDropdown<SearchHit>
          searchKey={`${searchSource}:${searchLibrary}:${sharedScopeKey}:${searchType}:${searchYear}:${searchState}:${isQueuedHidden}`}
          doSearch={async (text) => {
            // Opt into Collection results — `collections=1` is additive; the scoped
            // add box is where "play a collection in order" is composed.
            const { results } = await api<{
              results: SearchHit[]
            }>(
              "GET",
              `/api/search?set=${setId}&q=${encodeURIComponent(text)}` +
                (searchSource
                  ? `&plex_server=${encodeURIComponent(searchSource)}` +
                    (searchLibrary
                      ? `&section=${encodeURIComponent(searchLibrary)}`
                      : "")
                  : "&collections=1"),
            )

            // The filters are applied HERE rather than as query parameters because
            // /api/search has no notion of them; it answers "what matches, in this set's
            // libraries". Narrowing its answer is the editor's job, and doing it in one place
            // keeps the row renderer dumb.
            const filtered = results.filter((hit) => {
              if (searchType && hit.type !== searchType)
                return false
              if (searchLibrary) {
                if (searchSource) {
                  if (
                    String(hit.sectionId) !== searchLibrary
                  )
                    return false
                } else if (
                  searchLibrary.startsWith("server:")
                ) {
                  const [, server, library] =
                    searchLibrary.split(":")
                  if (
                    hit.plexServer !== server ||
                    String(hit.sectionId) !== library
                  )
                    return false
                } else if (
                  hit.plexServer ||
                  String(hit.sectionId) !== searchLibrary
                ) {
                  return false
                }
              }
              if (
                isQueuedHidden &&
                keyOfHit(hit) in queuedKeys
              ) {
                return false
              }
              if (
                searchYear &&
                !inYearBand(hit.year, searchYear)
              ) {
                return false
              }
              if (
                searchState &&
                watchState(hit) !== searchState
              ) {
                return false
              }
              return true
            })

            // Anything already in this queue sorts FIRST and is never offered as an add: the
            // question "is this already in here?" is most of why you search a queue you have
            // been curating for months, and the old box answered it by silently doing nothing
            // when you picked a duplicate.
            return [
              ...filtered.filter(
                (hit) => keyOfHit(hit) in queuedKeys,
              ),
              ...filtered.filter(
                (hit) => !(keyOfHit(hit) in queuedKeys),
              ),
            ]
          }}
          inputId="search"
          listId="results"
          // The noun matches the family: a curated POOL is not an ordered queue.
          placeholder={
            isChannel
              ? "Add — search this pool's libraries…"
              : "Add — search this queue's libraries…"
          }
          rowFor={(hit, _index, close) => {
            const isCollection = hit.type === "collection"
            const sourceLabel =
              hit.plexServerName ??
              (Object.keys(regSet?.shared_libraries ?? {})
                .length
                ? (plexSources.find(
                    (source) => source.local,
                  )?.name ?? "Home server")
                : null)
            // `queueItemAddBody` appends the EDITION when Plex gave the item one. Two editions of a
            // film are two library items with the same title and the same year, so without it
            // the two rows are identical AND the two entries this box writes are stored under
            // one indistinguishable title. The pool member picker has done this since #139;
            // the queue box was simply never carried across.
            const queuedKey = keyOfHit(hit)
            const isQueued = queuedKey in queuedKeys

            // Already here: picking it takes you TO the entry and opens its settings, rather
            // than adding a duplicate (which the server would refuse) or removing it (which
            // nobody asked for by typing a title into an "Add" box).
            if (isQueued) {
              return {
                className: "queued",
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
                        hit.plexServer ||
                        (isCollection && !hit.hasThumb)
                          ? null
                          : hit.ratingKey
                      }
                    />
                    <span>
                      {hit.title}{" "}
                      <span className="y">
                        {hit.year || ""}
                      </span>
                      <EditionBadge hit={hit} />{" "}
                      {sourceLabel ? (
                        <Badge intent="neutral" size="sm">
                          {sourceLabel}
                        </Badge>
                      ) : null}{" "}
                      <span className="collbadge">
                        In this queue
                      </span>
                    </span>
                    {/* THE DOOR IN THE REFUSAL. "In this queue" is the right answer for the
                        ordinary case — an accidental second copy of a film in a watch queue
                        is a bug, and this badge is what caught it — but it was a dead end for
                        the case where a second line is the POINT: a demo reel that plays
                        three windows of one film at three positions. So the refusal keeps its
                        badge and gains an explicit way past it
                        (design `docs/clip-playback-design.md` § The duplicate guard stays,
                        with a door in it).

                        Offered only where a section can be played, because that is the whole
                        reason to want a second line. Its own click, so pressing it does not
                        also fire the row's "jump to the one already here". */}
                    {hasSections ? (
                      <Button
                        appearance="outline"
                        className="addanother"
                        intent="neutral"
                        onClick={() => {
                          close()
                          void addAnother(hit)
                        }}
                        size="sm"
                      >
                        Add another
                      </Button>
                    ) : null}
                  </>
                ),
                ignoreSelector: ".addanother",
                pick: () => {
                  close()
                  if (!setId) return
                  // Clear any filter hiding it, or "jump to" would scroll to nothing.
                  if (
                    !items.some(
                      (it) => it.key === queuedKey,
                    )
                  ) {
                    view.resetFilters()
                  }
                  flashTile(setId, queuedKey)
                  document
                    .querySelector(
                      `#grid [data-key="${CSS.escape(queuedKey)}"]`,
                    )
                    ?.scrollIntoView({
                      block: "center",
                      behavior: "smooth",
                    })
                  openEntryEditor(setId, queuedKey)
                },
              }
            }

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
                      hit.plexServer ||
                      (isCollection && !hit.hasThumb)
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
                        <EditionBadge hit={hit} />
                      </>
                    )}
                    {sourceLabel ? (
                      <Badge intent="neutral" size="sm">
                        {sourceLabel}
                      </Badge>
                    ) : null}
                  </span>
                </>
              ),
              pick: async () => {
                close()

                if (!setId) return

                const set = getState().data?.sets[setId]

                if (!set) return

                const optimistic = optimisticItem(hit)
                const isDuplicate = set.items.some(
                  (it) => it.key === optimistic.key,
                )

                if (!isDuplicate) {
                  set.items = [optimistic, ...set.items]
                  bumpRevision()
                  flashTile(setId, optimistic.key)
                }

                setStatus(
                  isDuplicate
                    ? `Already here — “${hit.title}”`
                    : `Added “${hit.title}”`,
                  "ok",
                )

                try {
                  await api(
                    "POST",
                    `/api/queues/${setId}/items`,
                    queueItemAddBody(hit),
                  )
                  // Background, non-blocking: swap the stand-in for the resolved
                  // entry (its poster + ratingKey already resolve, so only nextEp
                  // fills in later).
                  refreshData()
                } catch (error) {
                  setStatus(
                    `Add failed: ${(error as Error).message}`,
                    "err",
                  )
                  refreshData() // re-sync so a failed optimistic tile can't linger
                }
              },
            }
          }}
        >
          {plexSources.some(
            (source) => !source.local && source.available,
          ) ? (
            <label className="addpos">
              <span className="addlbl">Server</span>
              <SelectListbox
                id="searchsource"
                label="Plex server"
                onChange={(value) => {
                  setSearchSource(value)
                  setSearchLibrary("")
                }}
                options={[
                  {
                    label: Object.keys(sharedScope).length
                      ? "Home + selected shared servers"
                      : (plexSources.find(
                          (source) => source.local,
                        )?.name ?? "Home server"),
                    value: "",
                  },
                  ...plexSources
                    .filter(
                      (source) =>
                        !source.local && source.available,
                    )
                    .map((source) => ({
                      label: source.name,
                      value: source.id,
                    })),
                ]}
                value={searchSource}
              />
            </label>
          ) : null}
          <label className="addpos">
            <span className="addlbl">Type</span>
            <SelectListbox
              id="searchtype"
              label="Result type"
              onChange={setSearchType}
              options={[
                { label: "Anything", value: "" },
                { label: "Series", value: "show" },
                { label: "Movies", value: "movie" },
                {
                  label: "Collections",
                  value: "collection",
                  isDisabled: Boolean(searchSource),
                },
              ]}
              value={searchType}
            />
          </label>
          <label className="addpos">
            <span className="addlbl">Library</span>
            <SelectListbox
              id="searchlib"
              label="Library"
              onChange={setSearchLibrary}
              options={[
                { label: "All libraries", value: "" },
                ...libraryOptions,
              ]}
              value={searchLibrary}
            />
          </label>
          <label className="addpos">
            <span className="addlbl">Year</span>
            <SelectListbox
              id="searchyear"
              label="Release year"
              onChange={setSearchYear}
              options={[
                { label: "Any year", value: "" },
                { label: "2020 – now", value: "2020s" },
                { label: "2010 – 2019", value: "2010s" },
                { label: "2000 – 2009", value: "2000s" },
                { label: "Before 2000", value: "older" },
              ]}
              value={searchYear}
            />
          </label>
          <label className="addpos">
            <span className="addlbl">State</span>
            <SelectListbox
              id="searchstate"
              label="Watch state"
              onChange={setSearchState}
              options={[
                { label: "Any state", value: "" },
                { label: "Unwatched", value: "unwatched" },
                {
                  label: "In progress",
                  value: "inprogress",
                },
                { label: "Watched", value: "watched" },
              ]}
              value={searchState}
            />
          </label>
          {/* The toolbar's positioning class goes on a WRAPPER, not on the Checkbox.
              Charcuterie's Checkbox IS a `<label>` with its own box-then-text layout, and
              since 2.17.0 `className` beats a component's base utilities — so putting
              `.addpos` (`display: flex`) on it replaced that layout and left the box
              stranded a hundred pixels from its own text.

              No key: this box's only writer is the user, so the uncontrolled input IS the
              store and nothing re-seeds it behind them. No `value` either — it is a lone
              boolean, not a member of a group. */}
          <div className="addpos">
            <Checkbox
              isChecked={isQueuedHidden}
              label="Hide what’s already here"
              onChange={setHideQueued}
              size="sm"
            />
          </div>
          {/* Actions live on the right (the search grows to push them there). */}
          {/* Charcuterie `Button`s, configured by props. `.ghost` is Charcuterie's
              `outline` — the app class paints a surface background AND a border, which is
              what `outline` means; the borderless one is Charcuterie's own `ghost`.
              (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`) */}
          {/* THE DESTRUCTIVE PAIR, in a menu behind a confirm. "Remove all completed" was
              `#qremovedone` and sat right here beside ▶ Play on; it MOVED into the menu
              rather than being copied, so this row loses a button on the day it gains one
              (decision
              `2026-09-08-a-destructive-queue-action-lives-in-an-actions-menu-behind-a-confirm`).

              `allItems`, never the filtered `items`: a view filter narrows what is on
              screen and changes nothing about what either endpoint acts on, and the count
              the confirm names has to be the count the server will honour. */}
          {setId ? (
            <QueueActionsMenu
              items={allItems}
              queueName={queueName}
              setId={setId}
            />
          ) : null}
          <Tip label="Configure this set">
            <Button
              appearance="outline"
              iconStart={
                <Settings
                  aria-hidden="true"
                  size={15}
                  strokeWidth={2}
                />
              }
              id="qconfigure"
              intent="neutral"
              onClick={() => setId && openSetModal(setId)}
            >
              Configure
            </Button>
          </Tip>
          {isPull ? (
            // No device to cast to — hand back the launcher URL instead.
            <OpenQueueButton set={regSet} />
          ) : (
            <>
              {/* A Charcuterie `Button`, `intent="accent"` — what `.playbtn`'s solid accent skin
              painted by hand. The class STAYS as a DOM handle: `PlayMenu` asks
              `t.closest(".playbtn")` so pressing this does not close the menu it opens. */}
              <Button
                className="playbtn"
                iconEnd={
                  <ChevronDown
                    aria-hidden="true"
                    size={14}
                    strokeWidth={2}
                  />
                }
                iconStart={
                  <Play
                    aria-hidden="true"
                    fill="currentColor"
                    size={14}
                    strokeWidth={2}
                  />
                }
                id="qplay"
                intent="accent"
                onClick={(event) =>
                  setId &&
                  openPlayMenu({
                    anchor:
                      event.currentTarget.getBoundingClientRect(),
                    setId,
                  })
                }
              >
                Play on
              </Button>
            </>
          )}
        </SearchDropdown>
      </div>

      {/* The queue's OWN toolbar: how it is displayed, and which of its entries are shown.
          Deliberately not in the add box above — that box reaches out to Plex, this row only
          ever narrows what is already here, and conflating the two is what made "filter" and
          "search" feel like one broken control. */}
      <div className="qtoolbar" id="qtoolbar">
        <SearchInput
          aria-label="Filter this queue"
          className="qfilter"
          clearIcon={<ClearIcon />}
          id="qfilter"
          onChange={(event) =>
            view.setFilters({ text: event.target.value })
          }
          onClear={() => view.setFilters({ text: "" })}
          placeholder="Filter this queue…"
          size="lg"
          value={view.filters.text}
        />
        <SelectListbox
          id="qfiltertype"
          label="Type"
          onChange={(filterType) =>
            view.setFilters({
              type: filterType as typeof view.filters.type,
            })
          }
          options={[
            { label: "Any type", value: "" },
            { label: "Series", value: "show" },
            { label: "Movies", value: "movie" },
            { label: "Collections", value: "collection" },
          ]}
          size="sm"
          value={view.filters.type}
        />
        <SelectListbox
          id="qfilterstate"
          label="State"
          onChange={(filterState) =>
            view.setFilters({
              state:
                filterState as typeof view.filters.state,
            })
          }
          options={[
            { label: "Any state", value: "" },
            {
              label: "Completed / fully watched",
              value: "done",
            },
            {
              label: "Still has something to play",
              value: "active",
            },
            { label: "Has overrides", value: "overrides" },
            {
              label: "Weighted above 1x",
              value: "weighted",
            },
            {
              label: "In the Priority queue",
              value: "priority",
            },
            { label: "Has a start point", value: "start" },
            // Offered only where a section can exist. On a reading queue this row would
            // filter every entry out and answer a question the backend cannot be asked.
            ...(hasSections
              ? [
                  {
                    label: "Plays a section only",
                    value: "section",
                  },
                ]
              : []),
          ]}
          size="sm"
          value={view.filters.state}
        />
        <SelectListbox
          id="qsort"
          label="Sort"
          onChange={(sortOrder) =>
            view.setFilters({
              sort: sortOrder as typeof view.filters.sort,
            })
          }
          options={[
            // A CHANNEL has no play order to preserve — its members are shuffled, and the
            // grid already lists them alphabetically for lookup — so its "stored order"
            // option IS A→Z, and offering a second A→Z entry would be two options with the
            // same value.
            ...(isChannel
              ? [
                  {
                    label: "A → Z (playback is random)",
                    value: "queue",
                  },
                ]
              : [
                  { label: "Queue order", value: "queue" },
                  { label: "A → Z", value: "title" },
                ]),
            {
              label: "Recently added",
              value: "recent",
            },
            {
              label: "Weight, high first",
              value: "weight",
            },
          ]}
          size="sm"
          value={view.filters.sort}
        />
        {/* Always visible while anything is filtered, and it says how many entries are hidden:
            a filter you forgot you set is indistinguishable from a queue that lost its
            contents. */}
        {view.isFiltered ? (
          <Button
            appearance="outline"
            id="qfilterclear"
            intent="neutral"
            onClick={view.resetFilters}
          >
            {`Clear filters — showing ${items.length} of ${allItems.length}`}
          </Button>
        ) : (
          <span className="qcount">
            {`${allItems.length} ${allItems.length === 1 ? "entry" : "entries"}`}
          </span>
        )}
        <span className="qtoolbar-right">
          {/* A radiogroup names itself through `label`, so the visible text is the options
              themselves — see ProviderBlock for the same reasoning. */}
          <SegmentedControl
            items={[
              { label: "Posters", value: "posters" },
              { label: "Cards", value: "cards" },
              // "List", not "Rows" — the owner's word for it. The stored value stays
              // `rows` so every persisted per-queue density (and the `ul.grid.rows`
              // selectors + e2e reads) keeps working; only the label is the owner's.
              { label: "List", value: "rows" },
            ]}
            label="View"
            onChange={(selectedDensity) =>
              view.setDensity(
                (selectedDensity ?? "cards") as Density,
              )
            }
            selectedValue={view.density}
          />
        </span>
      </div>

      {/* TWO LANES, and the drag across the divider is the promote
          (decision `2026-08-26-the-queue-page-is-two-lanes-and-the-drag-is-the-promote`).
          Both are always drawn, even when one is empty: a lane you cannot see is a lane you
          cannot drag into, and demoting off an ordered queue needs the pool to exist as a
          target. The empty one is a strip, not a box — see `renderLane`. */}
      <div
        className="lanes"
        // `#grid` STAYS on the container, and that is not cosmetic. It used to be the one
        // `<ul>`, and both a CSS rule and a dozen harnesses read `#grid li.tile` meaning
        // "every tile in this queue" — which is still exactly what it means here, and would
        // NOT be if the id had followed one lane. `body.gdrag #grid li.tile` is the settle
        // transition every sibling glides on during a drag; scoped to the Priority lane it
        // would have left the pool's tiles jumping while a promote glided past them.
        id="grid"
        ref={mergeRefs(lanesRef, flipRef)}
      >
        {!queueSet ? null : allItems.length === 0 ? (
          <div className="empty">
            <EmptyState
              description="Search above to add something."
              heading="Empty"
              headingLevel={3}
              icon={
                <ListVideo
                  aria-hidden="true"
                  size={24}
                  strokeWidth={2}
                />
              }
              size="sm"
            />
          </div>
        ) : (
          <>
            {renderLane("priority", lanes.priority)}
            {renderLane("random", lanes.random)}
          </>
        )}
      </div>

      {setId ? (
        <SkippedPanel
          density={view.density}
          setId={setId}
        />
      ) : null}

      {/* One panel for the whole grid, addressed by entry key — see state/overlays.ts for why
          it holds the key rather than the item. */}
      <EntryEditor
        entryFor={entryFor}
        isOpen={Boolean(
          entryEditor && entryEditor.setId === setId,
        )}
        itemKey={entryEditor?.key ?? null}
        onClose={closeEntryEditor}
        setId={setId}
      />
    </div>
  )
}
