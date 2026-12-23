import { useSyncExternalStore } from "react"

import { api } from "../lib/api"
import type {
  EndedGameResponse,
  RunningGame,
  RunningGameState,
} from "../lib/types"

/**
 * The board game that is being played now, and the question that is open about it.
 *
 * A slice of its own, like `state/people.ts`. The SERVER holds the clock: this store only repeats
 * what it last said, from the live event `board-game`, from the answer to a change, and from a read
 * when a tab comes back to the front. So a reload and a second phone show the same time.
 */
export type RunningGameSnapshot = {
  running: RunningGame | null
  /** This device's clock when `running` arrived. The page counts on from here. */
  receivedAt: number
  /** The open question, and the game it is about. That game may have ended on another page. */
  dialog: {
    kind: "cancel" | "end"
    game: RunningGame
  } | null
  /** Moves when a game stops running, so a list of plays can be read again. */
  stoppedCount: number
}

let snapshot: RunningGameSnapshot = {
  dialog: null,
  receivedAt: 0,
  running: null,
  stoppedCount: 0,
}
let serverTime = ""

const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const set = (patch: Partial<RunningGameSnapshot>) => {
  snapshot = { ...snapshot, ...patch }
  for (const listener of listeners) listener()
}

export const getRunningGame = () => snapshot

export const useRunningGame = () =>
  useSyncExternalStore(
    subscribe,
    getRunningGame,
    getRunningGame,
  )

/** The live event. It arrives in order, so it always counts. */
export function showRunningGame(
  state: RunningGameState,
): void {
  const previous = snapshot.running
  serverTime = state.serverTime
  set({
    receivedAt: Date.now(),
    running: state.running,
    stoppedCount:
      previous && previous.playId !== state.running?.playId
        ? snapshot.stoppedCount + 1
        : snapshot.stoppedCount,
  })
}

/** An answer to a request. Slow ones arrive after a newer event, and must not take it back. */
const showAnswer = (state: RunningGameState) => {
  if (state.serverTime >= serverTime) showRunningGame(state)
}

const PATH = "/api/board-games/plays/running"

/** A tab that slept can have missed events. The next event fills in a read that fails. */
export async function refreshRunningGame(): Promise<void> {
  try {
    showAnswer(await api<RunningGameState>("GET", PATH))
  } catch {
    /* the next event fills it in */
  }
}

export async function startGame(
  gameId: string,
  personIds: readonly string[],
): Promise<void> {
  showAnswer(
    await api<RunningGameState>("POST", PATH, {
      gameId,
      personIds,
    }),
  )
}

export async function setGamePaused(
  playId: string,
  isPaused: boolean,
): Promise<void> {
  showAnswer(
    await api<RunningGameState>(
      "POST",
      `${PATH}/${playId}/${isPaused ? "pause" : "resume"}`,
    ),
  )
}

/** End it and log the play. Without `endedAt` it ended now, or when it was paused. */
export async function endGame(
  playId: string,
  endedAt: string | null,
): Promise<EndedGameResponse> {
  const answer = await api<EndedGameResponse>(
    "POST",
    `${PATH}/${playId}/end`,
    endedAt === null ? {} : { endedAt },
  )
  showAnswer(answer)
  return answer
}

/** Forget it. No play is logged. */
export async function cancelGame(
  playId: string,
): Promise<void> {
  showAnswer(
    await api<RunningGameState>(
      "DELETE",
      `${PATH}/${playId}`,
    ),
  )
}

export const askAboutRunningGame = (
  kind: "cancel" | "end",
): void => {
  if (snapshot.running)
    set({ dialog: { game: snapshot.running, kind } })
}

export const closeRunningGameDialog = (): void =>
  set({ dialog: null })
