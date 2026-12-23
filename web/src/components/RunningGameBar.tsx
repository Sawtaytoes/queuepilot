import { Button } from "@charcuterie/ui"
import { useState } from "react"
import {
  durationLabel,
  peopleLabel,
  playedSecondsAt,
} from "../lib/runningGame"
import {
  askAboutRunningGame,
  setGamePaused,
  useRunningGame,
} from "../state/runningGame"
import { setStatus } from "../state/store"
import { PlayClock, useNow } from "./PlayClock"

/**
 * The board game that is being played, under the header of EVERY page.
 *
 * On every page because the usual mistake is to forget it. It stays here until somebody ends or
 * cancels it, and it never does either by itself. After a long time it stops counting out loud and
 * asks when the game ended
 * (decision `2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so`).
 */
export function RunningGameBar() {
  const { receivedAt, running } = useRunningGame()
  const now = useNow(running?.pausedAt === null)
  const [isBusy, setIsBusy] = useState(false)

  if (!running) return null

  const isPaused = running.pausedAt !== null
  const seconds = playedSecondsAt(running, receivedAt, now)
  const isForgotten =
    seconds > running.forgottenAfterSeconds

  const togglePause = async () => {
    setIsBusy(true)
    try {
      await setGamePaused(running.playId, !isPaused)
    } catch (error) {
      setStatus((error as Error).message, "err")
    } finally {
      setIsBusy(false)
    }
  }

  return (
    <section
      aria-label="Board game being played"
      className="rgbar"
      data-paused={isPaused || undefined}
      id="running-game"
    >
      <p className="rgbar-what" id="running-game-what">
        {isForgotten ? (
          <>
            <strong>{running.title}</strong> has been
            running for {durationLabel(seconds)}. When did
            it end?
          </>
        ) : (
          <>
            {isPaused ? "Paused" : "Playing"}:{" "}
            <strong>{running.title}</strong> ·{" "}
            {peopleLabel(running.peopleCount)}
          </>
        )}
      </p>
      {isForgotten ? null : (
        <PlayClock
          className="rgbar-clock"
          game={running}
          receivedAt={receivedAt}
        />
      )}
      <div className="rgbar-controls">
        {isForgotten ? null : (
          <Button
            appearance="outline"
            id="running-game-pause"
            intent="neutral"
            isDisabled={isBusy}
            onClick={() => void togglePause()}
            size="sm"
          >
            {isPaused ? "Resume" : "Pause"}
          </Button>
        )}
        <Button
          id="running-game-end"
          intent="accent"
          isDisabled={isBusy}
          onClick={() => askAboutRunningGame("end")}
          size="sm"
        >
          {isForgotten ? "Set the end time" : "End game"}
        </Button>
        <Button
          appearance="outline"
          id="running-game-cancel"
          intent="danger"
          isDisabled={isBusy}
          onClick={() => askAboutRunningGame("cancel")}
          size="sm"
        >
          Cancel game
        </Button>
      </div>
    </section>
  )
}
