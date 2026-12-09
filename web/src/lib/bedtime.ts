// A person's bedtime in the web app: the stored `HH:MM` (24-hour, the server's time zone) and the
// three pickers the people editor shows for it. decision
// 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time.
//
// Three pickers and not an `<input type="time">`, for the reason the season window gives in
// `SetModal`: a native time input paints as the OS widget, and this app has no native picker left.

export type BedtimeParts = {
  /** "1" … "12". */
  hour: string
  /** "00" … "59". */
  minute: string
  meridiem: "AM" | "PM"
}

const STORED = /^([01]\d|2[0-3]):([0-5]\d)$/

/** The parts of a stored bedtime, or null when it is not one. */
export function bedtimeParts(
  stored: string | null | undefined,
): BedtimeParts | null {
  const [, hourText, minute] =
    STORED.exec(stored ?? "") ?? []
  if (hourText === undefined || minute === undefined)
    return null
  const hour24 = Number(hourText)
  return {
    hour: String(hour24 % 12 === 0 ? 12 : hour24 % 12),
    meridiem: hour24 < 12 ? "AM" : "PM",
    minute,
  }
}

/** The stored `HH:MM` for three picked parts. */
export function storedBedtime(parts: BedtimeParts): string {
  const hour12 = Number(parts.hour) % 12
  const hour24 =
    parts.meridiem === "PM" ? hour12 + 12 : hour12
  return `${String(hour24).padStart(2, "0")}:${parts.minute}`
}

/** "8:30 PM" for "20:30"; null for no bedtime. */
export function bedtimeLabel(
  stored: string | null | undefined,
): string | null {
  const parts = bedtimeParts(stored)
  return parts
    ? `${parts.hour}:${parts.minute} ${parts.meridiem}`
    : null
}

/** What the pickers start on when the person has no bedtime yet. */
export const DEFAULT_BEDTIME_PARTS: BedtimeParts = {
  hour: "8",
  meridiem: "PM",
  minute: "00",
}

export const BEDTIME_HOUR_OPTIONS = Array.from(
  { length: 12 },
  (_, index) => {
    const hour = String(index + 1)
    return { label: hour, value: hour }
  },
)

/**
 * Five-minute steps. A minute set some other way (the API takes any minute) is added in its
 * place, so the picker never shows a value the person did not choose.
 */
export function bedtimeMinuteOptions(
  current: string,
): { label: string; value: string }[] {
  const minutes = Array.from({ length: 12 }, (_, index) =>
    String(index * 5).padStart(2, "0"),
  )
  if (!minutes.includes(current)) minutes.push(current)
  return minutes
    .sort()
    .map((minute) => ({ label: minute, value: minute }))
}

export const BEDTIME_MERIDIEM_OPTIONS = [
  { label: "AM", value: "AM" },
  { label: "PM", value: "PM" },
]
