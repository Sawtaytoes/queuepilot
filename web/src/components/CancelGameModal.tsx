import { Button } from "@charcuterie/ui"
import { useState } from "react"
import type { RunningGame } from "../lib/types"
import {
  cancelGame,
  closeRunningGameDialog,
} from "../state/runningGame"
import { setStatus } from "../state/store"
import { Modal } from "./Modal"

/** Cancel asks first, because the time cannot be brought back. */
export function CancelGameModal({
  game,
}: {
  game: RunningGame
}) {
  const [isSaving, setIsSaving] = useState(false)

  const cancel = async () => {
    setIsSaving(true)
    try {
      await cancelGame(game.playId)
      setStatus(
        `Cancelled ${game.title}. No play was logged.`,
        "ok",
      )
    } catch (error) {
      setStatus((error as Error).message, "err")
    } finally {
      closeRunningGameDialog()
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
            onClick={closeRunningGameDialog}
          >
            Keep playing
          </Button>
          <Button
            id="cancelgame-confirm"
            intent="danger"
            isDisabled={isSaving}
            type="submit"
          >
            Cancel the game
          </Button>
        </>
      }
      id="cancelgamemodal"
      isOpen
      onClose={closeRunningGameDialog}
      onSubmit={() => void cancel()}
      title={`Cancel ${game.title}?`}
      titleId="cancelgamemodal-title"
    >
      <p className="subhint">
        The time is thrown away, and no play is logged.
      </p>
    </Modal>
  )
}
