import { Button } from "@charcuterie/ui"
import { useState } from "react"
import {
  BEDTIME_HOUR_OPTIONS,
  BEDTIME_MERIDIEM_OPTIONS,
  bedtimeMinuteOptions,
} from "../lib/bedtime"
import { knownHowFor } from "../lib/boardGames"
import { proposeClaims } from "../lib/knownHow"
import {
  checkEnd,
  durationLabel,
  type EndParts,
  endDayOptions,
  endPartsMs,
  endPartsOf,
  peopleLabel,
  playedSecondsAt,
  startedLabel,
} from "../lib/runningGame"
import { rosterOrder } from "../lib/tonight"
import type { RunningGame } from "../lib/types"
import { usePeople } from "../state/people"
import {
  closeRunningGameDialog,
  endGame,
  useRunningGame,
} from "../state/runningGame"
import { setStatus } from "../state/store"
import {
  LoggedPlay,
  type LoggedPlayResult,
} from "./LoggedPlay"
import { Modal } from "./Modal"
import { useNow } from "./PlayClock"
import { SelectListbox } from "./SelectListbox"

/**
 * End the game: now, or at the time it really ended.
 *
 * A game that ran for a very long time gets no "now". Nobody plays a one-hour game for fourteen
 * hours, so the pickers are open from the start and Log waits for an answer.
 */
export function EndGameModal({
  game: opened,
}: {
  game: RunningGame
}) {
  const { receivedAt, running } = useRunningGame()
  // The game as it is now, unless it stopped on another page while this question is open.
  const game =
    running?.playId === opened.playId ? running : opened
  const people = rosterOrder(usePeople().people)
  const now = useNow(true)
  const playedSeconds = playedSecondsAt(
    game,
    receivedAt,
    now,
  )
  const isForgotten =
    playedSeconds > game.forgottenAfterSeconds
  const [chosen, setChosen] = useState<EndParts | null>(
    null,
  )
  const [isSaving, setIsSaving] = useState(false)
  const [logged, setLogged] = useState<
    | (LoggedPlayResult & { gameId: string; note: string })
    | null
  >(null)
  const isGone =
    running?.playId !== opened.playId &&
    !logged &&
    !isSaving

  // The pickers of a forgotten game stand on its start, which is not an answer yet.
  const parts =
    chosen ??
    (isForgotten
      ? endPartsOf(Date.parse(game.startedAt))
      : null)
  const end = parts
    ? checkEnd(game, endPartsMs(parts), now)
    : { seconds: playedSeconds }

  const pick =
    (key: keyof EndParts) =>
    (value: string): void => {
      if (parts) setChosen({ ...parts, [key]: value })
    }

  const log = async () => {
    if ("problem" in end || isSaving) return
    setIsSaving(true)
    try {
      const { knownHow, play } = await endGame(
        game.playId,
        parts && new Date(endPartsMs(parts)).toISOString(),
      )
      // The play is in the log from here on, whatever happens to the claims.
      const claims = await proposeClaims({
        claims: knownHow,
        gameId: play.gameId,
        personIds: play.personIds,
      }).catch((error: unknown) => {
        setStatus(
          `The play is logged, but who knows the rules is not: ${(error as Error).message}`,
          "err",
        )
        return {
          created: [],
          known: knownHowFor(knownHow, play.gameId),
        }
      })
      setLogged({
        ...claims,
        gameId: play.gameId,
        note: `Play time ${durationLabel(play.durationSeconds ?? 0)}.`,
        personIds: play.personIds,
      })
    } catch (error) {
      setStatus(
        `Could not log the play: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Modal
      footer={
        logged || isGone ? (
          <>
            <span className="spacer" />
            <Button
              id="endgame-close"
              intent="accent"
              onClick={closeRunningGameDialog}
            >
              Close
            </Button>
          </>
        ) : (
          <>
            <span className="spacer" />
            <Button
              appearance="outline"
              id="endgame-keep"
              intent="neutral"
              onClick={closeRunningGameDialog}
            >
              Keep playing
            </Button>
            <Button
              id="endgame-log"
              intent="accent"
              isDisabled={isSaving || "problem" in end}
              type="submit"
            >
              {`Log it · ${peopleLabel(game.peopleCount)}`}
            </Button>
          </>
        )
      }
      id="endgamemodal"
      isOpen
      onClose={closeRunningGameDialog}
      onSubmit={() => void log()}
      title={
        logged
          ? `Logged: ${game.title}`
          : `End ${game.title}?`
      }
      titleId="endgamemodal-title"
    >
      {logged ? (
        <LoggedPlay
          activity="board-games"
          gameId={logged.gameId}
          idPrefix="endgame"
          note={logged.note}
          people={people}
          result={logged}
        />
      ) : isGone ? (
        <p className="subhint" id="endgame-gone">
          This game is not running any more. Somebody ended
          it or cancelled it on another page.
        </p>
      ) : (
        <>
          <p className="subhint" id="endgame-started">
            Started {startedLabel(game.startedAt)}.
            {isForgotten
              ? ` It has been running for ${durationLabel(playedSeconds)}, so somebody probably forgot to end it. Choose when it really ended.`
              : null}
          </p>
          {parts ? (
            <div className="endpickers">
              <SelectListbox
                id="endgame-day"
                isDisabled={isSaving}
                label="Day it ended"
                onChange={pick("day")}
                options={endDayOptions(game.startedAt, now)}
                size="sm"
                value={parts.day}
              />
              <SelectListbox
                id="endgame-hour"
                isDisabled={isSaving}
                label="Hour it ended"
                onChange={pick("hour")}
                options={BEDTIME_HOUR_OPTIONS}
                size="sm"
                value={parts.hour}
              />
              <span aria-hidden="true">:</span>
              <SelectListbox
                id="endgame-minute"
                isDisabled={isSaving}
                label="Minute it ended"
                onChange={pick("minute")}
                options={bedtimeMinuteOptions(parts.minute)}
                size="sm"
                value={parts.minute}
              />
              <SelectListbox
                id="endgame-meridiem"
                isDisabled={isSaving}
                label="AM or PM"
                onChange={pick("meridiem")}
                options={BEDTIME_MERIDIEM_OPTIONS}
                size="sm"
                value={parts.meridiem}
              />
            </div>
          ) : (
            <Button
              appearance="outline"
              id="endgame-earlier"
              intent="neutral"
              onClick={() =>
                setChosen(
                  endPartsOf(
                    game.pausedAt
                      ? Date.parse(game.pausedAt)
                      : now,
                  ),
                )
              }
              size="sm"
            >
              It ended earlier
            </Button>
          )}
          <p className="mplabel" id="endgame-time">
            {"problem" in end
              ? end.problem
              : `Play time ${durationLabel(end.seconds)}`}
          </p>
        </>
      )}
    </Modal>
  )
}
