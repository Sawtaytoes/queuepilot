/**
 * How long a timed board game has been PLAYED: the time since its start, without its pauses.
 *
 * The server stores what this answers, and the web app shows it every second and for an end time
 * that somebody is still choosing. One function, so the page never promises another number than
 * the one that is saved.
 */

/** ISO 8601. `endedAt` is null while the game is paused. */
export interface PlayPause {
  startedAt: string
  endedAt: string | null
}

export interface PlayClock {
  /** ISO 8601. */
  startedAt: string
  pauses: readonly PlayPause[]
}

/** The time played until `at`, in milliseconds. `at` can lie before or inside a pause. */
export const playedMs = (
  { pauses, startedAt }: PlayClock,
  at: number,
): number => {
  const paused = pauses.reduce((sum, pause) => {
    const from = Date.parse(pause.startedAt)
    const to =
      pause.endedAt === null
        ? at
        : Math.min(Date.parse(pause.endedAt), at)
    return sum + Math.max(0, to - from)
  }, 0)
  return Math.max(0, at - Date.parse(startedAt) - paused)
}

/** When the game was paused, or null while it runs. */
export const pausedSince = (
  pauses: readonly PlayPause[],
): string | null => {
  const last = pauses.at(-1)
  return last?.endedAt === null ? last.startedAt : null
}

const FORGOTTEN_MINUTES = 4 * 60

/**
 * After this much play time somebody probably forgot to press End, so the end time is asked for
 * and never assumed. Four hours, or twice the longest time on the box when that is more.
 */
export const forgottenAfterSeconds = (
  maxPlaytime: number | null,
): number =>
  Math.max(FORGOTTEN_MINUTES, 2 * (maxPlaytime ?? 0)) * 60
