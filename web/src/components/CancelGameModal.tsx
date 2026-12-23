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
      void refreshRunningGame()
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
      onClose={closeRunningGameDialog}
      onSubmit={() => void cancel()}
      title={`Cancel ${game.title}?`}
      titleId="cancelgamemodal-title"
    >
      <p className="subhint" id="cancelgame-what">
        {isGone
          ? GAME_GONE
          : "The time is thrown away, and no play is logged."}
      </p>
    </Modal>
  )
}
