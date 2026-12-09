/**
 * The lineup prefetch reads episode lists, collections, and movie members in batches
 * (decision `2026-12-09-a-lineup-reads-its-episodes-in-batches`). These tests draw the same
 * queues from a fake Plex server twice, once reading every path one at a time and once through
 * the prefetch, and require the same lineup.
 */
import { expect, describe as suite, test } from "vitest"
import { defined } from "../defined.js"
import {
  describe,
  nextQueue,
  type ResolveCfg,
} from "../engine/resolve.js"
import type {
  PlexClient,
  PlexMediaContainer,
  PlexMetadata,
} from "../types.js"
import { queueMetadataClient } from "./queueMetadata.js"

const MOVIES = 1
const SHOWS = 2

interface Fixture {
  movies: PlexMetadata[]
  shows: PlexMetadata[]
  episodes: Map<string, PlexMetadata[]>
  collections: {
    ratingKey: string
    section: number
    title: string
    members: string[]
  }[]
}

const episode = (
  show: string,
  title: string,
  key: string,
  season: number,
  index: number,
  state: { viewCount?: number; viewOffset?: number } = {},
): PlexMetadata => ({
  ratingKey: key,
  type: "episode",
  title: `${title} ${season}x${index}`,
  grandparentTitle: title,
  grandparentRatingKey: show,
  parentIndex: season,
  index,
  duration: 1_200_000,
  originallyAvailableAt: `2001-01-${String(index).padStart(2, "0")}`,
  ...state,
})

function fixture(): Fixture {
  const episodes = new Map<string, PlexMetadata[]>([
    [
      "200",
      [
        episode("200", "Alpha", "2001", 1, 1, {
          viewCount: 1,
        }),
        episode("200", "Alpha", "2002", 1, 2, {
          viewOffset: 60_000,
        }),
        episode("200", "Alpha", "2003", 1, 3),
        episode("200", "Alpha", "2004", 2, 1),
      ],
    ],
    // Two shows with one title, so a listing sorted by show title interleaves their episodes.
    [
      "210",
      [
        episode("210", "Twin", "2101", 1, 1),
        episode("210", "Twin", "2102", 1, 2),
        episode("210", "Twin", "2103", 1, 3),
      ],
    ],
    [
      "220",
      [
        episode("220", "Twin", "2201", 1, 1, {
          viewCount: 2,
        }),
        episode("220", "Twin", "2202", 1, 2),
      ],
    ],
    [
      "230",
      [
        episode("230", "Gamma", "2301", 0, 1),
        episode("230", "Gamma", "2302", 1, 1),
        episode("230", "Gamma", "2303", 1, 2),
      ],
    ],
    ["240", [episode("240", "Delta", "2401", 1, 1)]],
  ])
  const shows = [...episodes.entries()].map(
    ([key, list]) => ({
      ratingKey: key,
      type: "show",
      title: defined(list[0]).grandparentTitle,
      librarySectionID: SHOWS,
      leafCount: list.length,
    }),
  )
  const movies = ["100", "101", "102", "103", "104"].map(
    (key, index) => ({
      ratingKey: key,
      type: "movie",
      title: `Film ${key}`,
      librarySectionID: MOVIES,
      duration: 5_400_000,
      ...(index === 1 ? { viewOffset: 90_000 } : {}),
      ...(index === 2 ? { viewCount: 1 } : {}),
    }),
  )
  return {
    movies,
    shows,
    episodes,
    collections: [
      {
        ratingKey: "300",
        section: MOVIES,
        title: "Films",
        members: ["103", "101", "104"],
      },
      {
        ratingKey: "310",
        section: SHOWS,
        title: "Series Set",
        members: ["230", "210", "240"],
      },
    ],
  }
}

interface Server {
  client: PlexClient
  reads: string[]
  /** Change one answer, as a server that differs from the model would. */
  listing: (
    section: string,
    ids: string[],
    rows: PlexMetadata[],
    size: number,
  ) => PlexMediaContainer
}

/** A fake Plex server over `data`. Every answer is a fresh copy, as a real server's is. */
function server(
  data: Fixture,
  {
    listing = (_section, _ids, rows, size) => ({
      Metadata: rows.slice(0, size),
      totalSize: rows.length,
    }),
  }: Partial<Pick<Server, "listing">> = {},
): Server {
  const reads: string[] = []
  const items = new Map(
    [...data.movies, ...data.shows].map((row) => [
      String(row.ratingKey),
      row,
    ]),
  )
  const answer = (path: string): PlexMediaContainer => {
    const leaves = path.match(
      /^\/library\/metadata\/(\d+)\/allLeaves$/,
    )
    if (leaves)
      return {
        Metadata:
          data.episodes.get(defined(leaves[1])) ?? [],
      }
    const single = path.match(
      /^\/library\/metadata\/(\d+)$/,
    )
    if (single) {
      const row = items.get(defined(single[1]))
      return { Metadata: row ? [row] : [] }
    }
    const byId = path.match(/^\/library\/all\?id=([\d,]+)&/)
    if (byId)
      return {
        Metadata: defined(byId[1])
          .split(",")
          .flatMap((key) => {
            const row = items.get(key)
            return row ? [row] : []
          })
          .reverse(),
      }
    const sectionCollections = path.match(
      /^\/library\/sections\/(\d+)\/collections\?/,
    )
    if (sectionCollections)
      return {
        Metadata: data.collections
          .filter(
            (collection) =>
              String(collection.section) ===
              sectionCollections[1],
          )
          .map((collection) => ({
            ratingKey: collection.ratingKey,
            title: collection.title,
          })),
      }
    const children = path.match(
      /^\/library\/collections\/(\d+)\/children$/,
    )
    if (children) {
      const collection = data.collections.find(
        (row) => row.ratingKey === children[1],
      )
      return {
        Metadata: (collection?.members ?? []).map((key) =>
          defined(items.get(key)),
        ),
      }
    }
    const shows = path.match(
      /^\/library\/sections\/(\d+)\/all\?type=4&show\.id=([\d,]+)&X-Plex-Container-Start=0&X-Plex-Container-Size=(\d+)&/,
    )
    if (shows) {
      const ids = defined(shows[2]).split(",")
      // Plex sorts the listing by show title first, so two shows with one title interleave.
      const rows = ids
        .flatMap((id) =>
          (data.episodes.get(id) ?? []).map(
            (row, position) => ({ row, position }),
          ),
        )
        .sort(
          (left, right) =>
            String(left.row.grandparentTitle).localeCompare(
              String(right.row.grandparentTitle),
            ) ||
            left.position - right.position ||
            Number(left.row.ratingKey) -
              Number(right.row.ratingKey),
        )
        .map(({ row }) => row)
      return listing(
        defined(shows[1]),
        ids,
        rows,
        Number(shows[3]),
      )
    }
    throw new Error(`unexpected read ${path}`)
  }
  return {
    reads,
    listing,
    client: {
      container(path) {
        reads.push(path)
        return structuredClone(answer(path))
      },
      accountToken: () => null,
    },
  }
}

const queue = [
  describe({ ratingKey: "100" }),
  describe({ ratingKey: "200", episodes: 2 }),
  describe({ collection: "Films" }),
  describe({ ratingKey: "210", episodes: 2 }),
  describe({ collection: "Series Set", episodes: 3 }),
  describe({ ratingKey: "220", item_order: "shuffle" }),
  describe({ ratingKey: "102" }),
  describe({ title: "Not In Plex" }),
]

const seededRng = () => {
  let seed = 11
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  return {
    random,
    shuffle: (items: unknown[]) => {
      for (
        let index = items.length - 1;
        index > 0;
        index--
      ) {
        const swap = Math.floor(random() * (index + 1))
        ;[items[index], items[swap]] = [
          items[swap],
          items[index],
        ]
      }
    },
  }
}

const draw = (
  client: PlexClient,
  cfg: ResolveCfg & Record<string, unknown>,
  entries = queue,
) =>
  nextQueue(
    client,
    "fixture",
    cfg,
    entries,
    new Set(["2001", "2201", "103"]),
    "profile-token",
    seededRng(),
    async () => true,
    () => new Map(),
  )

const cfgs: Record<
  string,
  ResolveCfg & Record<string, unknown>
> = {
  ordered: {
    queue_sections: [MOVIES, SHOWS],
    length: 20,
    add_as: "priority",
  },
  random: {
    queue_sections: [MOVIES, SHOWS],
    length: 20,
    add_as: "random",
  },
  skipping: {
    queue_sections: [MOVIES, SHOWS],
    length: 20,
    add_as: "random",
    skipped: ["104", "240", "2003"],
  },
  "shows first": {
    queue_sections: [SHOWS, MOVIES],
    length: 4,
    add_as: "priority",
  },
}

suite("a lineup reads its episodes in batches", () => {
  for (const [name, cfg] of Object.entries(cfgs))
    test(`draws the same lineup as one read per path: ${name}`, async () => {
      const plain = server(fixture())
      const before = await draw(plain.client, cfg)
      const batched = server(fixture())
      const prefetched = await queueMetadataClient(
        batched.client,
        queue,
        "profile-token",
        cfg,
      )
      expect(await draw(prefetched, cfg)).toEqual(before)
      expect(before.play.length).toBeGreaterThan(3)
      // Every episode list, movie, and collection came from the prefetch.
      const reads = batched.reads.join("\n")
      expect(reads).not.toMatch(/allLeaves/)
      expect(reads).not.toMatch(
        /\/library\/metadata\/\d+$/m,
      )
      expect(
        batched.reads.filter((path) =>
          path.includes("/children"),
        ),
      ).toHaveLength(2)
      expect(batched.reads.length).toBeLessThan(
        plain.reads.length / 2,
      )
    })

  test("lists each section's shows in one read and keeps each show's own order", async () => {
    const batched = server(fixture())
    const prefetched = await queueMetadataClient(
      batched.client,
      queue,
      "profile-token",
      cfgs.ordered as ResolveCfg,
    )
    const listings = batched.reads.filter((path) =>
      path.includes("show.id="),
    )
    expect(listings).toHaveLength(1)
    const listed = defined(listings[0])
    expect(listed).toMatch(
      /^\/library\/sections\/2\/all\?type=4&show\.id=/,
    )
    expect(
      new URLSearchParams(listed.split("?")[1])
        .get("show.id")
        ?.split(",")
        .sort(),
    ).toEqual(["200", "210", "220", "230", "240"])
    for (const [show, list] of fixture().episodes)
      expect(
        (
          await prefetched.container(
            `/library/metadata/${show}/allLeaves`,
            "profile-token",
          )
        ).Metadata,
      ).toEqual(list)
    // Another profile's read is never answered from this profile's listing.
    const before = batched.reads.length
    await prefetched.container(
      "/library/metadata/200/allLeaves",
      "other-token",
    )
    expect(batched.reads.slice(before)).toEqual([
      "/library/metadata/200/allLeaves",
    ])
  })

  test("reads every show's own list when the server ignores the filter or cuts the answer short", async () => {
    const all = fixture()
    const everyEpisode = [...all.episodes.values()].flat()
    const cases: Server["listing"][] = [
      // The filter is ignored: the listing holds shows nobody asked for.
      (_section, _ids, _rows, size) => ({
        Metadata: [
          ...everyEpisode,
          episode("999", "Other", "9991", 1, 1),
        ].slice(0, size),
        totalSize: everyEpisode.length + 1,
      }),
      // The answer is cut short.
      (_section, _ids, rows) => ({
        Metadata: rows.slice(0, 3),
        totalSize: rows.length,
      }),
      // The listing is not episodes.
      (_section, ids) => ({
        Metadata: ids.map((id) => ({
          ratingKey: id,
          type: "show",
          grandparentRatingKey: id,
        })),
      }),
    ]
    for (const listing of cases) {
      const plain = server(fixture())
      const before = await draw(
        plain.client,
        cfgs.random as ResolveCfg,
      )
      const batched = server(fixture(), { listing })
      const prefetched = await queueMetadataClient(
        batched.client,
        queue,
        "profile-token",
        cfgs.random,
      )
      expect(
        await draw(prefetched, cfgs.random as ResolveCfg),
      ).toEqual(before)
      // Each show is read as the draw reads it, one at a time.
      const leafReads = (reads: string[]) =>
        reads.filter((path) => path.endsWith("/allLeaves"))
      expect(leafReads(batched.reads)).toEqual(
        leafReads(plain.reads),
      )
    }
  })

  test("reads a show's own list when its listed episodes do not match its episode count", async () => {
    const data = fixture()
    const gamma = defined(
      data.shows.find((show) => show.ratingKey === "230"),
    )
    gamma.leafCount = 4
    const batched = server(data)
    const prefetched = await queueMetadataClient(
      batched.client,
      queue,
      "profile-token",
      cfgs.random,
    )
    const plain = server(data)
    expect(
      await draw(prefetched, cfgs.random as ResolveCfg),
    ).toEqual(
      await draw(plain.client, cfgs.random as ResolveCfg),
    )
    expect(
      batched.reads.filter((path) =>
        path.endsWith("/allLeaves"),
      ),
    ).toEqual(["/library/metadata/230/allLeaves"])
  })

  test("a failed read is read again by the draw, and an answer is never kept for the next lineup", async () => {
    const data = fixture()
    let isFailing = true
    const failing = server(data)
    const client: PlexClient = {
      container(path, token) {
        if (
          isFailing &&
          (path.includes("show.id=") ||
            path.includes("/children") ||
            path.startsWith("/library/all"))
        ) {
          failing.reads.push(`failed ${path}`)
          throw new Error("unavailable")
        }
        return failing.client.container(path, token)
      },
      accountToken: () => null,
    }
    const prefetched = await queueMetadataClient(
      client,
      queue,
      "profile-token",
      cfgs.random,
    )
    isFailing = false
    const plain = server(fixture())
    expect(
      await draw(prefetched, cfgs.random as ResolveCfg),
    ).toEqual(
      await draw(plain.client, cfgs.random as ResolveCfg),
    )
    expect(
      failing.reads.filter((path) =>
        path.endsWith("/allLeaves"),
      ).length,
    ).toBeGreaterThan(0)
    // A later lineup reads Plex again and sees what changed.
    defined(data.episodes.get("240")).push(
      episode("240", "Delta", "2402", 1, 2),
    )
    defined(
      data.shows.find((show) => show.ratingKey === "240"),
    ).leafCount = 2
    const next = await queueMetadataClient(
      failing.client,
      queue,
      "profile-token",
      cfgs.random,
    )
    expect(
      (
        await next.container(
          "/library/metadata/240/allLeaves",
          "profile-token",
        )
      ).Metadata?.map((row) => row.ratingKey),
    ).toEqual(["2401", "2402"])
  })

  test("two entries of one collection, and two collections of one section, share a read", async () => {
    const data = fixture()
    data.collections.push({
      ratingKey: "301",
      section: MOVIES,
      title: "More Films",
      members: ["100"],
    })
    const batched = server(data)
    await queueMetadataClient(
      batched.client,
      [
        describe({ collection: "Films" }),
        describe({ id: "again", collection: "films " }),
        describe({ collection: "More Films" }),
      ],
      "profile-token",
      { queue_sections: [MOVIES] },
    )
    expect(
      batched.reads.filter((path) =>
        path.includes("/collections?"),
      ),
    ).toEqual([
      "/library/sections/1/collections?X-Plex-Container-Size=1000",
    ])
    expect(
      batched.reads.filter((path) =>
        path.includes("/children"),
      ),
    ).toEqual([
      "/library/collections/300/children",
      "/library/collections/301/children",
    ])
  })

  test("reads only the members the draw reads: none before a start member, and none the queue skips", async () => {
    const list = [
      describe({ ratingKey: "100" }),
      describe({ ratingKey: "102" }),
      describe({
        collection: "Series Set",
        start: { series: "210" },
      }),
      describe({
        collection: "Films",
        collection_order: ["104", "103", "101"],
        start: { series: "103" },
      }),
    ]
    const cfg = {
      ...cfgs.random,
      skipped: ["101", "240"],
    }
    const plain = server(fixture())
    const before = await draw(plain.client, cfg, list)
    const batched = server(fixture())
    const prefetched = await queueMetadataClient(
      batched.client,
      list,
      "profile-token",
      cfg,
    )
    expect(await draw(prefetched, cfg, list)).toEqual(
      before,
    )
    const listed = batched.reads
      .filter((path) => path.includes("show.id="))
      .flatMap(
        (path) =>
          new URLSearchParams(path.split("?")[1])
            .get("show.id")
            ?.split(",") ?? [],
      )
    // 230 is before the start member, and 240 is skipped.
    expect(listed).toEqual(["210"])
    const rows = batched.reads
      .filter((path) => path.startsWith("/library/all"))
      .flatMap(
        (path) =>
          new URLSearchParams(path.split("?")[1])
            .get("id")
            ?.split(",") ?? [],
      )
      .sort()
    // 104 is before the start member in the entry's own order, and 101 is skipped.
    expect(rows).toEqual(["100", "102", "103"])
    expect(
      batched.reads.filter((path) =>
        path.endsWith("/allLeaves"),
      ),
    ).toEqual([])
  })

  test("adds no reads to a queue it cannot batch", async () => {
    const client: PlexClient = {
      container: () => {
        throw Error("unexpected read")
      },
      accountToken: () => null,
    }
    for (const list of [
      [],
      [describe({ ratingKey: "1" })],
      [describe({ title: "Only A Title" })],
      [
        describe({
          collection: "Remote",
          plex_server: "remote",
        }),
      ],
    ])
      expect(
        await queueMetadataClient(
          client,
          list,
          null,
          cfgs.random,
        ),
      ).toBe(client)
  })
})
