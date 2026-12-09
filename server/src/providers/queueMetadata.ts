// One fresh Plex snapshot per lineup. Keep resolution (and its RNG) sequential; only the home
// server's reads are grouped on the wire, and read before the draw needs them.
//
// Decisions `2026-10-11-curated-lineups-batch-fresh-entry-metadata` (direct rating keys) and
// `2026-12-09-a-lineup-reads-its-episodes-in-batches` (episode lists, collections, and the
// movies inside collections). `nextQueue` resolves every entry of a Picks queue, so everything
// read here is something the draw reads anyway. Nothing is kept after the lineup: every answer,
// including watch state, is read fresh for each draw.

import { defined } from "../defined.js"
import {
  type EntryDescriptor,
  orderCollectionChildren,
  type ResolveCfg,
  resolveSections,
  skippedKeys,
  startMemberIndex,
} from "../engine/resolve.js"
import {
  collectionChildren,
  findCollection,
} from "../engine/select.js"
import { mapLimit } from "../routes/mapLimit.js"
import type {
  PlexClient,
  PlexMediaContainer,
  PlexMetadata,
} from "../types.js"

const BATCH_SIZE = 50
/**
 * Shows per episode listing. Plex's cost grows with the episodes it returns, so a larger batch
 * saves only round trips and makes one slow answer hold up more shows.
 */
const SHOW_BATCH_SIZE = 20
/** Plex answers collection and listing reads faster a few at a time, not more. */
const READS_AT_ONCE = 4
/**
 * What the episode listing leaves out. `showEpisodes` (`engine/select.ts`) reads only
 * ratingKey, title, grandparentTitle, parentIndex, index, duration, type, extraType, viewCount,
 * viewOffset, and originallyAvailableAt, and the media details are most of Plex's cost.
 */
const EPISODE_LISTING_TRIM =
  "excludeElements=Media,Genre,Role,Director,Writer,Country,Image,UltraBlurColors,Guid,Collection,Label,Field,Marker,Chapter&excludeFields=summary"

type QueueEntry = Pick<
  EntryDescriptor,
  "ratingKey" | "plexServer"
> &
  Partial<
    Pick<
      EntryDescriptor,
      "collection" | "collectionOrder" | "start"
    >
  >

type CollectionEntry = QueueEntry & { collection: string }

interface ShowRef {
  ratingKey: string
  section: string
  leafCount: number | null
}

const isNumericKey = (key: unknown): key is string =>
  typeof key === "string" && /^\d+$/.test(key)

/** A show row's own key, section, and episode count, or null when one is missing. */
function showRef(row: PlexMetadata): ShowRef | null {
  const ratingKey = String(row.ratingKey ?? "")
  const section = String(row.librarySectionID ?? "")
  if (!isNumericKey(ratingKey) || !isNumericKey(section))
    return null
  return {
    ratingKey,
    section,
    leafCount:
      typeof row.leafCount === "number"
        ? row.leafCount
        : null,
  }
}

/**
 * Rows for `keys`, read `BATCH_SIZE` at a time from the library listing (`/library/all?id=`).
 * It answers about ten times faster than `/library/metadata/<k1>,<k2>,...`, because it leaves
 * out each item's media and other details. A row is served only for `/library/metadata/<key>`,
 * which the draw reads in `itemType` and `itemViewState` (`engine/resolve.ts`) for `type`,
 * `title`, `viewOffset`, and `viewCount`; the listing gives those the same values, and also
 * `librarySectionID` and `leafCount`. It does not give the same `duration`, which nothing here
 * reads. A missing or doubled row is left out, so that key keeps its own read.
 */
async function metadataRows(
  client: PlexClient,
  keys: readonly string[],
  scope: string | null,
  into: Map<string, PlexMetadata>,
): Promise<void> {
  const batches: string[][] = []
  for (
    let start = 0;
    start < keys.length;
    start += BATCH_SIZE
  )
    batches.push(keys.slice(start, start + BATCH_SIZE))
  await mapLimit(batches, READS_AT_ONCE, async (batch) => {
    const wanted = new Set(batch)
    try {
      const mc = await client.container(
        // The size bound keeps a server that ignores `id=` from listing its whole library.
        `/library/all?id=${batch.join(",")}&X-Plex-Container-Start=0&X-Plex-Container-Size=${batch.length}`,
        scope,
      )
      const rows = new Map<string, PlexMetadata>()
      const duplicates = new Set<string>()
      for (const row of mc.Metadata || []) {
        const key = String(row.ratingKey)
        if (!wanted.has(key)) continue
        if (rows.has(key)) duplicates.add(key)
        rows.set(key, row)
      }
      // Missing or ambiguous rows retain their original individual read. A failed batch
      // must not turn an accessible entry into an unresolved/finished one.
      for (const key of duplicates) rows.delete(key)
      for (const [key, row] of rows) into.set(key, row)
    } catch {
      // Older servers, incomplete responses and transport failures use the normal path.
    }
  })
}

/**
 * Each show's episodes, from one section listing per `SHOW_BATCH_SIZE` shows instead of one
 * `allLeaves` read per show. The listing's own order (season, then episode, then air date,
 * title, and id) is the order `allLeaves` gives, and it is kept within each show.
 *
 * A batch is used only when it is whole and holds nothing but the shows asked for: a server
 * that ignored the `show.id` filter, or cut the answer short, gives nothing here, and its shows
 * keep their own `allLeaves` read. So does a show whose listed episodes do not match its
 * `leafCount`.
 */
async function episodeLists(
  client: PlexClient,
  shows: readonly ShowRef[],
  scope: string | null,
  into: Map<string, PlexMetadata[]>,
): Promise<void> {
  const bySection = new Map<string, ShowRef[]>()
  for (const show of shows) {
    const list = bySection.get(show.section) ?? []
    list.push(show)
    bySection.set(show.section, list)
  }
  const batches: ShowRef[][] = []
  for (const list of bySection.values())
    for (
      let start = 0;
      start < list.length;
      start += SHOW_BATCH_SIZE
    )
      batches.push(
        list.slice(start, start + SHOW_BATCH_SIZE),
      )
  await mapLimit(batches, READS_AT_ONCE, async (batch) => {
    const wanted = new Map(
      batch.map((show) => [show.ratingKey, show]),
    )
    // A filter the server ignores would list the whole section, so the answer is capped near
    // what the shows hold. A cut-off answer is caught below and read the old way.
    const expected = batch.reduce(
      (sum, show) => sum + (show.leafCount ?? 0),
      0,
    )
    const size = Math.max(expected * 2, 200)
    let mc: PlexMediaContainer
    try {
      mc = await client.container(
        `/library/sections/${defined(batch[0]).section}/all?type=4&show.id=${batch.map((show) => show.ratingKey).join(",")}&X-Plex-Container-Start=0&X-Plex-Container-Size=${size}&${EPISODE_LISTING_TRIM}`,
        scope,
      )
    } catch {
      return
    }
    const rows = mc.Metadata || []
    if (
      typeof mc.totalSize === "number" &&
      mc.totalSize !== rows.length
    )
      return
    const grouped = new Map<string, PlexMetadata[]>()
    for (const row of rows) {
      const show = String(row.grandparentRatingKey ?? "")
      if (!wanted.has(show) || row.type !== "episode")
        return
      const list = grouped.get(show) ?? []
      list.push(row)
      grouped.set(show, list)
    }
    for (const [key, list] of grouped) {
      const { leafCount } = defined(wanted.get(key))
      if (leafCount != null && leafCount !== list.length)
        continue
      into.set(key, list)
    }
  })
}

/**
 * A client that reads each path once and keeps each successful answer, for the life of one
 * lineup. The collection reads go through it, so the draw gets the answer the prefetch read,
 * and two collections in one section share that section's list. A failed read is not kept, so
 * the draw reads that path itself, as it did before.
 */
function keptReads(client: PlexClient): {
  reader: PlexClient
  kept: Map<string, PlexMediaContainer>
} {
  const reads = new Map<
    string,
    Promise<PlexMediaContainer>
  >()
  const kept = new Map<string, PlexMediaContainer>()
  return {
    kept,
    reader: {
      container(path, token = null) {
        const key = `${token ?? ""}\n${path}`
        let read = reads.get(key)
        if (!read) {
          read = Promise.resolve(
            client.container(path, token),
          )
          reads.set(key, read)
          read.then(
            (answer) => kept.set(key, answer),
            () => reads.delete(key),
          )
        }
        return read
      },
      accountToken: (uuid) => client.accountToken(uuid),
    },
  }
}

/**
 * Read each collection entry's collection and its members, as `collectionItems` in
 * `engine/resolve.ts` reads them: the queue's sections in turn until one has the collection.
 * The members returned are the ones the draw goes on to read: those at or after the entry's
 * `start` member, in the entry's own member order.
 */
async function collectionReads(
  client: PlexClient,
  cfg: ResolveCfg,
  entries: readonly CollectionEntry[],
  scope: string | null,
): Promise<{
  kept: Map<string, PlexMediaContainer>
  members: PlexMetadata[]
}> {
  const { reader, kept } = keptReads(client)
  const members = await mapLimit(
    entries,
    READS_AT_ONCE,
    async (entry) => {
      for (const section of resolveSections(cfg)) {
        if (section == null) continue
        const key = await findCollection(
          reader,
          section,
          entry.collection,
          scope,
        )
        if (!key) continue
        const children = orderCollectionChildren(
          await collectionChildren(reader, key, scope),
          entry.collectionOrder ?? [],
        )
        const floor = startMemberIndex(
          children,
          entry.start ?? null,
        )
        return floor > 0 ? children.slice(floor) : children
      }
      return []
    },
  )
  return { kept, members: members.flat() }
}

export async function queueMetadataClient(
  client: PlexClient,
  entries: readonly QueueEntry[],
  token: string | null | undefined,
  cfg: ResolveCfg | null = null,
): Promise<PlexClient> {
  const home = entries.filter((entry) => !entry.plexServer)
  const keys = [
    ...new Set(
      home
        .filter((entry) => !entry.collection)
        .map((entry) => entry.ratingKey)
        .filter(isNumericKey),
    ),
  ]
  const collectionEntries = cfg
    ? home.filter((entry): entry is CollectionEntry =>
        Boolean(entry.collection),
      )
    : []
  if (keys.length < 2 && !collectionEntries.length)
    return client
  const metadata = new Map<string, PlexMetadata>()
  const episodes = new Map<string, PlexMetadata[]>()
  const scope = token ?? null
  const [, collections] = await Promise.all([
    keys.length < 2
      ? Promise.resolve()
      : metadataRows(client, keys, scope, metadata),
    cfg && collectionEntries.length
      ? collectionReads(
          client,
          cfg,
          collectionEntries,
          scope,
        )
      : Promise.resolve({
          kept: new Map<string, PlexMediaContainer>(),
          members: [],
        }),
  ])
  // A skipped member is never read by the draw, so it is not read here either.
  const skipped = cfg ? skippedKeys(cfg) : new Set()
  const shows = new Map<string, ShowRef>()
  const memberMovies = new Set<string>()
  for (const row of metadata.values()) {
    const show = row.type === "show" ? showRef(row) : null
    if (show) shows.set(show.ratingKey, show)
  }
  for (const member of collections.members) {
    const key = String(member.ratingKey ?? "")
    if (!isNumericKey(key) || skipped.has(key)) continue
    if (member.type === "show") {
      const show = showRef(member)
      if (show) shows.set(key, show)
    } else if (!metadata.has(key)) memberMovies.add(key)
  }
  await Promise.all([
    shows.size
      ? episodeLists(
          client,
          [...shows.values()],
          scope,
          episodes,
        )
      : Promise.resolve(),
    // `collectionItems` reads each movie member's own watch state at a start.
    memberMovies.size
      ? metadataRows(
          client,
          [...memberMovies],
          scope,
          metadata,
        )
      : Promise.resolve(),
  ])
  return {
    container(path, readToken = null) {
      if (readToken === scope) {
        const leaf = path.match(
          /^\/library\/metadata\/(\d+)(\/allLeaves)?$/,
        )
        if (leaf?.[2]) {
          const list = episodes.get(defined(leaf[1]))
          if (list)
            return {
              Metadata: [...list],
              size: list.length,
            }
        } else if (leaf) {
          const row = metadata.get(defined(leaf[1]))
          if (row) return { Metadata: [row], size: 1 }
        }
      }
      const kept = collections.kept.get(
        `${readToken ?? ""}\n${path}`,
      )
      return kept ?? client.container(path, readToken)
    },
    accountToken: (uuid) => client.accountToken(uuid),
  }
}
