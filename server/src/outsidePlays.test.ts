import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

import type {
  OutsidePlaysResult,
  Provider,
  ProviderPlay,
  QueueEntry,
} from "./types.js"

// An invented winter queue and an in-memory stand-in for the three tables this touches.
const store = vi.hoisted(() => ({
  entries: [] as QueueEntry[],
  ledger: new Map<
    string,
    { isCompleted: boolean; completedAt: number }
  >(),
  counted: new Map<string, number>(),
  settlement: null as {
    settledAt: number
    reason: string | null
  } | null,
  adopted: null as number | null,
  bumps: 0,
}))

vi.mock("./queues.js", () => ({
  listSet: async () => store.entries,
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
vi.mock("./store/db/queueWatchedReset.js", () => ({
  settlementFor: () => store.settlement,
}))
vi.mock("./store/db/queueEntryHistory.js", () => ({
  progressFor: (_setId: string, entryKey: string) => {
    const rows = new Map<
      string,
      {
        isCompleted: boolean
        positionMs: number
        durationMs: number
      }
    >()
    for (const [key, row] of store.ledger) {
      const [entry, item] = key.split("|")
      if (entry === entryKey && item)
        rows.set(item, {
          isCompleted: row.isCompleted,
          positionMs: 0,
          durationMs: 0,
        })
    }
    return rows
  },
  markCompleted: (
    _setId: string,
    entryKey: string,
    itemKey: string,
    completedAt: number,
  ) => {
    store.ledger.set(`${entryKey}|${itemKey}`, {
      isCompleted: true,
      completedAt,
    })
  },
}))
vi.mock("./store/db/queueOutsidePlay.js", () => ({
  countedPlayIds: () => new Set(store.counted.keys()),
  recordCounted: (
    _setId: string,
    playId: string,
    _itemKey: string,
    viewedAt: number,
  ) => {
    store.counted.set(playId, viewedAt)
  },
  pruneBefore: (_setId: string, since: number) => {
    for (const [id, viewedAt] of store.counted)
      if (viewedAt < since) store.counted.delete(id)
    return 0
  },
  adoptedSince: (_setId: string, nowSec: number) => {
    store.adopted ??= nowSec
    return store.adopted
  },
}))

import {
  countOutsidePlays,
  forgetOutsidePlays,
} from "./outsidePlays.js"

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
    async collectionsOf(itemKey: string) {
      return collections[itemKey] ?? []
    },
  } as unknown as Provider
  return { provider, asked }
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
  store.ledger = new Map()
  store.counted = new Map()
  store.settlement = {
    settledAt: SEASON_START - 3600,
    reason: "adopted",
  }
  store.adopted = null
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
      { 900: ["Shorts"] },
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
    expect([...store.ledger.keys()].sort()).toEqual([
      "rk:101|101",
      "rk:300|301",
      "title:Collection: Shorts|900",
    ])
    expect(
      store.ledger.get("rk:101|101")?.completedAt,
    ).toBe(sec(new Date(2026, 11, 3, 19)))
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
    expect(store.ledger.size).toBe(0)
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
    store.ledger.delete("rk:101|101")
    forgetOutsidePlays()
    const again = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(again.counted).toBe(0)
    expect(store.ledger.has("rk:101|101")).toBe(false)
  })

  test("leaves an existing completion alone rather than restamping it", async () => {
    store.ledger.set("rk:101|101", {
      isCompleted: true,
      completedAt: 7,
    })
    const { provider } = providerWith([
      play("h1", "101", 3),
    ])
    const outcome = await countOutsidePlays("winter", cfg, {
      now: NOW,
      provider,
    })
    expect(outcome.counted).toBe(0)
    expect(
      store.ledger.get("rk:101|101")?.completedAt,
    ).toBe(7)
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
    expect(store.counted.size).toBe(0)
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
