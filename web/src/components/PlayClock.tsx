import { formatTimecode } from "@charcuterie/ui"
import { useEffect, useState } from "react"
import { playedSecondsAt } from "../lib/runningGame"
import type { RunningGame } from "../lib/types"

/** This device's clock, read again every second while `isTicking`. */
export function useNow(isTicking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!isTicking) return
    const timer = window.setInterval(
      () => setNow(Date.now()),
      1_000,
    )
    return () => window.clearInterval(timer)
  }, [isTicking])
  // A game that arrived since the last tick is newer than `now`, never older.
  return now
}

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
