import { Button } from "@charcuterie/ui"
import { useState } from "react"
import { knownHowLabel } from "../lib/boardGames"
import {
  claimsFailedLabel,
  setClaim,
} from "../lib/knownHow"
import type { ActivityId } from "../lib/tonight"
import type { Person } from "../lib/types"
import { noteClaimsChanged } from "../state/runningGame"
import { setStatus } from "../state/store"
import { CheckboxGroup } from "./CheckboxGroup"

/** What a finished play wrote. Both ways to finish one end here. */
export type LoggedPlayResult = {
  personIds: readonly string[]
  /** Who this finish CREATED a claim for. Exactly what Undo takes back — no more. */
  created: readonly string[]
  /** Why a claim was not saved, or null. */
  failed: string | null
  /** Everybody who knows the game now. */
  known: readonly string[]
}

/**
 * The play is logged: who it is for, who knows the rules, and **Change** and **Undo** for that.
 *
 * `MarkPlayed` shows it after "We played this", and the running game shows it after End.
 */
export function LoggedPlay({
  activity,
  gameId,
  idPrefix,
  note,
  people,
  result,
}: {
  activity: ActivityId
  gameId: string
  idPrefix: string
  /** Goes after the names, such as how long the play took. */
  note?: string
  people: readonly Person[]
  result: LoggedPlayResult
}) {
  const { personIds } = result
  const [isCustomizing, setIsCustomizing] = useState(false)
  const [isBusy, setIsBusy] = useState(false)
  const [created, setCreated] = useState([
    ...result.created,
  ])
  const [known, setKnown] = useState([...result.known])
  // Said here and not in the header, which a dialog covers and the front page does not have.
  const [problem, setProblem] = useState(
    result.failed === null
      ? null
      : claimsFailedLabel(result.failed),
  )

  const label = knownHowLabel(activity)
  const listOf = (ids: readonly string[]) =>
    ids
      .map(
        (id) =>
          people.find((person) => person.id === id)
            ?.displayName ?? id,
      )
      .join(", ")

  /** Take back exactly the claims this finish created, and say so. */
  const undo = async () => {
    setIsBusy(true)
    setProblem(null)
    try {
      for (const personId of created) {
        setKnown(await setClaim(gameId, personId, false))
        setCreated((prev) =>
          prev.filter((id) => id !== personId),
        )
      }
      setStatus(
        `Undone — nobody's "${label.toLowerCase()}" changed.`,
        "ok",
      )
    } catch (error) {
      setProblem(
        `Could not undo that: ${(error as Error).message}`,
      )
    } finally {
      setIsBusy(false)
      noteClaimsChanged()
    }
  }

  const problemLine = problem ? (
    <p
      className="subhint"
      id={`${idPrefix}-problem`}
      role="alert"
    >
      {problem}
    </p>
  ) : null

  if (isCustomizing) {
    return (
      <div className="markplayed" id={`${idPrefix}-panel`}>
        <p className="mplabel">{label}</p>
        <div className="mppeople">
          <CheckboxGroup
            checked={known}
            id={`${idPrefix}-known`}
            onToggle={(value, isChecked) => {
              // Written straight through, one tick per call — the same door the person
              // lookup uses to answer "yes, still".
              setKnown((prev) =>
                isChecked
                  ? [...prev, value]
                  : prev.filter((id) => id !== value),
              )
              void setClaim(gameId, value, isChecked)
                .then((saved) => {
                  setProblem(null)
                  setKnown(saved)
                  if (!isChecked)
                    setCreated((prev) =>
                      prev.filter((id) => id !== value),
                    )
                  noteClaimsChanged()
                })
                .catch((error: unknown) => {
                  setKnown((prev) =>
                    isChecked
                      ? prev.filter((id) => id !== value)
                      : [...new Set([...prev, value])],
                  )
                  setProblem(
                    `Could not save that: ${(error as Error).message}`,
                  )
                })
            }}
            options={people.map((person) => ({
              label: person.displayName,
              value: person.id,
            }))}
            seedKey={`${gameId}:known:${known.join(",")}`}
          />
        </div>
        {problemLine}
        <div className="mpactions">
          <Button
            id={`${idPrefix}-donecustom`}
            onClick={() => setIsCustomizing(false)}
            size="sm"
          >
            Done
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="markplayed" id={`${idPrefix}-panel`}>
      <p className="mplabel" id={`${idPrefix}-result`}>
        {personIds.length === 0
          ? "Logged. Nobody named."
          : `Logged for ${listOf(personIds)}.`}
        {note ? ` ${note}` : null}
      </p>
      <p className="subhint" id={`${idPrefix}-known-line`}>
        {known.length === 0
          ? `Nobody is marked as "${label.toLowerCase()}" for this one.`
          : `${label}: ${listOf(known)}.`}
      </p>
      {problemLine}
      <div className="mpactions">
        <Button
          id={`${idPrefix}-change`}
          isDisabled={isBusy || people.length === 0}
          onClick={() => setIsCustomizing(true)}
          size="sm"
        >
          Change
        </Button>
        {created.length > 0 ? (
          <Button
            id={`${idPrefix}-undo`}
            isDisabled={isBusy}
            onClick={() => void undo()}
            size="sm"
          >
            Undo
          </Button>
        ) : null}
      </div>
    </div>
  )
}
