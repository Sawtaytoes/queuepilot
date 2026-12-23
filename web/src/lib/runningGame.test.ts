// The arithmetic and the words of a timed game. Every title is invented.
//
// The times are this device's own, so nothing here depends on the time zone of the machine.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
} from "vitest"

import {
  averagePlayLabel,
  checkEnd,
  durationLabel,
  endDayOptions,
  endPartsMs,
  endPartsOf,
  peopleLabel,
  playedSecondsAt,
} from "./runningGame"

const START = new Date(2026, 7, 25, 19, 5).getTime()
const minutes = (count: number) => START + count * 60_000
const iso = (at: number) => new Date(at).toISOString()

describe("the words", () => {
  test.each([
    [0, "less than 1 min"],
    [29, "less than 1 min"],
    [30, "1 min"],
    [45 * 60, "45 min"],
    [59.6 * 60, "1 h"],
    [72 * 60, "1 h 12 min"],
    [14 * 3_600 + 300, "14 h 5 min"],
  ])("%d seconds is %s", (seconds, label) => {
    expect(durationLabel(seconds)).toBe(label)
  })

  test("the average says how many plays it is from, and is silent without one", () => {
    expect(
      averagePlayLabel({
        averagePlaySeconds: 4_320,
        timedPlayCount: 3,
      }),
    ).toBe("Average play time 1 h 12 min · 3 timed plays")
    expect(
      averagePlayLabel({
        averagePlaySeconds: 60,
        timedPlayCount: 1,
      }),
    ).toBe("Average play time 1 min · 1 timed play")
    expect(
      averagePlayLabel({
        averagePlaySeconds: null,
        timedPlayCount: 0,
      }),
    ).toBeNull()
    // A pick kept by the browser from before the timer.
    expect(averagePlayLabel({})).toBeNull()
  })

  test("nobody named is said out loud", () => {
    expect([0, 1, 4].map(peopleLabel)).toEqual([
      "nobody named",
      "1 person",
      "4 people",
    ])
  })
})

describe("the clock", () => {
  const game = { pausedAt: null, playedSeconds: 100 }

  test("counts on from what the server said, whatever this device's clock says", () => {
    expect(playedSecondsAt(game, 5_000, 65_900)).toBe(160)
  })

  test("never goes back when the page's last tick is older than the answer", () => {
    expect(playedSecondsAt(game, 5_000, 4_100)).toBe(100)
  })

  test("stands still while the game is paused", () => {
    expect(
      playedSecondsAt(
        { ...game, pausedAt: iso(START) },
        5_000,
        9_000_000,
      ),
    ).toBe(100)
  })
})

describe("the end time somebody chooses", () => {
  test.each([
    [2026, 7, 25, 0, 7],
    [2026, 7, 25, 12, 0],
    [2026, 7, 25, 23, 59],
  ])("%i-%i-%i %i:%i survives the pickers", (...parts) => {
    const at = new Date(...parts).getTime()
    expect(
      endPartsMs(endPartsOf(at), iso(at - 1), at),
    ).toBe(at)
  })

  test("offers every day since the start, and no day before it", () => {
    const labels = (now: number) =>
      endDayOptions(iso(START), now).map((day) => day.label)
    expect(labels(minutes(60))).toEqual(["Today"])
    expect(labels(minutes(14 * 60))).toEqual([
      "Today",
      "Yesterday",
    ])
    expect(labels(minutes(2 * 24 * 60))).toEqual([
      "Today",
      "Yesterday",
      "Tue, Aug 25",
    ])
  })

  test("says the play time it would save, without the pauses", () => {
    const game = {
      pauses: [
        {
          endedAt: iso(minutes(30)),
          startedAt: iso(minutes(20)),
        },
      ],
      startedAt: iso(START),
    }
    expect(
      checkEnd(game, minutes(60), minutes(90)),
    ).toEqual({ seconds: 50 * 60 })
    expect(
      checkEnd(game, minutes(15), minutes(90)),
    ).toEqual({ seconds: 15 * 60 })
  })

  test("refuses the start itself, and a time that is not here yet", () => {
    const game = { pauses: [], startedAt: iso(START) }
    expect(checkEnd(game, START, minutes(90))).toEqual({
      problem: "Choose a time after the game started.",
    })
    expect(
      checkEnd(game, minutes(91), minutes(90)),
    ).toEqual({ problem: "That time is in the future." })
  })
})

describe("the nights when the clocks change", () => {
  const zone = process.env.TZ
  beforeAll(() => {
    process.env.TZ = "America/Chicago"
  })
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })
  const at = (text: string) => Date.parse(text)
  const pick = (
    day: string,
    hour: string,
    minute: string,
  ) => ({ day, hour, meridiem: "AM" as const, minute })

  test("an hour that comes twice is the one that lies in the game", () => {
    const quarterPastOne = pick("2026-11-01", "1", "15")
    // From 1:45 AM, and it is 2:00 AM after the change: only the second 1:15 is in the game.
    expect(
      endPartsMs(
        quarterPastOne,
        "2026-11-01T06:45:00Z",
        at("2026-11-01T08:00:00Z"),
      ),
    ).toBe(at("2026-11-01T07:15:00Z"))
    // It is 1:30 AM before the change: only the first one has been.
    expect(
      endPartsMs(
        quarterPastOne,
        "2026-11-01T04:00:00Z",
        at("2026-11-01T06:30:00Z"),
      ),
    ).toBe(at("2026-11-01T06:15:00Z"))
    // Both are in the game.
    expect(
      endPartsMs(
        quarterPastOne,
        "2026-11-01T04:00:00Z",
        at("2026-11-01T15:00:00Z"),
      ),
    ).toBe(at("2026-11-01T07:15:00Z"))
  })

  test("an hour that the clocks skipped is not an end time", () => {
    const started = "2026-03-08T07:30:00Z"
    const now = at("2026-03-08T12:00:00Z")
    const skipped = endPartsMs(
      pick("2026-03-08", "2", "30"),
      started,
      now,
    )
    expect(skipped).toBeNull()
    expect(
      checkEnd(
        { pauses: [], startedAt: started },
        skipped,
        now,
      ),
    ).toEqual({
      problem:
        "The clocks skipped that time. Choose another one.",
    })
    expect(
      endPartsMs(
        pick("2026-03-08", "3", "30"),
        started,
        now,
      ),
    ).toBe(at("2026-03-08T08:30:00Z"))
  })
})
