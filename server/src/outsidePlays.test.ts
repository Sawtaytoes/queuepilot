import { DatabaseSync } from "node:sqlite"
import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

import { SCHEMA_SQL } from "./store/schema.generated.js"
import type {
  OutsidePlaysResult,
  Provider,
  ProviderPlay,
  QueueEntry,
} from "./types.js"

// An invented winter queue. The ledger and the settled plays are the REAL store modules over an
// in-memory database, because what they agree on between them is most of what is tested here.
const store = vi.hoisted(() => ({
  entries: [] as QueueEntry[],
  db: null as unknown as DatabaseSync,
  settlement: null as {
    settledAt: number
    reason: string | null
  } | null,
  bumps: 0,
}))

vi.mock("./queues.js", () => ({
  listSet: async () => store.entries,
  clearDone: async () => ({ ok: true }),
}))
vi.mock("./cache.js", () => ({
  bumpGeneration: async () => {
    store.bumps += 1
  },
}))
vi.mock("./providers/index.js", () => ({
  providerFor: () => {
    throw new Error("tests pass their own provider")
  },
}))
vi.mock("./promote.js", () => ({
  clearSetLeads: async () => 0,
}))
vi.mock("./store/db/queueWatchedReset.js", () => ({
  settlementFor: () => store.settlement,
  settle: (
    _setId: string,
    settledAt: number,
    reason: string,
  ) => {
    store.settlement = { settledAt, reason }
  },
}))
vi.mock("./store/db/open.js", async () => {
  const original = await vi.importActual<
    typeof import("./store/db/open.js")
  >("./store/db/open.js")
  return { ...original, bookOfRecord: () => store.db }
})

import {
  countOutsidePlays,
  forgetOutsidePlays,
} from "./outsidePlays.js"
import * as ledger from "./store/db/queueEntryHistory.js"
import { resetQueueWatchedState } from "./watchedReset.js"

/** Every completion this queue holds, as `entry|item`, with the moment it was stamped. */
const completions = () =>
  new Map(
    (
      store.db
        .prepare(
          "SELECT entry_key, item_key, completed_at FROM queue_entry_history WHERE is_completed = 1",
        )
        .all() as {
        entry_key: string
        item_key: string
        completed_at: number
      }[]
    ).map((row) => [
      `${row.entry_key}|${row.item_key}`,
      row.completed_at,
    ]),
  )

const NOW = new Date(2026, 11, 21, 20)
const sec = (date: Date) =>
  Math.floor(date.getTime() / 1000)
const SEASON_START = sec(new Date(2026, 10, 18))

const cfg = {
  source: "queue",
  watch_history: "queue",
  watch_history_profiles: ["Ada", "Grace"],
  reset_watched_on: "01-08",
  season_start: "11-18",
  season_end: "01-07",
}

/** A provider whose history holds `plays`, and which records what it was asked. */
function providerWith(
  plays: ProviderPlay[],
  collections: Record<string, string[]> = {},
) {
  let collectionReads = 0
  const asked: { profiles: string[]; sinceSec: number }[] =
    []
  const provider = {
    id: "plex",
    kind: "plex",
    label: "Plex",
    delivery: "push",
    async outsidePlays(query: {
      profiles: readonly string[]
      sinceSec: number
    }): Promise<OutsidePlaysResult> {
      asked.push({
        profiles: [...query.profiles],
        sinceSec: query.sinceSec,
      })
      return {
        plays: plays.filter(
          (play) => play.viewedAt >= query.sinceSec,
        ),
        unknownProfiles: [],
      }
    },
    async collectionMembers(query: {
      names: readonly string[]
    }) {
      collectionReads += 1
      return new Map(
        query.names.map((name) => [
          name,
          new Set(collections[name] ?? []),
        ]),
      )
    },
  } as unknown as Provider
  return {
    provider,
    asked,
    readsOfCollections: () => collectionReads,
  }
}

const play = (
  id: string,
  itemKey: string,
  day: number,
  parentKeys: string[] = [],
): ProviderPlay => ({
  id,
  itemKey,
  parentKeys,
  viewedAt: sec(new Date(2026, 11, day, 19)),
})

const entry = (
  key: string,
  value: Record<string, unknown>,
): QueueEntry =>
  ({ key, value, done: false }) as unknown as QueueEntry

beforeEach(() => {
  forgetOutsidePlays()
  store.entries = [
    entry("rk:101", { ratingKey: "101", title: "Film A" }),
    entry("rk:102", { ratingKey: "102", title: "Film B" }),
    entry("rk:300", { ratingKey: "300", title: "Show C" }),
    entry("title:Collection: Shorts", {
      collection: "Shorts",
    }),
    entry("rk:104", {
      ratingKey: "104",
      title: "Film D",
      watch_history: "provider",
    }),
    entry("server:remote:rk:105", {
      ratingKey: "105",
      title: "Film E",
      plex_server: "remote",
    }),
  ]
  store.db = new DatabaseSync(":memory:")
  store.db.exec(SCHEMA_SQL)
  store.settlement = {
    settledAt: SEASON_START - 3600,
    reason: "adopted",
  }
  store.bumps = 0
})

describe("counting plays made outside QueuePilot", () => {
  test("marks a movie, an episode and a collection member complete, at the time each was played", async () => {
    const { provider, asked } = providerWith(
      [
        play("h1", "101", 3),
        play("h2", "301", 4, ["310", "300"]),
        play("h3", "900", 5),
      ],
      { Shorts: ["900"] },
    )
    const outcome = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(outcome).toEqual({ counted: 3 })
    expect(asked).toEqual([
      {
        profiles: ["Ada", "Grace"],
        sinceSec: SEASON_START,
      },
    ])
    expect([...completions().keys()].sort()).toEqual([
      "rk:101|101",
      "rk:300|301",
      "title:Collection: Shorts|900",
    ])
    expect(completions().get("rk:101|101")).toBe(
      sec(new Date(2026, 11, 3, 19)),
    )
    expect(store.bumps).toBe(1)
  })

  test("never counts toward a provider-history entry or a shared-server entry", async () => {
    const { provider } = providerWith([
      play("h1", "104", 3),
      play("h2", "105", 3),
    ])
    const outcome = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(outcome.counted).toBe(0)
    expect(completions().size).toBe(0)
  })

  test("never reads a play from before the period", async () => {
    const { provider } = providerWith([
      {
        ...play("h0", "101", 1),
        viewedAt: SEASON_START - 60,
      },
    ])
    expect(
      (
        await countOutsidePlays("winter", cfg, {
          now: NOW,
          provider,
        })
      ).counted,
    ).toBe(0)
  })

  test("counts each play once, so an item marked unwatched in the queue stays unwatched", async () => {
    const { provider } = providerWith([
      play("h1", "101", 3),
    ])
    await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    // The owner marks it unwatched in the queue.
    ledger.clearItem("winter", "rk:101", "101")
    forgetOutsidePlays()
    const again = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(again.counted).toBe(0)
    expect(completions().has("rk:101|101")).toBe(false)
  })

  test("leaves an existing completion alone rather than restamping it", async () => {
    ledger.markCompleted("winter", "rk:101", "101", 7)
    const { provider } = providerWith([
      play("h1", "101", 3),
    ])
    const outcome = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(outcome.counted).toBe(0)
    expect(completions().get("rk:101|101")).toBe(7)
    expect(store.bumps).toBe(0)
  })

  test("leaves a play of a title the queue does not hold uncounted, so adding it later counts it", async () => {
    const { provider } = providerWith([
      play("h1", "777", 3),
    ])
    await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    store.entries.push(
      entry("rk:777", {
        ratingKey: "777",
        title: "Film F",
      }),
    )
    forgetOutsidePlays()
    const later = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(later.counted).toBe(1)
  })

  // Three ways the queue's own history is cleared. The play here was made THROUGH QueuePilot,
  // so the ledger already held it and no count had read its history row yet.
  test.each([
    [
      "Mark unwatched on the TV",
      () => ledger.clearItem("winter", "rk:101", "101"),
    ],
    [
      "undo the latest completion",
      () => ledger.undoLatestCompleted("winter", "rk:101"),
    ],
    [
      "start the entry over",
      () => ledger.clearCompleted("winter", "rk:101"),
    ],
  ])(
    "%s is not undone by a history row nothing had read yet",
    async (_name, clear) => {
      const now = Date.now()
      const watchedAt = Math.floor(now / 1000) - 3600
      const own = {
        id: "h1",
        itemKey: "101",
        parentKeys: [],
        viewedAt: watchedAt,
      }
      const plain = {
        source: "queue",
        watch_history: "queue",
        watch_history_profiles: ["Ada"],
      }
      store.settlement = {
        settledAt: watchedAt - 3600,
        reason: "manual",
      }
      ledger.markCompleted(
        "winter",
        "rk:101",
        "101",
        watchedAt,
      )
      clear()
      const plays = [own]
      const { provider } = providerWith(plays)
      const count = () => {
        forgetOutsidePlays()
        return countOutsidePlays("winter", plain, {
          now: new Date(now),
          provider,
        })
      }
      expect((await count()).counted).toBe(0)
      expect(completions().size).toBe(0)
      // Watched again afterward, it counts again.
      plays.push({
        ...own,
        id: "h2",
        viewedAt: Math.floor(now / 1000) + 60,
      })
      expect((await count()).counted).toBe(1)
    },
  )

  test("an item marked unwatched while the history is being read stays unwatched", async () => {
    const now = Date.now()
    const watchedAt = Math.floor(now / 1000) - 60
    store.settlement = {
      settledAt: watchedAt - 60,
      reason: "manual",
    }
    ledger.markCompleted(
      "winter",
      "rk:101",
      "101",
      watchedAt,
    )
    const provider = {
      id: "plex",
      async outsidePlays() {
        ledger.clearItem("winter", "rk:101", "101")
        return {
          plays: [
            {
              id: "h1",
              itemKey: "101",
              parentKeys: [],
              viewedAt: watchedAt,
            },
          ],
          unknownProfiles: [],
        }
      },
    } as unknown as Provider
    const outcome = await countOutsidePlays(
      "winter",
      {
        source: "queue",
        watch_history: "queue",
        watch_history_profiles: ["Ada"],
      },
      { now: new Date(now), provider },
    )
    expect(outcome.counted).toBe(0)
    expect(completions().size).toBe(0)
  })

  test("a play from this period still counts after a late seasonal reset, though last season's mark was cleared since", async () => {
    // Due 1 November; nothing read the queue until the 6th.
    const late = {
      ...cfg,
      reset_watched_on: "11-01",
      season_start: null,
      season_end: null,
    }
    const { provider } = providerWith([
      {
        ...play("h1", "101", 1),
        viewedAt: sec(new Date(2026, 10, 3, 19)),
      },
    ])
    ledger.markCompleted("winter", "rk:101", "101", 7)
    vi.useFakeTimers({ now: new Date(2026, 10, 5, 12) })
    try {
      ledger.clearCompleted("winter", "rk:101")
    } finally {
      vi.useRealTimers()
    }
    const now = new Date(2026, 10, 6, 18)
    await resetQueueWatchedState("winter", {
      atSec: sec(now),
      reason: "11-01",
    })
    const outcome = await countOutsidePlays(
      "winter",
      late,
      { now, provider },
    )
    expect(outcome.counted).toBe(1)
  })

  test("a rewatch in progress is not completed by the older play's history row", async () => {
    const now = Date.now()
    const watchedAt = Math.floor(now / 1000) - 3600
    store.settlement = {
      settledAt: watchedAt - 60,
      reason: "manual",
    }
    ledger.markCompleted(
      "winter",
      "rk:101",
      "101",
      watchedAt,
    )
    ledger.savePosition(
      "winter",
      "rk:101",
      "101",
      900_000,
      5_400_000,
    )
    const { provider } = providerWith([
      { ...play("h1", "101", 1), viewedAt: watchedAt },
    ])
    await countOutsidePlays(
      "winter",
      {
        source: "queue",
        watch_history: "queue",
        watch_history_profiles: ["Ada"],
      },
      { now: new Date(now), provider },
    )
    expect(
      ledger.progressFor("winter", "rk:101").get("101"),
    ).toEqual({
      isCompleted: false,
      positionMs: 900_000,
      durationMs: 5_400_000,
    })
  })

  test("a reset during the history read is not refilled from the round it cleared", async () => {
    const now = new Date()
    const watchedAt = sec(now) - 60
    store.settlement = {
      settledAt: watchedAt - 60,
      reason: "manual",
    }
    const provider = {
      id: "plex",
      async outsidePlays() {
        await resetQueueWatchedState("winter", {
          reason: "exhausted",
        })
        return {
          plays: [
            {
              id: "h1",
              itemKey: "101",
              parentKeys: [],
              viewedAt: watchedAt,
            },
          ],
          unknownProfiles: [],
        }
      },
    } as unknown as Provider
    const outcome = await countOutsidePlays(
      "winter",
      {
        source: "queue",
        watch_history: "queue",
        watch_history_profiles: ["Ada"],
      },
      { now, provider },
    )
    expect(outcome).toEqual({
      counted: 0,
      skipped: "reset-during-read",
    })
    expect(completions().size).toBe(0)
  })

  test("a reset date adopted during the history read clears nothing, so the plays still count", async () => {
    store.settlement = null
    const { provider } = providerWith([
      play("h1", "101", 3),
    ])
    const read = provider.outsidePlays?.bind(provider)
    provider.outsidePlays = async (query) => {
      store.settlement = {
        settledAt: sec(NOW),
        reason: "adopted",
      }
      return (
        (await read?.(query)) ?? {
          plays: [],
          unknownProfiles: [],
        }
      )
    }
    expect(
      await countOutsidePlays("winter", cfg, {
        now: NOW,
        provider,
      }),
    ).toEqual({ counted: 1 })
  })

  test("a fresh count sees a play made since the last read, and the next draw does too", async () => {
    const plays = [play("h1", "102", 3)]
    const { provider, asked } = providerWith(plays, {
      Shorts: ["101"],
    })
    const count = (isFresh = false) =>
      countOutsidePlays("winter", cfg, {
        now: NOW,
        provider,
        isFresh,
      })
    expect((await count()).counted).toBe(1)
    plays.push(play("h2", "101", 4))
    // A draw reuses the last read for a minute; the end of a play does not.
    expect((await count()).counted).toBe(0)
    expect((await count(true)).counted).toBe(2)
    await count()
    expect(asked).toHaveLength(2)
  })

  test("a fresh count does not settle for one that began before the play ended", async () => {
    const plays: ProviderPlay[] = []
    const { provider } = providerWith(plays)
    const early = countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    const fresh = countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
      isFresh: true,
    })
    expect((await early).counted).toBe(0)
    plays.push(play("h1", "101", 4))
    expect((await fresh).counted).toBe(1)
  })

  test("counts toward a collection that is written in the title", async () => {
    store.entries = [
      entry("title:Collection: Shorts", {
        title: "Collection: Shorts",
      }),
    ]
    const { provider } = providerWith(
      [play("h1", "900", 3)],
      { Shorts: ["900"] },
    )
    expect(
      (
        await countOutsidePlays("winter", cfg, {
          now: NOW,
          provider,
        })
      ).counted,
    ).toBe(1)
  })

  test("reads the collections again when the queue's libraries change", async () => {
    const { provider, readsOfCollections } = providerWith([
      play("h1", "888", 5),
    ])
    for (const queue_sections of [[1], [1], [2]])
      await countOutsidePlays(
        "winter",
        { ...cfg, queue_sections },
        { now: NOW, provider },
      )
    expect(readsOfCollections()).toBe(2)
  })

  test("counts an episode of a show inside a collection, and a film queued both ways toward both entries", async () => {
    const { provider, readsOfCollections } = providerWith(
      [
        play("h1", "501", 3, ["510", "500"]),
        play("h2", "101", 4),
        play("h3", "888", 5),
        play("h4", "889", 6),
      ],
      { Shorts: ["500", "101"] },
    )
    await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect([...completions().keys()].sort()).toEqual([
      "rk:101|101",
      "title:Collection: Shorts|101",
      "title:Collection: Shorts|501",
    ])
    // One read for the queue's collections, however many plays nothing owns.
    expect(readsOfCollections()).toBe(1)
  })

  test("still counts movies and shows when the collections cannot be read", async () => {
    const { provider } = providerWith([
      play("h1", "999", 2),
      play("h2", "101", 3),
    ])
    provider.collectionMembers = async () => {
      throw new Error("404")
    }
    expect(
      (
        await countOutsidePlays("winter", cfg, {
          now: NOW,
          provider,
        })
      ).counted,
    ).toBe(1)
  })

  test("counts a play toward an entry added after another entry counted it", async () => {
    const { provider } = providerWith(
      [play("h1", "900", 3)],
      { Shorts: ["900"] },
    )
    await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    store.entries.push(
      entry("rk:900", {
        ratingKey: "900",
        title: "Film G",
      }),
    )
    forgetOutsidePlays()
    await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect([...completions().keys()].sort()).toEqual([
      "rk:900|900",
      "title:Collection: Shorts|900",
    ])
  })

  test("reads nothing at all when the queue names no profile", async () => {
    const { provider, asked } = providerWith([
      play("h1", "101", 3),
    ])
    const outcome = await countOutsidePlays(
      "winter",
      { ...cfg, watch_history_profiles: [] },
      { now: NOW, provider },
    )
    expect(outcome).toEqual({ counted: 0, skipped: "off" })
    expect(asked).toEqual([])
  })

  test("waits for an owed reset rather than writing what it would clear", async () => {
    store.settlement = {
      settledAt: sec(new Date(2026, 0, 2)),
      reason: "01-08",
    }
    const { provider, asked } = providerWith([
      play("h1", "101", 3),
    ])
    const outcome = await countOutsidePlays("winter", cfg, {
      now: new Date(2027, 0, 9, 12),
      provider,
    })
    expect(outcome.skipped).toBe("reset-due")
    expect(asked).toEqual([])
  })

  test("adopts the first read as the start on a queue with no season and no reset", async () => {
    store.settlement = null
    const { provider, asked } = providerWith([])
    await countOutsidePlays(
      "plain",
      {
        source: "queue",
        watch_history: "queue",
        watch_history_profiles: ["Ada"],
      },
      { now: NOW, provider },
    )
    expect(asked[0]?.sinceSec).toBe(sec(NOW))
  })

  test("never throws when the provider read fails", async () => {
    const provider = {
      id: "plex",
      async outsidePlays() {
        throw new Error("Plex is down")
      },
    } as unknown as Provider
    const outcome = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(outcome).toEqual({
      counted: 0,
      skipped: "failed",
    })
  })
})
