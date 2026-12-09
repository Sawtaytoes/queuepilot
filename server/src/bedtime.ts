// A PERSON'S BEDTIME — a local time of day, and nothing more.
//
// decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time. A bedtime belongs to
// a person, not to a TV, and only some people have one. It is DISPLAY data: the TV guide draws it
// for the people being watched for, and nothing on the server reads it to decide anything. It
// never blocks, delays, or locks playback, so no route, engine, or gate may start reading it.
//
// ── The shape: `HH:MM`, 24-hour, in the server's time zone ───────────────────────────────
//
// A wall-clock time, not an instant. "8:30 PM" is 8:30 PM every night, across a daylight-saving
// change, so storing an offset or a UTC time would move the bedtime twice a year. The zone it
// is read in is the server's own (`TZ`, which the native catalog returns as `timeZone`), the same
// clock the season window and the seasonal reset already read. `null` is "no bedtime", which is
// what most people have.

const BEDTIME = /^([01]?\d|2[0-3]):([0-5]\d)$/

/**
 * A bedtime as stored and served: `HH:MM`, zero-padded, 24-hour. `8:30` becomes `08:30`.
 * Returns null for anything that is not a time of day — the caller decides whether that is a
 * refusal (`400`) or an absence.
 */
export function normalizeBedtime(
  raw: unknown,
): string | null {
  if (typeof raw !== "string") return null
  const [, hour, minute] = BEDTIME.exec(raw.trim()) ?? []
  if (hour === undefined || minute === undefined)
    return null
  return `${hour.padStart(2, "0")}:${minute}`
}

/** The server's IANA time zone — `TZ` when it is set, else the system's. The zone a bedtime is
 *  read in. */
export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}
