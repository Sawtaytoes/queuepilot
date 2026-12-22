// A lineup holds each playable item once
// (decision `2026-12-21-a-lineup-holds-each-playable-item-once`).
//
// The fixture is invented: one show, a Collection that holds that show and a film, and a second
// show. The show and the Collection read the same history, so both name the same next episode.
import { describe, expect, test } from "vitest"

import type { PlexClient } from "../types.js"
import { playableIdentity } from "./playableIdentity.js"
import {
  describe as describeEntry,
  nextQueue,
  type ResolveCfg,
} from "./resolve.js"

const SHOW = "100"
const OTHER_SHOW = "200"
const FILM = "300"
const COLLECTION = "900"

const episodes = (show: string) =>
  [1, 2, 3, 4].map((episode) => ({
    ratingKey: `${show}${episode}`,
    title: `Episode ${episode}`,
    grandparentTitle:
      show === SHOW ? "Example Show" : "Other Show",
    parentIndex: 1,
    index: episode,
    type: "episode",
    duration: 1_200_000,
    viewCount: 0,
    viewOffset: 0,
  }))

const client: PlexClient = {
  async container(path) {
    if (path.startsWith("/library/sections/1/collections"))
      return {
        Metadata: [
          {
            ratingKey: COLLECTION,
            type: "collection",
            title: "Example Collection",
          },
        ],
      }
    if (
      path === `/library/collections/${COLLECTION}/children`
    )
      return {
        Metadata: [
          {
            ratingKey: SHOW,
            type: "show",
            title: "Example Show",
          },
          {
            ratingKey: FILM,
            type: "movie",
            title: "Example Film",
          },
        ],
      }
    const leaves =
      /^\/library\/metadata\/(\d+)\/allLeaves$/.exec(path)
    if (leaves)
      return { Metadata: episodes(String(leaves[1])) }
    const metadata = /^\/library\/metadata\/(\d+)$/.exec(
      path,
    )
    if (metadata) {
      const ratingKey = String(metadata[1])
      if (ratingKey === FILM)
        return {
          Metadata: [
            {
              ratingKey,
              type: "movie",
              title: "Example Film",
              duration: 6_000_000,
              viewCount: 0,
              viewOffset: 0,
            },
          ],
        }
      return {
        Metadata: [
          {
            ratingKey,
            type: "show",
            title:
              ratingKey === SHOW
                ? "Example Show"
                : "Other Show",
          },
        ],
      }
    }
    return { Metadata: [] }
  },
  async accountToken() {
    return null
  },
}

const reversingRng = {
  shuffle: (items: unknown[]) => {
    items.reverse()
  },
}

const cfg = (extra: Partial<ResolveCfg>): ResolveCfg => ({
  source: "queue",
  kind: "picks",
  queue_sections: [1],
  ...extra,
})

const show = (extra: Record<string, unknown> = {}) =>
  describeEntry({
    ratingKey: SHOW,
    title: "Example Show",
    ...extra,
  })
const collection = (extra: Record<string, unknown> = {}) =>
  describeEntry({
    collection: "Example Collection",
    ...extra,
  })
const otherShow = (extra: Record<string, unknown> = {}) =>
  describeEntry({
    ratingKey: OTHER_SHOW,
    title: "Other Show",
    ...extra,
  })

const lineup = async (
  setCfg: ResolveCfg,
  entries: ReturnType<typeof describeEntry>[],
  watched: string[] = [],
) => {
  const result = await nextQueue(
    client,
    "example",
    setCfg,
    entries,
    new Set(watched),
    null,
    reversingRng,
  )
  return {
    keys: result.play.map((item) => String(item.ratingKey)),
    entries: result.play.map((item) => item.lineupEntryKey),
    result,
  }
}

describe("a lineup holds each playable item once", () => {
  test("an ordered queue gives the shared episode to the first entry, and the entry slot to the next", async () => {
    const { keys, entries } = await lineup(
      cfg({ add_as: "priority", length: 2, episodes: 1 }),
      [show(), collection(), otherShow()],
    )
    expect(keys).toEqual(["1001", "2001"])
    expect(entries).toEqual(["rk:100", "rk:200"])
  })

  test("the Collection keeps the episode when it comes first", async () => {
    const { keys, entries } = await lineup(
      cfg({ add_as: "priority", length: 3, episodes: 1 }),
      [collection(), show(), otherShow()],
      ["1001"],
    )
    expect(keys).toEqual(["1002", "2001"])
    expect(entries).toEqual([
      "title:Collection: Example Collection",
      "rk:200",
    ])
  })

  test("a later entry contributes the rest of its own batch, and resolves no further", async () => {
    const { keys, entries } = await lineup(
      cfg({ add_as: "priority", length: 2 }),
      [collection({ episodes: 1 }), show({ episodes: 3 })],
    )
    expect(keys).toEqual(["1001", "1002", "1003"])
    expect(entries).toEqual([
      "title:Collection: Example Collection",
      "rk:100",
      "rk:100",
    ])
  })

  test("a random pool fills its item length past a shadowed entry", async () => {
    // The reversing shuffle orders the pool Other Show, Collection, Example Show.
    const { keys } = await lineup(
      cfg({ add_as: "random", length: 4, episodes: 2 }),
      [show(), collection(), otherShow()],
    )
    expect(keys).toEqual(["2001", "2002", "1001", "1002"])
  })

  test("shuffled entries never list one item twice", async () => {
    const { keys } = await lineup(
      cfg({ add_as: "random", length: 20, episodes: 3 }),
      [
        show({ item_order: "shuffle" }),
        collection({ item_order: "shuffle" }),
        otherShow({ item_order: "shuffle" }),
      ],
    )
    expect(new Set(keys).size).toBe(keys.length)
    // Other Show leads; the Collection's shuffle reaches the film and the show's last
    // episodes, so Example Show adds only what the Collection did not take.
    expect(keys).toEqual([
      "2004",
      "2003",
      "2002",
      FILM,
      "1004",
      "1003",
      "1002",
    ])
  })

  test("a Priority entry keeps the item ahead of the Random pool", async () => {
    const { keys, entries } = await lineup(
      cfg({ add_as: "random", length: 3, episodes: 1 }),
      [
        collection(),
        show({ placement: "priority" }),
        otherShow(),
      ],
    )
    expect(keys[0]).toBe("1001")
    expect(entries[0]).toBe("rk:100")
    expect(new Set(keys).size).toBe(keys.length)
  })

  test("names the entries it left out, and spends no lead window on them", async () => {
    const { result } = await lineup(
      cfg({ add_as: "random", length: 12, episodes: 1 }),
      [
        show({ placement: "priority", lead: "once" }),
        collection({ placement: "priority", lead: "once" }),
      ],
    )
    expect(
      result.play.map((item) => item.ratingKey),
    ).toEqual(["1001"])
    expect(result.shadowed).toEqual([
      "title:Collection: Example Collection",
    ])
    expect(result.remaining).toBe(2)
    expect(result.newlyDone).toEqual([])
    expect(result.led).toEqual(["rk:100"])
    expect(result.ledItems).toEqual({ "rk:100": ["1001"] })
  })

  test("two lines that play different windows of one film both stay", async () => {
    const line = (id: string, from: number, to: number) =>
      describeEntry({
        id,
        ratingKey: FILM,
        title: "Example Film",
        start: { position_ms: from },
        end: { position_ms: to },
      })
    const { keys, entries } = await lineup(
      cfg({ add_as: "priority", length: 2 }),
      [line("a", 0, 60_000), line("b", 60_000, 120_000)],
    )
    expect(keys).toEqual([FILM, FILM])
    expect(entries).toEqual(["id:a", "id:b"])
  })

  test("two windows of one film are two items", () => {
    const film = { ratingKey: FILM }
    expect(
      playableIdentity({
        ...film,
        sectionStartMs: 0,
        sectionEndMs: 60_000,
      }),
    ).not.toBe(
      playableIdentity({
        ...film,
        sectionStartMs: 60_000,
        sectionEndMs: 120_000,
      }),
    )
    expect(playableIdentity(film)).not.toBe(
      playableIdentity({
        ...film,
        sectionStartMs: 0,
        sectionEndMs: 60_000,
      }),
    )
  })

  test("one rating key on two servers is two items", () => {
    expect(playableIdentity({ ratingKey: "1" })).not.toBe(
      playableIdentity({
        ratingKey: "1",
        plexServer: "remote",
      }),
    )
  })
})
