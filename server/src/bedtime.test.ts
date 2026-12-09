// A bedtime is a wall-clock `HH:MM`, and anything else is not one.
// decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time.
import { describe, expect, test } from "vitest"
import {
  normalizeBedtime,
  serverTimeZone,
} from "./bedtime.js"

describe("normalizeBedtime", () => {
  test("keeps a 24-hour time and pads a one-digit hour", () => {
    expect(normalizeBedtime("20:30")).toBe("20:30")
    expect(normalizeBedtime("8:30")).toBe("08:30")
    expect(normalizeBedtime(" 21:05 ")).toBe("21:05")
    expect(normalizeBedtime("00:00")).toBe("00:00")
    expect(normalizeBedtime("23:59")).toBe("23:59")
  })

  test("refuses anything that is not a time of day", () => {
    for (const raw of [
      "24:00",
      "20:60",
      "8:3",
      "8.30",
      "8:30 PM",
      "2030",
      "",
      "tonight",
      20.5,
      null,
      undefined,
      {},
    ])
      expect(normalizeBedtime(raw)).toBeNull()
  })
})

test("the server's zone is an IANA name", () => {
  // Whatever TZ the runner has; the point is that it is a name a TV can hand to its own
  // time-zone database, not an offset.
  expect(() =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: serverTimeZone(),
    }).format(0),
  ).not.toThrow()
})
