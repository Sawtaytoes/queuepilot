import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

// An invented queue whose reset date has passed since it last settled.
const store = vi.hoisted(() => ({
  settledAt: 0 as number | null,
  cleared: 0,
  releaseFirstClear: null as (() => void) | null,
}))

vi.mock("./store/db/queueWatchedReset.js", () => ({
  settlementFor: () =>
    store.settledAt == null
      ? null
      : { settledAt: store.settledAt },
  settle: (_setId: string, atSec: number) => {
    store.settledAt = atSec
  },
}))
vi.mock("./seasonalReset.js", () => ({
  isResetDue: ({ lastResetAt }: { lastResetAt: number }) =>
    lastResetAt < 100
      ? { isDue: true, reason: "seasonal" }
      : { isDue: false },
}))
vi.mock("./queues.js", () => ({
  listSet: async () => {
    // The first clear waits here, as a slow store read would, after its due check.
    if (
      store.cleared === 0 &&
      store.releaseFirstClear == null
    )
      await new Promise<void>((resolve) => {
        store.releaseFirstClear = resolve
      })
    return [{ key: "garden", done: true }]
  },
  clearDone: async () => {},
}))
vi.mock("./store/db/queueEntryHistory.js", () => ({
  clearSet: () => {
    store.cleared += 1
    return 0
  },
}))
vi.mock("./store/db/queueOutsidePlay.js", () => ({
  clearSet: () => {},
}))
vi.mock("./promote.js", () => ({
  clearSetLeads: async () => 0,
}))
vi.mock("./cache.js", () => ({
  bumpGeneration: async () => {},
}))

import { applySeasonalReset } from "./watchedReset.js"

beforeEach(() => {
  store.settledAt = 0
  store.cleared = 0
  store.releaseFirstClear = null
})

describe("the seasonal reset", () => {
  test("runs once when a full queue and a start ask for it together", async () => {
    const cfg = { reset_watched_on: "11-01" }
    const now = new Date(200_000)
    const first = applySeasonalReset("watch", cfg, now)
    const second = applySeasonalReset("watch", cfg, now)
    await vi.waitFor(() =>
      expect(store.releaseFirstClear).not.toBeNull(),
    )
    store.releaseFirstClear?.()
    const results = await Promise.all([first, second])
    expect(store.cleared).toBe(1)
    expect(results[0]).not.toBeNull()
    expect(results[1]).toBeNull()
  })
})
