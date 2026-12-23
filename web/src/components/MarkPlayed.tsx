import { Button } from "@charcuterie/ui"
import { useState } from "react"
import { api } from "../lib/api"
import { proposeClaims } from "../lib/knownHow"
import { peopleLabel } from "../lib/runningGame"
import type { ActivityId } from "../lib/tonight"
import type { KnownHowClaim, Person } from "../lib/types"
import {
  askAboutRunningGame,
  startGame,
  useRunningGame,
} from "../state/runningGame"
import { setStatus } from "../state/store"
import { CheckboxGroup } from "./CheckboxGroup"
import {
  LoggedPlay,
  type LoggedPlayResult,
} from "./LoggedPlay"
import { PlayClock } from "./PlayClock"

/**
 * "WE PLAYED THIS" — and it asks who, because that is the only question the log exists to
 * answer.
 *
 * ## The defect this component is
 *
 * The absorbed app logged a play as a game id and a timestamp and nothing else. Three plays,
 * no participants, ever. The write was fine; every screen called it with an empty list, so
 * the log could not say who had played anything. This control cannot be used without
 * answering that question — the button itself says how many people it is about to record, so
 * "nobody named" is a thing you choose out loud rather than a thing that happens to you.
 *
 * ## Known-how is MARKED BY DEFAULT, with customize and undo
 *
 * Not a second yes/skip prompt after the play. Sitting through a game is decent evidence you
 * can start it again, so finishing proposes that everyone at the table knows it, writes it,
 * and offers **Change** and **Undo** — settled shape, and the reason it is a proposal rather
 * than an inference matters:
 *
 * ⚠️ **A play may RENEW a claim and may never INVENT one.** Nothing here derives "knows the
 * rules" from a play count, and the server refuses to: logging a play runs an `UPDATE` on the
 * claims of whoever was at the table and never an `INSERT`. What creates a claim is a person
 * ticking a box — which is what this panel does, on their behalf, in front of them, with the
 * undo still on screen.
 *
 * ## The wording is per activity
 *
 * "Knows the rules" for a board game, "Knows how to play" for a video game. Same fact, and
 * not the same sentence — one is something you read, the other something you learn.
 *
 * ## Start game asks the same question, before the game
 *
 * The people are chosen at the start and the server holds them with the clock. Ending the game
 * logs the play for them, in `RunningGameDialog`. One game runs at a time, so this offers no second
 * start while another one runs: it says which one, and offers to end it.
 *
 * ## Guests get no row
 *
 * A guest is a seat with no roster row, so there is nobody to attach a claim or an attendance
 * row to. They count towards the head count that chose the game and towards nothing after it,
 * and the panel says so rather than quietly dropping them.
 */
export function MarkPlayed({
  activity,
  defaultPersonIds,
  gameId,
  gameName,
  guestCount = 0,
  idPrefix,
  onLogged,
  people,
}: {
  activity: ActivityId
  /** Who to tick when the panel opens — the table Tonight already knows about. */
  defaultPersonIds: readonly string[]
  gameId: string
  gameName: string
  guestCount?: number
  /** Stable ids for the browser gates. One panel per card, so one prefix per card. */
  idPrefix: string
  onLogged: () => void | Promise<void>
  people: readonly Person[]
}) {
  const [step, setStep] = useState<
    "idle" | "logging" | "starting"
  >("idle")
  const [chosen, setChosen] = useState<string[]>([
    ...defaultPersonIds,
  ])
  const [isBusy, setIsBusy] = useState(false)
  const [logged, setLogged] =
    useState<LoggedPlayResult | null>(null)
  const { receivedAt, running } = useRunningGame()

  const open = (next: "logging" | "starting") => {
    setChosen([...defaultPersonIds])
    setStep(next)
  }

  const logPlay = async () => {
    setIsBusy(true)
    try {
      const res = await api<{ knownHow: KnownHowClaim[] }>(
        "POST",
        "/api/board-games/plays",
        { gameId, personIds: chosen },
      )
      const claims = await proposeClaims({
        claims: res.knownHow,
        gameId,
        personIds: chosen,
      })
      setLogged({ ...claims, personIds: chosen })
      setStatus(
        chosen.length
          ? `Logged ${gameName} for ${chosen
              .map(
                (id) =>
                  people.find((person) => person.id === id)
                    ?.displayName ?? id,
              )
              .join(", ")}.`
          : `Logged ${gameName}. Nobody named.`,
        "ok",
      )
      await onLogged()
    } catch (error) {
      setStatus(
        `Could not log the play: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setIsBusy(false)
    }
  }

  const start = async () => {
    setIsBusy(true)
    try {
      await startGame(gameId, chosen)
      setStep("idle")
      setStatus(`Started ${gameName}.`, "ok")
    } catch (error) {
      setStatus(
        `Could not start the game: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setIsBusy(false)
    }
  }

  if (logged) {
    return (
      <LoggedPlay
        activity={activity}
        gameId={gameId}
        idPrefix={idPrefix}
        people={people}
        result={logged}
      />
    )
  }

  // The card of the game that is being played. "We played this" would log it a second time.
  if (running?.gameId === gameId) {
    return (
      <div className="markplayed" id={`${idPrefix}-panel`}>
        <p className="mplabel" id={`${idPrefix}-running`}>
          {running.pausedAt === null ? "Playing" : "Paused"}{" "}
          ·{" "}
          <PlayClock
            game={running}
            receivedAt={receivedAt}
          />
        </p>
        <div className="mpactions">
          <Button
            id={`${idPrefix}-end`}
            intent="accent"
            onClick={() => askAboutRunningGame("end")}
            size="sm"
          >
            End game
          </Button>
        </div>
      </div>
    )
  }

  if (step === "idle") {
    return (
      <>
        <Button
          id={`${idPrefix}-start`}
          intent="accent"
          onClick={() => open("starting")}
          size="sm"
        >
          Start game
        </Button>
        <Button
          id={`${idPrefix}-played`}
          onClick={() => open("logging")}
          size="sm"
        >
          We played this
        </Button>
      </>
    )
  }

  const isStarting = step === "starting"

  if (isStarting && running) {
    return (
      <div className="markplayed" id={`${idPrefix}-panel`}>
        <p className="mplabel" id={`${idPrefix}-blocked`}>
          {running.title} is still running.
        </p>
        <p className="subhint">
          One game runs at a time. End that one or cancel it
          first, then start this one.
        </p>
        <div className="mpactions">
          <Button
            id={`${idPrefix}-end-other`}
            intent="accent"
            onClick={() => askAboutRunningGame("end")}
            size="sm"
          >
            End {running.title}
          </Button>
          <Button
            id={`${idPrefix}-cancel`}
            onClick={() => setStep("idle")}
            size="sm"
          >
            Not now
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="markplayed" id={`${idPrefix}-panel`}>
      <p className="mplabel">
        {isStarting ? "Who is playing?" : "Who played?"}
      </p>

      {people.length === 0 ? (
        // A real state, not a failure: the roster arrives with an owner-confirmed import
        // that no agent may run. The play still logs — it just cannot be attributed, and
        // saying that is better than a control that looks broken.
        <p className="subhint" id={`${idPrefix}-nopeople`}>
          No people yet. The roster arrives with the
          owner-confirmed import, so this play can be logged
          but not attributed.
        </p>
      ) : (
        <div className="mppeople">
          <CheckboxGroup
            checked={chosen}
            id={`${idPrefix}-people`}
            onToggle={(value, isChecked) =>
              setChosen((prev) =>
                isChecked
                  ? [...prev, value]
                  : prev.filter((id) => id !== value),
              )
            }
            options={people.map((person) => ({
              label: person.displayName,
              value: person.id,
            }))}
            // The DEFAULT is the second writer — reopening the panel reseeds it. Never
            // key on `chosen`, which the user's own clicks write.
            seedKey={`${gameId}:${[...defaultPersonIds].join(",")}`}
          />
        </div>
      )}

      {guestCount > 0 ? (
        <p className="subhint">
          {guestCount} guest
          {guestCount === 1 ? "" : "s"} at the table. A
          guest has no roster row, so nothing is recorded
          against them.
        </p>
      ) : null}

      <div className="mpactions">
        <Button
          id={`${idPrefix}-${isStarting ? "begin" : "log"}`}
          intent="accent"
          isDisabled={isBusy}
          onClick={() =>
            void (isStarting ? start() : logPlay())
          }
          size="sm"
        >
          {isStarting ? "Start" : "Log it"} ·{" "}
          {peopleLabel(chosen.length)}
        </Button>
        <Button
          id={`${idPrefix}-cancel`}
          isDisabled={isBusy}
          onClick={() => setStep("idle")}
          size="sm"
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}
