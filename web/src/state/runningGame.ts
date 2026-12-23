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
  /** How far the server's clock is ahead of this device's. End times are in the server's time. */
  clockAheadMs: number
  /** The open question, and the game it is about. That game may have ended on another page. */
  dialog: {
    kind: "cancel" | "end"
    game: RunningGame
  } | null
  /** Moves when a play or a claim can have changed here, so a page reads them again. */
  logCount: number
}

let snapshot: RunningGameSnapshot = {
  clockAheadMs: 0,
  dialog: null,
  logCount: 0,
  receivedAt: 0,
  running: null,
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

/**
 * The live event, or the answer to a change. The two come over different connections, so an older
 * one can arrive last, and it must not take the newer one back.
 */
export function showRunningGame(
  state: RunningGameState,
): void {
  if (state.serverTime < serverTime) return
  const previous = snapshot.running
  const receivedAt = Date.now()
  serverTime = state.serverTime
  set({
    clockAheadMs: Date.parse(serverTime) - receivedAt,
    logCount:
      previous && previous.playId !== state.running?.playId
        ? snapshot.logCount + 1
        : snapshot.logCount,
    receivedAt,
    running: state.running,
  })
}

/** A new connection. The server may have another clock now, so its next event counts in any case. */
export const forgetServerTime = (): void => {
  serverTime = ""
}

/** A "knows the rules" claim was saved or taken back after a play. */
export const noteClaimsChanged = (): void =>
  set({ logCount: snapshot.logCount + 1 })

const PATH = "/api/board-games/plays/running"

/** A tab that slept can have missed events. The next event fills in a read that fails. */
export async function refreshRunningGame(): Promise<void> {
  try {
    const state = await api<RunningGameState>("GET", PATH)
    // A read from the same millisecond as a change can be from before it.
    if (state.serverTime !== serverTime)
      showRunningGame(state)
  } catch {
    /* the next event fills it in */
  }
}

export async function startGame(
  gameId: string,
  personIds: readonly string[],
): Promise<void> {
  showRunningGame(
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
  showRunningGame(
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
  showRunningGame(answer)
  return answer
}

/** Forget it. No play is logged. */
export async function cancelGame(
  playId: string,
): Promise<void> {
  showRunningGame(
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
