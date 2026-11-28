import { describe, expect, test } from "vitest"
import {
  assembleFullQueue,
  type ExpandedEntry,
  FULL_QUEUE_MAX_ITEMS,
} from "./nativeQueueDetail.js"
import type { PlexPlayItem } from "./types.js"

// Invented entries: tonight's lineup as the TV's Up next reads it, through `lineupIndex`.
const item = (
  ratingKey: string,
  state:
    | "watched"
    | "in_progress"
    | "unwatched" = "unwatched",
): ExpandedEntry["items"][number] => ({
  ratingKey,
  plexServer: null,
  title: `Episode ${ratingKey}`,
  type: "episode",
  show: "Signal Garden",
  season: 1,
  episode: Number(ratingKey) % 100,
  isSpecial: false,
  durationMs: 1_440_000,
  state,
  offsetMs: 0,
  section: null,
  canMarkWatched: true,
})

const entry = (
  key: string,
  items: ExpandedEntry["items"],
): ExpandedEntry =>
  ({
    desc: { key, title: key },
    title: key,
    type: "show",
    lane: "random",
    watchHistory: "queue",
    isUnresolved: false,
    items,
  }) as unknown as ExpandedEntry

const play = (
  ratingKey: string,
  queueEntryKey?: string,
): PlexPlayItem =>
  ({
    ratingKey,
    ...(queueEntryKey ? { queueEntryKey } : {}),
  }) as PlexPlayItem

const lineupOf = (
  full: ReturnType<typeof assembleFullQueue>,
): string[] =>
  full.entries
    .flatMap((value) =>
      value.items.map((listed) => ({
        at: listed.lineupIndex,
        key: `${value.entryKey}/${listed.ratingKey}`,
      })),
    )
    .filter((listed) => listed.at != null)
    .sort(
      (left, right) => Number(left.at) - Number(right.at),
    )
    .map((listed) => listed.key)

describe("the full queue's lineup marks", () => {
  test("an item two entries hold is marked on the entry the lineup names", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("first", [item("101", "watched")]),
        entry("second", [item("101")]),
      ],
      [play("101", "second")],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual(["second/101"])
  })

  test("without a named entry, the copy that is not watched is marked", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("first", [item("101", "watched")]),
        entry("second", [item("101", "in_progress")]),
      ],
      [play("101")],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual(["second/101"])
    expect(
      full.entries.find(
        (value) => value.entryKey === "second",
      )?.items[0]?.isNext,
    ).toBe(true)
  })

  test("an unnamed copy cannot take the entry a later lineup item names", () => {
    // The engine plays the provider copy first, unnamed, then the queue-owned copy by name.
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("owned", [item("101")]),
        entry("provider", [item("101")]),
      ],
      [play("101"), play("101", "owned")],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual([
      "provider/101",
      "owned/101",
    ])
    expect(
      full.entries.map((value) => value.entryKey),
    ).toEqual(["provider", "owned"])
  })

  test("one file listed twice still marks each copy once", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("first", [item("101")]),
        entry("second", [item("101")]),
      ],
      [play("101"), play("101")],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual([
      "first/101",
      "second/101",
    ])
  })

  test("the item cap never drops an item of tonight's lineup, and still bounds the list", () => {
    const long = Array.from(
      { length: FULL_QUEUE_MAX_ITEMS + 5 },
      (_, index) => item(String(1000 + index)),
    )
    const full = assembleFullQueue(
      "watch",
      "home",
      [entry("long", long), entry("later", [item("101")])],
      [play("1000"), play("101")],
      { isLineupShuffled: true },
    )
    expect(full.isTruncated).toBe(true)
    expect(lineupOf(full)).toEqual([
      "long/1000",
      "later/101",
    ])
    expect(
      full.entries.flatMap((value) => value.items).length,
    ).toBe(FULL_QUEUE_MAX_ITEMS)
    expect(full.lineup).toEqual({
      count: 2,
      endPosition: FULL_QUEUE_MAX_ITEMS - 1,
    })
  })
})
