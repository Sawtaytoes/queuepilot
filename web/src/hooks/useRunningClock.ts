import { playedSecondsAt } from "../lib/runningGame"
import type { RunningGame } from "../lib/types"
import { useRunningGame } from "../state/runningGame"
import { useNow } from "./useNow"

/** How long `game` has been played, and whether somebody probably forgot to end it. */
export function useRunningClock(game: RunningGame | null): {
  isForgotten: boolean
  /** The server's time now, whatever this device's clock says. */
  serverNow: number
  seconds: number
} {
  const { clockAheadMs, receivedAt } = useRunningGame()
  const now = useNow(game !== null)
  const seconds = game
    ? playedSecondsAt(game, receivedAt, now)
    : 0
  return {
    isForgotten:
      game !== null && seconds > game.forgottenAfterSeconds,
    seconds,
    serverNow: now + clockAheadMs,
  }
}
