import { formatTimecode } from "@charcuterie/ui"
import { useNow } from "../hooks/useNow"
import { playedSecondsAt } from "../lib/runningGame"
import type { RunningGame } from "../lib/types"

/** The time played, counting. Not a live region: it would announce every second. */
export function PlayClock({
  className,
  game,
  receivedAt,
}: {
  className?: string
  game: RunningGame
  receivedAt: number
}) {
  const now = useNow(game.pausedAt === null)
  const seconds = playedSecondsAt(game, receivedAt, now)
  return (
    <span
      className={["tabular-nums", className]
        .filter(Boolean)
        .join(" ")}
    >
      {formatTimecode(seconds * 1_000, {
        isHoursShown: seconds >= 3_600,
        millisecondDigits: 0,
      })}
    </span>
  )
}
