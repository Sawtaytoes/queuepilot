import { describe, expect, test } from "vitest"

import { historyPeriodStart } from "./historyPeriod.js"
import { normalizeWatchHistoryProfiles } from "./watchHistory.js"

// A winter queue: in season from 18 November to 7 January, and clearing its own history on
// 8 January. Every `now` is local time, as the reset and the season read it.
const winter = {
  resetWatchedOn: "01-08",
  seasonStart: "11-18",
  seasonEnd: "01-07",
}
const at = (
  year: number,
  month: number,
  day: number,
  hour = 12,
) => new Date(year, month - 1, day, hour)

describe("the start of a queue's history period", () => {
  test("is the season start once the season has opened after the reset date", () => {
    expect(
      historyPeriodStart({
        ...winter,
        lastClear: null,
        now: at(2026, 12, 21),
      }),
    ).toEqual(new Date(2026, 10, 18))
  })

  test("stays on the season start across the new year", () => {
    expect(
      historyPeriodStart({
        ...winter,
        lastClear: null,
        now: at(2027, 1, 3),
      }),
    ).toEqual(new Date(2026, 10, 18))
  })

  test("moves to the reset date once it passes", () => {
    expect(
      historyPeriodStart({
        ...winter,
        lastClear: null,
        now: at(2027, 1, 9),
      }),
    ).toEqual(new Date(2027, 0, 8))
  })

  test("ignores a play made out of season — the next season starts the period", () => {
    expect(
      historyPeriodStart({
        ...winter,
        lastClear: null,
        now: at(2027, 11, 20),
      }),
    ).toEqual(new Date(2027, 10, 18))
  })

  test("starts the second after a clear made during the season, so the play that ended the last round is not in this one", () => {
    const cleared = at(2026, 12, 10, 20)
    expect(
      historyPeriodStart({
        ...winter,
        lastClear: {
          settledAt: cleared.getTime() / 1000,
          reason: "manual",
        },
        now: at(2026, 12, 21),
      }),
    ).toEqual(new Date(cleared.getTime() + 1000))
  })

  test("never starts at an adoption or at a seasonal reset's own stamp", () => {
    for (const reason of ["adopted", "01-08"]) {
      expect(
        historyPeriodStart({
          ...winter,
          lastClear: {
            settledAt: at(2026, 12, 10).getTime() / 1000,
            reason,
          },
          now: at(2026, 12, 21),
        }),
      ).toEqual(new Date(2026, 10, 18))
    }
  })

  test("has no start on a queue with no season, no reset date and no clear", () => {
    expect(
      historyPeriodStart({
        resetWatchedOn: null,
        seasonStart: null,
        seasonEnd: null,
        lastClear: null,
        now: at(2026, 12, 21),
      }),
    ).toBeNull()
  })

  test("reads a half-written season as no season", () => {
    expect(
      historyPeriodStart({
        resetWatchedOn: "11-06",
        seasonStart: "09-29",
        seasonEnd: null,
        lastClear: null,
        now: at(2026, 12, 21),
      }),
    ).toEqual(new Date(2026, 10, 6))
  })
})

describe("the profile list", () => {
  test("is an inclusive list of names with blanks and repeats dropped", () => {
    expect(
      normalizeWatchHistoryProfiles([
        " Ada ",
        "Grace",
        "",
        "Ada",
        null,
        { name: "Linus" },
      ]),
    ).toEqual(["Ada", "Grace"])
  })

  test("reads a lone name as one profile and anything else as off", () => {
    expect(normalizeWatchHistoryProfiles("Ada")).toEqual([
      "Ada",
    ])
    expect(
      normalizeWatchHistoryProfiles(undefined),
    ).toEqual([])
    expect(normalizeWatchHistoryProfiles(true)).toEqual([])
  })
})
