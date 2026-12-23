import { Button } from "@charcuterie/ui"
import { useState } from "react"
import { useRunningClock } from "../hooks/useRunningClock"
import {
  BEDTIME_HOUR_OPTIONS,
  BEDTIME_MERIDIEM_OPTIONS,
  bedtimeMinuteOptions,
} from "../lib/bedtime"
import { proposeClaims } from "../lib/knownHow"
import {
  checkEnd,
  durationLabel,
  type EndParts,
  endDayOptions,
  endPartsMs,
  endPartsOf,
  GAME_GONE,
  peopleLabel,
  startedLabel,
} from "../lib/runningGame"
import { rosterOrder } from "../lib/tonight"
import type { RunningGame } from "../lib/types"
import { usePeople } from "../state/people"
import {
  closeRunningGameDialog,
  endGame,
  noteClaimsChanged,
  refreshRunningGame,
  useRunningGame,
} from "../state/runningGame"
import {
  LoggedPlay,
  type LoggedPlayResult,
} from "./LoggedPlay"
import { Modal } from "./Modal"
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
  const { running } = useRunningGame()
  // The game as it is now, unless it stopped on another page while this question is open.
  const game =
    running?.playId === opened.playId ? running : opened
  const people = rosterOrder(usePeople().people)
  const {
    isForgotten,
    seconds: playedSeconds,
    serverNow,
  } = useRunningClock(game)
  const [chosen, setChosen] = useState<EndParts | null>(
    null,
  )
  const [isSaving, setIsSaving] = useState(false)
  const [logged, setLogged] = useState<
    | (LoggedPlayResult & {
        gameId: string
        note: string
        title: string
      })
    | null
  >(null)
  // Said here, because the dialog covers the header and the front page has none.
  const [problem, setProblem] = useState<string | null>(
    null,
  )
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
  const endedAt =
    parts && endPartsMs(parts, game.startedAt, serverNow)
  const end =
    isForgotten && !chosen
      ? { problem: "Choose when the game ended." }
      : parts
        ? checkEnd(game, endedAt, serverNow)
        : { seconds: playedSeconds }

  const pick =
    (key: keyof EndParts) =>
    (value: string): void => {
      if (parts) setChosen({ ...parts, [key]: value })
    }

  const log = async () => {
    if ("problem" in end || isSaving) return
    setIsSaving(true)
    setProblem(null)
    try {
      const { knownHow, play } = await endGame(
        game.playId,
        endedAt === null
          ? null
          : new Date(endedAt).toISOString(),
      )
      // The play is in the log from here on, whatever happens to the claims.
      const claims = await proposeClaims({
        claims: knownHow,
        gameId: play.gameId,
        // Somebody can have been removed from the roster since the start.
        personIds: play.personIds.filter(
          (id) =>
            people.length === 0 ||
            people.some((person) => person.id === id),
        ),
      })
      noteClaimsChanged()
      setLogged({
        ...claims,
        gameId: play.gameId,
        note: `Play time ${durationLabel(play.durationSeconds ?? 0)}.`,
        personIds: play.personIds,
        title: game.title,
      })
    } catch (error) {
      setProblem(
        `Could not log the play: ${(error as Error).message}`,
      )
      // A page that slept does not know what runs now.
      void refreshRunningGame()
    } finally {
      setIsSaving(false)
    }
  }

  // The result has the Undo, so it must not close before it is there.
  const close = () => {
    if (!isSaving) closeRunningGameDialog()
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
              isDisabled={isSaving}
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
      onClose={close}
      onSubmit={() => void log()}
      title={
        logged
          ? `Logged: ${logged.title}`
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
          {GAME_GONE}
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
                options={endDayOptions(
                  game.startedAt,
                  serverNow,
                )}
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
                      : serverNow,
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
          {problem ? (
            <p
              className="subhint"
              id="endgame-problem"
              role="alert"
            >
              {problem}
            </p>
          ) : null}
        </>
      )}
    </Modal>
  )
}
