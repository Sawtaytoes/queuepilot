import { describe, expect, test } from "vitest"
import {
  guideItems,
  lengthUnit,
  sittingEnd,
} from "./nativeGuide.js"
import { yearOf } from "./nativeQueueDetail.js"
import type { PlexPlayItem } from "./types.js"

describe("how a guide row's sitting ends", () => {
  test.each([
    // A Playback Length 1 movie queue: one film, then it stops.
    [1, 1, false, "length"],
    // An ordered queue whose head entry is a run of two episodes still stops there.
    [1, 2, false, "length"],
    // An N-episode queue that drew all N.
    [12, 12, false, "length"],
    // A sitting longer than what the queue has left.
    [12, 5, false, "queue"],
    // Longer than one draw, and the queue holds more.
    [20, 12, true, "more"],
    // Infinite and refill queues.
    [null, 12, true, "infinite"],
    [null, 3, false, "infinite"],
    // Nothing to play at all.
    [1, 0, false, "queue"],
    [null, 0, false, "queue"],
  ] as const)(
    "length %s with %s drawn (more: %s) is %s",
    (target, count, hasMore, end) => {
      expect(sittingEnd(target, count, hasMore)).toBe(end)
    },
  )

  test("an ordered queue's draw that stops with fewer entries than its length", () => {
    // Enough items to stop, fewer entries than the length: the queue or the length ends it.
    expect(sittingEnd(3, 3, false, true)).toBe("queue")
    expect(sittingEnd(3, 3, true, true)).toBe("length")
    // Fewer items than the length: the start asks for more.
    expect(sittingEnd(3, 2, true, true)).toBe("more")
    expect(sittingEnd(3, 2, false, true)).toBe("queue")
  })

  test("only an ordered Picks queue counts its length in entries", () => {
    expect(
      lengthUnit({ source: "queue", add_as: "priority" }),
    ).toBe("entries")
    // No kind on disk is the old ordered Movies default.
    expect(lengthUnit({ source: "queue" })).toBe("entries")
    expect(
      lengthUnit({ source: "queue", add_as: "random" }),
    ).toBe("items")
    expect(lengthUnit({ source: "rotation" })).toBe("items")
  })
})

describe("a guide row's items", () => {
  test("keep play order and take the metadata read's length, year, and art", () => {
    const lineup = [
      {
        ratingKey: "11",
        title: "Night Watering",
        show: "Signal Garden",
        season: 1,
        episode: 3,
        type: "episode",
        duration: 1_400_000,
        queueEntryKey: "signal-garden",
      },
      {
        ratingKey: "12",
        title: "Harbor Lights",
        type: "movie",
        plexServer: "shared-server",
        lineupEntryKey: "harbor-lights",
      },
    ] as unknown as PlexPlayItem[]
    const items = guideItems("home-server", lineup, {
      artwork: new Map([
        [
          ":11",
          {
            thumb: "/still",
            parentThumb: "/season",
            grandparentThumb: "/show",
            art: "/backdrop",
          },
        ],
      ]),
      durations: new Map([["shared-server:12", 5_400_000]]),
      years: new Map([
        [":11", 2004],
        ["shared-server:12", 1999],
      ]),
    })
    expect(
      items.map((item) => [
        item.ratingKey,
        item.serverId,
        item.plexServer,
        item.position,
        item.lineupIndex,
        item.isNext,
        item.durationMs,
        item.year,
        item.entryKey,
        item.canMarkWatched,
      ]),
    ).toEqual([
      [
        "11",
        "home-server",
        null,
        0,
        0,
        true,
        1_400_000,
        2004,
        "signal-garden",
        false,
      ],
      [
        "12",
        "shared-server",
        "shared-server",
        1,
        1,
        false,
        5_400_000,
        1999,
        "harbor-lights",
        false,
      ],
    ])
    expect(items[0]?.artwork.grandparentThumb).toBe("/show")
    expect(items[1]?.artwork).toEqual({
      thumb: null,
      parentThumb: null,
      grandparentThumb: null,
      art: null,
    })
  })
})

describe("the release year in Plex metadata", () => {
  test("is the year, else the air date's year, else null", () => {
    expect(yearOf({ year: 1999 })).toBe(1999)
    expect(
      yearOf({ originallyAvailableAt: "2004-10-05" }),
    ).toBe(2004)
    expect(
      yearOf({
        year: 0,
        originallyAvailableAt: "2004-10-05",
      }),
    ).toBe(2004)
    expect(yearOf({ year: "1999" })).toBeNull()
    expect(
      yearOf({ originallyAvailableAt: "soon" }),
    ).toBeNull()
    expect(yearOf({})).toBeNull()
  })
})
