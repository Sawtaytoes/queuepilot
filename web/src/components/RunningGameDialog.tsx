import { useRunningGame } from "../state/runningGame"
import { CancelGameModal } from "./CancelGameModal"
import { EndGameModal } from "./EndGameModal"

/** The question that is open about the running game: end it, or cancel it. */
export function RunningGameDialog() {
  const { dialog } = useRunningGame()
  if (!dialog) return null
  return dialog.kind === "end" ? (
    <EndGameModal
      game={dialog.game}
      key={dialog.game.playId}
    />
  ) : (
    <CancelGameModal
      game={dialog.game}
      key={dialog.game.playId}
    />
  )
}
