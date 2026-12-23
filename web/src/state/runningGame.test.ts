// Which answer about the running game wins. The title is invented.
import {
  afterEach,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"

import type { RunningGameState } from "../lib/types"
import {
  forgetServerTime,
  getRunningGame,
  noteClaimsChanged,
  refreshRunningGame,
  showRunningGame,
} from "./runningGame"

const at = (
  second: number,
  running: {
    playId?: string
    pausedAt?: string
  } | null = {},
): RunningGameState => ({
  running: running && {
    coverUrl: null,
    forgottenAfterSeconds: 14_400,
    gameId: "harbour-lantern",
    pausedAt: null,
    pauses: [],
    peopleCount: 2,
    playedSeconds: second,
    playId: "one",
    startedAt: "2026-02-01T20:00:00.000Z",
    title: "Harbour Lantern",
    ...running,
  },
  serverTime: new Date(
    Date.UTC(2026, 1, 1, 20, 0, second),
  ).toISOString(),
})
const answerWith = (state: RunningGameState) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(state)),
  )

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.UTC(2026, 1, 1, 20, 0, 0))
  forgetServerTime()
  showRunningGame(at(0, null))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test("an older event that arrives last does not take a newer answer back", () => {
  showRunningGame(at(2))
  showRunningGame(
    at(1, { pausedAt: "2026-02-01T20:00:01.000Z" }),
  )
  expect(getRunningGame().running?.pausedAt).toBeNull()
})

test("a read from the millisecond of the start does not remove the game", async () => {
  showRunningGame(at(5))
  answerWith(at(5, null))
  await refreshRunningGame()
  expect(getRunningGame().running?.playId).toBe("one")
  answerWith(at(6, null))
  await refreshRunningGame()
  expect(getRunningGame().running).toBeNull()
})

test("after a new connection the server is believed, also when its clock went back", () => {
  showRunningGame(at(30))
  forgetServerTime()
  showRunningGame(at(10, null))
  expect(getRunningGame().running).toBeNull()
})

test("a device with a wrong clock knows how wrong it is", () => {
  vi.setSystemTime(Date.UTC(2026, 1, 1, 19, 50, 0))
  showRunningGame(at(0))
  expect(getRunningGame().clockAheadMs).toBe(600_000)
})

test("lists are read again when a game stops and when a claim changes, not on a pause", () => {
  const before = getRunningGame().logCount
  showRunningGame(at(1))
  showRunningGame(
    at(2, { pausedAt: "2026-02-01T20:00:02.000Z" }),
  )
  expect(getRunningGame().logCount).toBe(before)
  showRunningGame(at(3, null))
  noteClaimsChanged()
  expect(getRunningGame().logCount).toBe(before + 2)
})
