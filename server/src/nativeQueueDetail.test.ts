import { describe, expect, test } from "vitest"
import {
  assembleFullQueue,
  type ExpandedEntry,
  FULL_QUEUE_MAX_ITEMS,
  fillDurations,
  fillYears,
  spliceStart,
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

  test("a lineup item no listed copy holds is listed in a lineup group with no entry key", () => {
    // A shuffled shared-server show picked an episode its play count keeps out of the listing.
    const full = assembleFullQueue(
      "watch",
      "home",
      [entry("garden", [item("101"), item("102")])],
      [
        {
          ...play("109", "garden"),
          title: "Episode 109",
          season: 1,
          episode: 9,
          duration: 1_440_000,
        },
        play("101", "garden"),
        play("555"),
      ],
      { isLineupShuffled: true },
    )
    expect(lineupOf(full)).toEqual([
      "null/109",
      "garden/101",
      "null/555",
    ])
    const group = full.entries.find(
      (value) => value.entryKey === null,
    )
    // No entry key: the TV offers no start from these, which the server could not find.
    expect(group).toMatchObject({
      type: "lineup",
      lane: null,
    })
    expect(group?.items[0]).toMatchObject({
      ratingKey: "109",
      type: "episode",
      season: 1,
      episode: 9,
      isNext: true,
      canMarkWatched: false,
    })
    expect(full.lineup.count).toBe(3)
  })

  test("an item named for an entry that does not list it never takes another entry's copy", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("other", [item("101")]),
        entry("garden", [item("102")]),
      ],
      [play("101", "garden")],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual(["null/101"])
    expect(
      full.entries.find(
        (value) => value.entryKey === "other",
      )?.items[0]?.lineupIndex,
    ).toBeNull()
  })

  test("a provider-history pick is marked on the entry the engine stamped, with its window", () => {
    // Two copies of one film: the Random copy is listed first, the Priority copy leads.
    const random = entry("random-copy", [item("101")])
    const priority = entry("priority-copy", [
      { ...item("101"), section: { startMs: 1, endMs: 2 } },
    ])
    const full = assembleFullQueue(
      "watch",
      "home",
      [random, priority],
      [
        {
          ...play("101"),
          lineupEntryKey: "priority-copy",
          sectionStartMs: 600_000,
          sectionEndMs: 900_000,
        } as never,
      ],
      { isLineupShuffled: false },
    )
    expect(lineupOf(full)).toEqual(["priority-copy/101"])
    expect(
      full.entries.find(
        (value) => value.entryKey === "priority-copy",
      )?.items[0]?.section,
    ).toEqual({ startMs: 600_000, endMs: 900_000 })
  })

  test("a lineup item takes the engine's window, and its entry's other items take none", () => {
    // A shuffled show: the engine drew E2 first and stamped the window there.
    const show = entry("garden", [
      { ...item("101"), section: { startMs: 5, endMs: 6 } },
      item("102"),
    ])
    const full = assembleFullQueue(
      "watch",
      "home",
      [show],
      [
        {
          ...play("102", "garden"),
          sectionStartMs: 60_000,
          sectionEndMs: null,
        } as never,
      ],
      { isLineupShuffled: true },
    )
    const [first, second] = full.entries[0]?.items ?? []
    expect(first?.section).toBeNull()
    expect(second?.section).toEqual({
      startMs: 60_000,
      endMs: null,
    })
  })

  test("a start from a chosen item plays the window its row showed", () => {
    // The listing guessed E1 for the window; the engine drew E2 first and stamped it there.
    const show = entry("garden", [
      { ...item("101"), section: { startMs: 5, endMs: 6 } },
      item("102"),
    ])
    const shown = [
      {
        ...play("102", "garden"),
        sectionStartMs: 60_000,
        sectionEndMs: 120_000,
      } as never,
    ]
    for (const mode of ["only", "continue"] as const) {
      const [head] = spliceStart(
        show,
        { entryKey: "garden", ratingKey: "102", mode },
        shown,
      )
      expect(head).toMatchObject({
        ratingKey: "102",
        sectionStartMs: 60_000,
        sectionEndMs: 120_000,
      })
      const [other] = spliceStart(
        show,
        { entryKey: "garden", ratingKey: "101", mode },
        shown,
      )
      expect(other).not.toHaveProperty("sectionStartMs")
    }
  })

  test("starting one copy of a file keeps another entry's copy in the lineup", () => {
    const first = entry("clip-a", [item("101")])
    const lineup = [
      {
        ...play("101", "clip-a"),
        sectionStartMs: 10_000,
      } as never,
      {
        ...play("101", "clip-b"),
        sectionStartMs: 30_000,
      } as never,
    ]
    const started = spliceStart(
      first,
      {
        entryKey: "clip-a",
        ratingKey: "101",
        mode: "continue",
      },
      lineup,
    )
    expect(
      started.map(
        (value) =>
          (value as { sectionStartMs?: number })
            .sectionStartMs,
      ),
    ).toEqual([10_000, 30_000])
  })

  test("a start from an overlapping entry plays each episode once", () => {
    // A show and a Collection that holds it. The lineup names the episodes for one of them, and
    // the viewer starts from the other one's row.
    const all = ["101", "102", "103"]
    const other = play("201", "other-show")
    for (const [owner, chosen] of [
      ["show", "collection"],
      ["collection", "show"],
    ] as const) {
      const started = spliceStart(
        entry(
          chosen,
          all.map((key) => item(key)),
        ),
        {
          entryKey: chosen,
          ratingKey: "102",
          mode: "continue",
        },
        [...all.map((key) => play(key, owner)), other],
      )
      // 101 came before the pick, so it waits for a later sitting.
      expect(
        started.map((value) => value.ratingKey),
      ).toEqual(["102", "103", "201"])
    }
  })

  test("a start keeps another entry's replay of an episode this entry has watched", () => {
    const started = spliceStart(
      entry("show", [item("101", "watched"), item("102")]),
      {
        entryKey: "show",
        ratingKey: "102",
        mode: "continue",
      },
      [play("102", "show"), play("101", "shuffled")],
    )
    expect(started.map((value) => value.ratingKey)).toEqual(
      ["102", "101"],
    )
  })

  test("a film without a length takes the one Plex's metadata read returned", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [
        entry("film", [
          {
            ...item("301"),
            type: "movie",
            durationMs: null,
          },
        ]),
        entry("show", [item("101")]),
      ],
      [play("301"), play("101")],
      { isLineupShuffled: false },
    )
    fillDurations(
      full,
      new Map([
        [":301", 7_200_000],
        [":101", 9],
      ]),
    )
    const lengths = full.entries.flatMap((value) =>
      value.items.map((listed) => listed.durationMs),
    )
    // The episode keeps its own length; only the missing one is filled.
    expect(lengths).toEqual([7_200_000, 1_440_000])
  })

  test("every listed item takes its release year from the metadata read", () => {
    const full = assembleFullQueue(
      "watch",
      "home",
      [entry("show", [item("101"), item("102")])],
      [play("101")],
      { isLineupShuffled: false },
    )
    // Assembled without a year; the read fills the ones Plex knows.
    expect(
      full.entries.flatMap((value) =>
        value.items.map((listed) => listed.year),
      ),
    ).toEqual([null, null])
    fillYears(full, new Map([[":101", 2004]]))
    expect(
      full.entries.flatMap((value) =>
        value.items.map((listed) => listed.year),
      ),
    ).toEqual([2004, null])
  })

  test("the layout follows the whole content, not only what fits under the cap", () => {
    const films = Array.from(
      { length: 1_050 },
      (_, index) => ({
        ...item(String(5000 + index)),
        type: "movie",
      }),
    )
    const episodes = Array.from(
      { length: 1_001 },
      (_, index) => item(String(10_000 + index)),
    )
    const full = assembleFullQueue(
      "watch",
      "home",
      [entry("films", films), entry("show", episodes)],
      [
        play("5000"),
        ...episodes.map((episode) =>
          play(episode.ratingKey),
        ),
      ],
      { isLineupShuffled: false },
    )
    expect(full.isTruncated).toBe(true)
    expect(full.layout).toBe("grid")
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
