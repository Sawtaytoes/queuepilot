import { Button } from "@charcuterie/ui"
import { Check, Pause, Play, X } from "lucide-react"
import { useState } from "react"
import { useRunningClock } from "../hooks/useRunningClock"
import {
  durationLabel,
  peopleLabel,
} from "../lib/runningGame"
import {
  askAboutRunningGame,
  refreshRunningGame,
  setGamePaused,
  useRunningGame,
} from "../state/runningGame"
import { PlayClock } from "./PlayClock"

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
  const { isForgotten, seconds } = useRunningClock(running)
  const [isBusy, setIsBusy] = useState(false)
  // Said in the bar, because the front page has no header to say it in.
  // `state` is what the button would have changed. After any change the error is old news.
  const [problem, setProblem] = useState<{
    state: string
    text: string
  } | null>(null)

  if (!running) return null

  const isPaused = running.pausedAt !== null
  const state = `${running.playId} ${running.pauses.length} ${running.pausedAt} ${isForgotten}`

  const togglePause = async () => {
    setIsBusy(true)
    setProblem(null)
    try {
      await setGamePaused(running.playId, !isPaused)
    } catch (error) {
      setProblem({
        state,
        text: `Could not ${isPaused ? "resume" : "pause"}: ${(error as Error).message}`,
      })
      void refreshRunningGame()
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
            iconStart={
              isPaused ? (
                <Play
                  aria-hidden="true"
                  size={14}
                  strokeWidth={2}
                />
              ) : (
                <Pause
                  aria-hidden="true"
                  size={14}
                  strokeWidth={2}
                />
              )
            }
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
          iconStart={
            <Check
              aria-hidden="true"
              size={14}
              strokeWidth={2}
            />
          }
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
          iconStart={
            <X
              aria-hidden="true"
              size={14}
              strokeWidth={2}
            />
          }
          id="running-game-cancel"
          intent="danger"
          isDisabled={isBusy}
          onClick={() => askAboutRunningGame("cancel")}
          size="sm"
        >
          Cancel game
        </Button>
      </div>
      {problem?.state === state ? (
        <p
          className="rgbar-problem"
          id="running-game-problem"
          role="alert"
        >
          {problem.text}
        </p>
      ) : null}
    </section>
  )
}
