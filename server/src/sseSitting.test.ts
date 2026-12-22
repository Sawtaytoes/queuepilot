import { expect, test, vi } from "vitest"
import { defined } from "./defined.js"
import type {
  NowPlaying,
  PublishedSessionState,
} from "./types.js"

const hooks = vi.hoisted(() => ({
  now: null as
    | ((now: NowPlaying | null) => Promise<void>)
    | null,
  state: null as
    | ((state: PublishedSessionState | null) => void)
    | null,
  context: vi.fn(),
  cached: null as NowPlaying | null,
  player: "test-player",
}))
vi.mock("./mqttc.js", () => ({
  lastState: () => ({
    deviceId: hooks.player,
    set: "sample",
  }),
  lastNowPlaying: () => hooks.cached,
  onState: (fn: typeof hooks.state) => {
    hooks.state = fn
  },
  onNowPlaying: (fn: typeof hooks.now) => {
    hooks.now = fn
  },
}))
vi.mock("./session.js", () => ({
  SESSION: {
    sittingId: 1,
    isPreparing: false,
    queue: [],
    set: "sample",
  },
}))
vi.mock("./store/index.js", () => ({
  store: { watchTargets: () => [] },
}))
vi.mock("./plex.js", () => ({
  playingContext: hooks.context,
}))
vi.mock("./cache.js", () => ({
  dropLeaves: vi.fn(),
  bumpGeneration: vi.fn(),
}))
vi.mock("./warm.js", () => ({ kick: vi.fn() }))

import { observeNativeEvent } from "./nativeNowPlaying.js"
import { SESSION } from "./session.js"
import {
  lastNow,
  nowSnapshot,
  startLiveUpdates,
  withContext,
} from "./sse.js"

startLiveUpdates()
test("keeps retained telemetry enrichment through an unchanged startup state event", async () => {
  let release!: (value: null) => void
  hooks.context.mockImplementationOnce(
    () =>
      new Promise<null>((resolve) => {
        release = resolve
      }),
  )
  const pending = defined(hooks.now)({
    deviceId: "test-player",
    state: "playing",
    ratingKey: "retained",
    position: 10,
  })
  defined(hooks.state)({
    deviceId: "test-player",
    set: "sample",
  } as PublishedSessionState)
  release(null)
  await pending
  expect(lastNow()?.ratingKey).toBe("retained")
})
test("never restores an old same-player cache through preparation and success state events", async () => {
  hooks.cached = {
    deviceId: "test-player",
    state: "playing",
    ratingKey: "old-episode",
    position: 10,
  }
  hooks.context.mockResolvedValue(null)
  await defined(hooks.now)(hooks.cached)
  expect(lastNow()?.ratingKey).toBe("old-episode")
  SESSION.sittingId += 1
  SESSION.isPreparing = true
  defined(hooks.state)(null)
  expect(lastNow()).toBeNull()
  SESSION.isPreparing = false
  defined(hooks.state)(null)
  expect(lastNow()).toBeNull()
  await defined(hooks.now)({
    deviceId: "test-player",
    state: "playing",
    ratingKey: "new-episode",
    position: 20,
  })
  expect(lastNow()?.ratingKey).toBe("new-episode")
  hooks.cached = null
})
for (const isReplacementSitting of [false, true]) {
  test(`rejects an older enrichment after a newer observation${isReplacementSitting ? " in a replacement sitting on the same player" : ""}`, async () => {
    let release!: (value: null) => void
    hooks.context
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise<null>((resolve) => {
            release = resolve
          }),
      )
      .mockResolvedValue(null)
    const old = defined(hooks.now)({
      deviceId: "test-player",
      state: "playing",
      ratingKey: "old",
      position: 10,
    })
    if (isReplacementSitting) {
      SESSION.sittingId += 1
      defined(hooks.state)(null)
    }
    await defined(hooks.now)({
      deviceId: "test-player",
      state: "playing",
      ratingKey: "new",
      position: 20,
    })
    release(null)
    await old
    expect(lastNow()).toMatchObject({
      ratingKey: "new",
      position: 20,
    })
  })
}
test("drops a context lookup and cached snapshot after sitting replacement", async () => {
  let release!: (value: null) => void
  hooks.context.mockImplementationOnce(
    () =>
      new Promise<null>((resolve) => {
        release = resolve
      }),
  )
  const pending = withContext({
    state: "playing",
    ratingKey: "old",
  })
  SESSION.sittingId += 1
  release(null)
  expect(await pending).toBeNull()
  expect(lastNow()).toBeNull()
})
test("a QueuePilot TV sitting is shown with its own queue and tile, until Plex begins to play there", async () => {
  hooks.context.mockReset().mockResolvedValue({
    ratingKey: "7",
    type: "episode",
    showRatingKey: "70",
    collections: [],
  })
  const plexReports = async (state: string) =>
    defined(hooks.now)({
      deviceId: "test-player",
      state,
      ratingKey: "9",
    })
  const plan = {
    playerId: "test-player",
    setId: "tv-queue",
    startedAt: 1,
    items: [{ ratingKey: "7", title: "Item" }],
    startedPositions: [],
    hasMore: false,
    profileUuid: null,
  }
  const report = (id: string, state: string) =>
    observeNativeEvent(plan, {
      id,
      state,
      index: 0,
      positionMs: 0,
      durationMs: 1,
    })
  // Plex still reports the item this start replaced.
  await plexReports("playing")
  report("one", "playing")
  await plexReports("playing")
  await vi.waitFor(() =>
    expect(nowSnapshot()).toMatchObject({
      set: "tv-queue",
      now: {
        app: "queuepilot-tv",
        ratingKey: "7",
        context: { showRatingKey: "70" },
      },
    }),
  )
  // A later start that is still preparing does not take a playing sitting off the bar.
  SESSION.isPreparing = true
  expect(nowSnapshot().set).toBe("tv-queue")
  SESSION.isPreparing = false
  report("two", "paused")
  await plexReports("playing")
  expect(nowSnapshot().set).toBe("tv-queue")
  await plexReports("idle")
  expect(nowSnapshot().set).toBe("tv-queue")
  await plexReports("playing")
  expect(nowSnapshot()).toMatchObject({
    set: "sample",
    now: { ratingKey: "9" },
  })
})
test("Plex takes a player back from a paused QueuePilot TV sitting after a visit to another player", async () => {
  hooks.context.mockReset().mockResolvedValue(null)
  const plexReports = async (
    deviceId: string,
    state: string,
  ) => {
    hooks.player = deviceId
    await defined(hooks.now)({
      deviceId,
      state,
      ratingKey: "9",
    })
  }
  await plexReports("tv-one", "idle")
  observeNativeEvent(
    {
      playerId: "tv-one",
      setId: "tv-queue",
      startedAt: 1,
      items: [{ ratingKey: "7", title: "Item" }],
      startedPositions: [0],
      hasMore: false,
      profileUuid: null,
    },
    {
      id: "one",
      state: "paused",
      index: 0,
      positionMs: 0,
      durationMs: 1,
    },
  )
  expect(nowSnapshot().set).toBe("tv-queue")
  await plexReports("tv-two", "idle")
  await plexReports("tv-one", "playing")
  expect(nowSnapshot().set).toBe("sample")
  hooks.player = "test-player"
})
