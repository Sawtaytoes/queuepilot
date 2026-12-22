import { expect, test } from "vitest"

import {
  findTile,
  hasMember,
  storedMembers,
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

const tilesOf = (stored: unknown[]): ChannelMember[] =>
  stored.map((raw, index) => ({
    childCount: null,
    index,
    nextEp: null,
    ratingKey: null,
    raw,
    resolved: true,
    start: null,
    title: `Member ${index}`,
    type: null,
    year: null,
  }))

/** The tiles in screen order, which is not the stored order. */
const tiles = () => tilesOf(STORED).reverse()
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
  const after = tilesOf([
    "704",
    "701",
    { ratingKey: "702", weight: 2 },
  ])

  expect(findTile(after, old)?.index).toBe(2)
  expect(findTile(tilesOf(["701"]), old)).toBeNull()
})

test("of two equal entries, the one at the same index is the one meant", () => {
  const twice = tilesOf(["701", "701"])

  expect(findTile(twice, tileOf(twice, 1))?.index).toBe(1)
})

test("a member is not mistaken for another kind of entry with the same words", () => {
  const collection = tileOf(
    tilesOf([
      { collection: "Placeholder", title: "Tidepool" },
    ]),
    0,
  )

  expect(
    findTile(
      tilesOf(["Placeholder", { title: "Tidepool" }]),
      collection,
    ),
  ).toBeNull()
  expect(
    findTile(
      tilesOf(["701", "Collection: Placeholder"]),
      collection,
    )?.index,
  ).toBe(1)
  // A title that is only digits is not a library key.
  expect(
    findTile(
      tilesOf(["1917"]),
      tileOf(tilesOf([{ title: "1917" }]), 0),
    ),
  ).toBeNull()
})

test("the same member twice is told apart by what is stored with it", () => {
  const before = tilesOf([
    { episodes: 1, ratingKey: "701" },
    { episodes: 3, ratingKey: "701" },
  ])
  const after = tilesOf(["704", ...storedMembers(before)])

  expect(findTile(after, tileOf(before, 1))?.index).toBe(2)
})

test("a member counts as there already in every way it can be stored", () => {
  const tiles = tilesOf([
    { ratingKey: "701", title: "Drift Harbor", weight: 2 },
    { title: "Collection: Placeholder", weight: 2 },
  ])

  expect(hasMember(tiles, { ratingKey: "701" })).toBe(true)
  expect(hasMember(tiles, "collection: placeholder")).toBe(
    true,
  )
  expect(hasMember(tiles, { ratingKey: "702" })).toBe(false)
})
