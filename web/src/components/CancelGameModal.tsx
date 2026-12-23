import { Button } from "@charcuterie/ui"
import { useState } from "react"
import { GAME_GONE } from "../lib/runningGame"
import type { RunningGame } from "../lib/types"
import {
  cancelGame,
  closeRunningGameDialog,
  refreshRunningGame,
  useRunningGame,
} from "../state/runningGame"
import { setStatus } from "../state/store"
import { Modal } from "./Modal"

/** Cancel asks first, because the time cannot be brought back. */
export function CancelGameModal({
  game: opened,
}: {
  game: RunningGame
}) {
  const { running } = useRunningGame()
  const game =
    running?.playId === opened.playId ? running : opened
  const [isSaving, setIsSaving] = useState(false)
  const isGone =
    running?.playId !== opened.playId && !isSaving

  // Said here, because the dialog covers the header and the front page has none.
  const [problem, setProblem] = useState<string | null>(
    null,
  )

  const close = () => {
    if (!isSaving) closeRunningGameDialog()
  }

  const cancel = async () => {
    if (isSaving || isGone) return
    setIsSaving(true)
    setProblem(null)
    try {
      await cancelGame(game.playId)
      setStatus(
        `Canceled ${game.title}. No play was logged.`,
        "ok",
      )
      closeRunningGameDialog()
    } catch (error) {
      setProblem(
        `Could not cancel the game: ${(error as Error).message}`,
      )
      void refreshRunningGame()
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Modal
      footer={
        <>
          <span className="spacer" />
          <Button
            appearance="outline"
            id="cancelgame-keep"
            intent="neutral"
            isDisabled={isSaving}
            onClick={close}
          >
            {isGone ? "Close" : "Keep playing"}
          </Button>
          {isGone ? null : (
            <Button
              id="cancelgame-confirm"
              intent="danger"
              isDisabled={isSaving}
              type="submit"
            >
              Cancel the game
            </Button>
          )}
        </>
      }
      id="cancelgamemodal"
      isOpen
      onClose={close}
      onSubmit={() => void cancel()}
      title={`Cancel ${game.title}?`}
      titleId="cancelgamemodal-title"
    >
      <p className="subhint" id="cancelgame-what">
        {isGone
          ? GAME_GONE
          : "The time is thrown away, and no play is logged."}
      </p>
      {problem && !isGone ? (
        <p
          className="subhint"
          id="cancelgame-problem"
          role="alert"
        >
          {problem}
        </p>
      ) : null}
    </Modal>
  )
}
