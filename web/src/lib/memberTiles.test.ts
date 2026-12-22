import { expect, test } from "vitest"

import {
  findTile,
  storedMembers,
  unreadTiles,
  withoutTile,
  withStart,
  withWeight,
} from "./memberTiles"
import type { ChannelMember } from "./types"

const STORED = [
  "701",
  { ratingKey: "702", title: "Drift Harbor" },
  "Collection: Placeholder",
]

/** The tiles in screen order, which is not the stored order. */
const tiles = () => unreadTiles(STORED).reverse()
const tileOf = (from: ChannelMember[], index: number) => {
  const tile = from.find((each) => each.index === index)

  if (!tile) throw new Error(`no tile ${index}`)

  return tile
}

test("the list to save is the stored order, whatever the screen order is", () => {
  expect(storedMembers(tiles())).toEqual(STORED)
})

test("a removed tile takes its own entry, and the next one still addresses its own", () => {
  const before = tiles()
  const once = withoutTile(before, tileOf(before, 0))

  expect(storedMembers(once)).toEqual(STORED.slice(1))
  expect(
    storedMembers(withoutTile(once, tileOf(once, 0))),
  ).toEqual(["Collection: Placeholder"])
  // The tiles it was given are unchanged: a pending save can still hold them.
  expect(storedMembers(before)).toEqual(STORED)
})

test("a weight or a start promotes a plain entry, and 1 or none takes the key off again", () => {
  const before = tiles()
  const heavy = withWeight(before, tileOf(before, 0), 3)

  expect(storedMembers(heavy)[0]).toEqual({
    ratingKey: "701",
    weight: 3,
  })
  expect(
    storedMembers(
      withWeight(heavy, tileOf(heavy, 0), 1),
    )[0],
  ).toEqual({ ratingKey: "701" })

  const started = withStart(before, tileOf(before, 2), {
    season: 2,
  })

  expect(storedMembers(started)[2]).toEqual({
    start: { season: 2 },
    title: "Collection: Placeholder",
  })
  expect(tileOf(started, 2).start).toEqual({ season: 2 })
})

test("a tile from before a re-read finds its member at the new index, or nothing", () => {
  const old = tileOf(tiles(), 1)
  const after = unreadTiles([
    "704",
    "701",
    { ratingKey: "702", weight: 2 },
  ])

  expect(findTile(after, old)?.index).toBe(2)
  expect(findTile(unreadTiles(["701"]), old)).toBeNull()
})

test("of two equal entries, the one at the same index is the one meant", () => {
  const twice = unreadTiles(["701", "701"])

  expect(findTile(twice, tileOf(twice, 1))?.index).toBe(1)
})
