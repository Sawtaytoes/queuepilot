import { Button } from "@charcuterie/ui"
import { useRunningClock } from "../hooks/useRunningClock"
import { durationLabel } from "../lib/runningGame"
import type { RunningGame } from "../lib/types"
import {
  askAboutRunningGame,
  useRunningGame,
} from "../state/runningGame"
import { PlayClock } from "./PlayClock"

/** On the card of the game that is being played. "We played this" would log it a second time. */
export function RunningGamePanel({
  game,
  idPrefix,
}: {
  game: RunningGame
  idPrefix: string
}) {
  const { receivedAt } = useRunningGame()
  const { isForgotten, seconds } = useRunningClock(game)
  return (
    <div className="markplayed" id={`${idPrefix}-panel`}>
      <p className="mplabel" id={`${idPrefix}-running`}>
        {isForgotten ? (
          `Running for ${durationLabel(seconds)}. When did it end?`
        ) : (
          <>
            {game.pausedAt === null ? "Playing" : "Paused"}{" "}
            ·{" "}
            <PlayClock
              game={game}
              receivedAt={receivedAt}
            />
          </>
        )}
      </p>
      <div className="mpactions">
        <Button
          id={`${idPrefix}-end`}
          intent="accent"
          onClick={() => askAboutRunningGame("end")}
          size="sm"
        >
          {isForgotten ? "Set the end time" : "End game"}
        </Button>
      </div>
    </div>
  )
}
