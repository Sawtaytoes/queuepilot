import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import {
  _resetNativeNow,
  EVENT_SILENCE_MS,
  endNativeSitting,
  hideNativeSitting,
  NOT_PLAYING_SHOWN_MS,
  nativeNow,
  observeNativeEvent,
  onNativeNow,
  plexBeganPlaying,
  STOP_GRACE_MS,
  showNativePinWait,
  showNativeStart,
} from "./nativeNowPlaying.js"

const told = vi.fn()
onNativeNow(told)
const START = Date.parse("2026-12-22T12:00:00Z")
const ref = {
  playerId: "tv-two",
  setId: "family",
  startedAt: START,
}
const plan = {
  ...ref,
  items: [
    {
      ratingKey: "101",
      title: "The Signal",
      show: "A Show",
      durationMs: 60_000,
    },
    { ratingKey: "102", title: "The Return" },
  ],
  startedPositions: [] as number[],
  hasMore: false,
  profileUuid: null,
}
let sent = 0
const report = (
  state: string,
  extra: Partial<
    Parameters<typeof observeNativeEvent>[1]
  > = {},
  from: Parameters<typeof observeNativeEvent>[0] = plan,
) =>
  observeNativeEvent(from, {
    id: `event-${++sent}`,
    state,
    index: 0,
    positionMs: 10_000,
    durationMs: 60_000,
    ...extra,
  })
const stateOf = (playerId: string | null = "tv-two") =>
  nativeNow(playerId)?.now.state ?? null

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  _resetNativeNow()
  told.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
})

test("a playing report fills the bar for its own player only, in seconds", () => {
  report("playing")
  expect(nativeNow("tv-two")).toMatchObject({
    set: "family",
    now: {
      app: "queuepilot-tv",
      deviceId: "tv-two",
      state: "playing",
      ratingKey: "101",
      title: "The Signal",
      showTitle: "A Show",
      position: 10,
      duration: 60,
      positionAt: START / 1_000,
    },
  })
  expect(nativeNow(null)).toBeNull()
  expect(told).toHaveBeenCalledWith("tv-two")
})

test("a start on the default player is the default player's", () => {
  showNativeStart({ ...ref, playerId: null })
  expect(nativeNow(null)?.now.deviceId).toBe("shield")
  expect(stateOf("shield")).toBe("starting")
})

test("a start waits for the PIN as long as it can be retried, then plays", () => {
  showNativeStart(ref)
  expect(stateOf()).toBe("starting")
  showNativePinWait(ref, START + 600_000)
  vi.advanceTimersByTime(599_000)
  expect(stateOf()).toBe("awaiting-pin")
  report("playing", {}, { ...plan, startedAt: START + 1 })
  expect(stateOf()).toBe("playing")
})

test("a PIN nobody enters leaves the bar when the start expires", () => {
  showNativePinWait(ref, START + 600_000)
  told.mockClear()
  vi.advanceTimersByTime(600_000)
  expect(stateOf()).toBeNull()
  expect(told).toHaveBeenCalledTimes(1)
})

describe("a sitting the bar must not keep", () => {
  test("a TV that goes silent leaves the bar, and open tabs are told", () => {
    report("playing")
    told.mockClear()
    vi.advanceTimersByTime(EVENT_SILENCE_MS - 1)
    expect(stateOf()).toBe("playing")
    vi.advanceTimersByTime(1)
    expect(stateOf()).toBeNull()
    expect(told).toHaveBeenCalledTimes(1)
  })

  test("a TV that reports pauses forever, as it does behind Home, leaves after the limit and returns when it plays", () => {
    report("playing")
    let shownMs = 0
    for (
      let elapsed = 0;
      elapsed < NOT_PLAYING_SHOWN_MS * 2;
      elapsed += 10_000
    ) {
      report("paused")
      if (stateOf() === "paused") shownMs = elapsed
      vi.advanceTimersByTime(10_000)
    }
    expect(shownMs).toBe(NOT_PLAYING_SHOWN_MS - 10_000)
    expect(stateOf()).toBeNull()
    report("playing")
    expect(stateOf()).toBe("playing")
  })

  test("one report sent again and again keeps nothing on screen", () => {
    report("playing", { id: "stuck-event" })
    for (let retry = 0; retry < 12; retry++) {
      vi.advanceTimersByTime(5_000)
      if (retry < 11)
        report("playing", { id: "stuck-event" })
    }
    expect(stateOf()).toBeNull()
  })

  test("Stop hides it through later pauses and a report already on its way", () => {
    report("playing")
    hideNativeSitting("tv-two")
    expect(stateOf()).toBeNull()
    report("playing")
    expect(stateOf()).toBeNull()
    vi.advanceTimersByTime(STOP_GRACE_MS)
    report("paused")
    vi.advanceTimersByTime(EVENT_SILENCE_MS * 2)
    report("paused")
    expect(stateOf()).toBeNull()
    report("playing")
    expect(stateOf()).toBe("playing")
  })

  test("Plex taking the TV hides a paused sitting, never a playing one", () => {
    report("playing")
    plexBeganPlaying("tv-two")
    expect(stateOf()).toBe("playing")
    report("paused")
    plexBeganPlaying("tv-two")
    expect(stateOf()).toBeNull()
  })

  for (const state of ["stopped", "error"])
    test(`a ${state} report ends it`, () => {
      report("playing")
      report(state)
      expect(stateOf()).toBeNull()
    })
})

test("an item still loading is not called paused", () => {
  showNativeStart(ref)
  report("paused", { positionMs: 0 })
  expect(nativeNow("tv-two")?.now).toMatchObject({
    state: "starting",
    title: "The Signal",
  })
  report("playing")
  report("paused")
  expect(stateOf()).toBe("paused")
})

test("a restarted server knows from the session that the item had played", () => {
  report("paused", {}, { ...plan, startedPositions: [0] })
  expect(stateOf()).toBe("paused")
})

test("the bar stays between items and ends with the last one", () => {
  report("playing")
  report("ended")
  expect(nativeNow("tv-two")?.now).toMatchObject({
    state: "starting",
    title: "The Return",
    position: 0,
  })
  report("playing", { index: 1 })
  report("ended", { index: 1 })
  expect(stateOf()).toBeNull()
})

test("a queue that adds items keeps the bar while the next ones are drawn", () => {
  const more = { ...plan, hasMore: true }
  report("playing", { index: 1 }, more)
  report("ended", { index: 1 }, more)
  expect(nativeNow("tv-two")).toMatchObject({
    set: "family",
    now: { state: "starting" },
  })
  endNativeSitting(ref)
  expect(stateOf()).toBeNull()
})

test("a newer start owns the player: late reports and a late failure of the older one change nothing", () => {
  report("playing")
  const newer = {
    ...ref,
    setId: "movies",
    startedAt: START + 5_000,
  }
  showNativeStart(newer)
  report("stopped")
  report("playing")
  endNativeSitting(ref)
  showNativePinWait(ref, START + 600_000)
  expect(nativeNow("tv-two")).toMatchObject({
    set: "movies",
    now: { state: "starting" },
  })
})

test("a PIN answer that comes late does not bring back a start that lost the TV", () => {
  showNativeStart(ref)
  hideNativeSitting("tv-two")
  showNativePinWait(ref, START + 600_000)
  expect(stateOf()).toBeNull()
})

test("a slow Stop leaves a start made after it was pressed", () => {
  showNativeStart({ ...ref, startedAt: START + 1 })
  hideNativeSitting("tv-two", START)
  expect(stateOf()).toBe("starting")
  hideNativeSitting("tv-two", START + 1)
  expect(stateOf()).toBeNull()
})
