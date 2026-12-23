// The arithmetic and the words of a timed game. Every title is invented.
//
// The times are this device's own, so nothing here depends on the time zone of the machine.
import { describe, expect, test } from "vitest"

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
    expect(endPartsMs(endPartsOf(at))).toBe(at)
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
