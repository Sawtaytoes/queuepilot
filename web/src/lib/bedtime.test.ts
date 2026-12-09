import { describe, expect, test } from "vitest"
import {
  bedtimeLabel,
  bedtimeMinuteOptions,
  bedtimeParts,
  storedBedtime,
} from "./bedtime"

describe("a bedtime in the people editor", () => {
  test("reads a stored 24-hour time as 12-hour parts", () => {
    expect(bedtimeParts("20:30")).toEqual({
      hour: "8",
      meridiem: "PM",
      minute: "30",
    })
    expect(bedtimeParts("00:15")).toEqual({
      hour: "12",
      meridiem: "AM",
      minute: "15",
    })
    expect(bedtimeParts("12:00")).toEqual({
      hour: "12",
      meridiem: "PM",
      minute: "00",
    })
    expect(bedtimeParts(null)).toBeNull()
    expect(bedtimeParts("8:30")).toBeNull()
  })

  test("writes the parts back as HH:MM, across noon and midnight", () => {
    expect(
      storedBedtime({
        hour: "8",
        meridiem: "PM",
        minute: "30",
      }),
    ).toBe("20:30")
    expect(
      storedBedtime({
        hour: "12",
        meridiem: "AM",
        minute: "05",
      }),
    ).toBe("00:05")
    expect(
      storedBedtime({
        hour: "12",
        meridiem: "PM",
        minute: "00",
      }),
    ).toBe("12:00")
    for (let minutes = 0; minutes < 24 * 60; minutes += 7) {
      const stored = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
      const parts = bedtimeParts(stored)
      expect(parts && storedBedtime(parts)).toBe(stored)
    }
  })

  test("labels it the way the TV guide does", () => {
    expect(bedtimeLabel("20:30")).toBe("8:30 PM")
    expect(bedtimeLabel("09:05")).toBe("9:05 AM")
    expect(bedtimeLabel(null)).toBeNull()
  })

  test("offers five-minute steps, plus a minute stored some other way", () => {
    expect(
      bedtimeMinuteOptions("30").map(
        (option) => option.value,
      ),
    ).toEqual([
      "00",
      "05",
      "10",
      "15",
      "20",
      "25",
      "30",
      "35",
      "40",
      "45",
      "50",
      "55",
    ])
    expect(
      bedtimeMinuteOptions("33").map(
        (option) => option.value,
      ),
    ).toContain("33")
  })
})
