/**
 * The words and the numbers of a timed board game: the clock, the end time somebody chooses, and
 * the average on a card. Pure, so `runningGame.test.ts` can call every one of these.
 *
 * decision 2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so
 */
import { playedMs } from "../../../shared/playTime"
import {
  type BedtimeParts,
  bedtimeParts,
  storedBedtime,
} from "./bedtime"
import type { BoardGameCard, RunningGame } from "./types"

/** "45 min", "1 h", "1 h 12 min". */
export function durationLabel(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return "less than 1 min"
  const hours = Math.floor(minutes / 60)
  return [
    hours > 0 ? `${hours} h` : "",
    minutes % 60 > 0 ? `${minutes % 60} min` : "",
  ]
    .filter(Boolean)
    .join(" ")
}

/** In an open question about a game that stopped on another page. */
export const GAME_GONE =
  "This game is not running any more. Somebody ended it or cancelled it on another page."

/** "3 people", "1 person", "nobody named". */
export const peopleLabel = (count: number): string =>
  count === 0
    ? "nobody named"
    : `${count} ${count === 1 ? "person" : "people"}`

/**
 * "Average play time 1 h 12 min · 3 timed plays", or null when nobody ever timed the game. A pick
 * that was kept from before this existed has neither field.
 */
export function averagePlayLabel(
  game: Partial<
    Pick<
      BoardGameCard,
      "averagePlaySeconds" | "timedPlayCount"
    >
  >,
): string | null {
  const { averagePlaySeconds, timedPlayCount } = game
  if (averagePlaySeconds == null || !timedPlayCount)
    return null
  return `Average play time ${durationLabel(averagePlaySeconds)} · ${timedPlayCount} timed ${timedPlayCount === 1 ? "play" : "plays"}`
}

/**
 * The time played now, in seconds. It counts on from what the server said, by how long ago this
 * page heard it, so a phone with a wrong clock shows the same time as every other page.
 */
export const playedSecondsAt = (
  game: Pick<RunningGame, "pausedAt" | "playedSeconds">,
  receivedAt: number,
  now: number,
): number =>
  game.pausedAt === null
    ? game.playedSeconds +
      Math.max(0, Math.floor((now - receivedAt) / 1_000))
    : game.playedSeconds

/** The end time somebody chooses: a day since the start, and a time of day. */
export type EndParts = BedtimeParts & { day: string }

const pad = (value: number) =>
  String(value).padStart(2, "0")

const dayValue = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

export const endPartsOf = (at: number): EndParts => {
  const date = new Date(at)
  const time = bedtimeParts(
    `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  )
  return {
    day: dayValue(date),
    hour: time?.hour ?? "12",
    meridiem: time?.meridiem ?? "AM",
    minute: time?.minute ?? "00",
  }
}

const HOUR_MS = 3_600_000

/**
 * The chosen moment, or null for a time that the clocks skipped in spring.
 *
 * In fall an hour comes twice. The one that lies in the game is meant, and the later one when both
 * do. The page shows the play time that this makes before anybody saves it.
 */
export function endPartsMs(
  parts: EndParts,
  startedAt: string,
  now: number,
): number | null {
  const near = new Date(
    `${parts.day}T${storedBedtime(parts)}:00`,
  ).getTime()
  const moments = [
    near + HOUR_MS,
    near,
    near - HOUR_MS,
  ].filter((at) => {
    const shown = endPartsOf(at)
    return (
      shown.day === parts.day &&
      storedBedtime(shown) === storedBedtime(parts)
    )
  })
  return (
    moments.find(
      (at) => at > Date.parse(startedAt) && at <= now,
    ) ??
    moments[0] ??
    null
  )
}

/** Every day from the start to today, the newest first. */
export function endDayOptions(
  startedAt: string,
  now: number,
): { label: string; value: string }[] {
  const today = new Date(now)
  const first = dayValue(new Date(startedAt))
  const days: { label: string; value: string }[] = []
  for (let back = 0; ; back += 1) {
    const date = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - back,
    )
    const value = dayValue(date)
    if (value < first) break
    days.push({
      label:
        back === 0
          ? "Today"
          : back === 1
            ? "Yesterday"
            : date.toLocaleDateString("en-US", {
                day: "numeric",
                month: "short",
                weekday: "short",
              }),
      value,
    })
  }
  return days
}

/** What ending at `at` would save, or why it cannot be saved. */
export function checkEnd(
  game: Pick<RunningGame, "pauses" | "startedAt">,
  at: number | null,
  now: number,
): { seconds: number } | { problem: string } {
  if (at === null)
    return {
      problem:
        "The clocks skipped that time. Choose another one.",
    }
  if (at <= Date.parse(game.startedAt))
    return {
      problem: "Choose a time after the game started.",
    }
  if (at > now)
    return { problem: "That time is in the future." }
  return { seconds: Math.round(playedMs(game, at) / 1_000) }
}

/** "Tue, 7:05 PM", for the start of a game. */
export const startedLabel = (startedAt: string): string =>
  new Date(startedAt).toLocaleString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    weekday: "short",
  })
