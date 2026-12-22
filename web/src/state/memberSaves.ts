import { useSyncExternalStore } from "react"

import { api } from "../lib/api"
import type {
  ChannelMember,
  SetsResponse,
} from "../lib/types"
import { getState, setState } from "./store"

/**
 * The saves of a rule-based queue's MEMBERS that the server has not answered yet.
 *
 * While a queue is in here, everything the server says about its members is OLDER than the
 * screen, so the grid paints from here and not from a read. Without that rule a remove was
 * undone by its own re-read: the removed tile came back, every index with it, and the next
 * remove addressed the wrong slot.
 *
 * It is module state, like `store.ts`, because a save outlives the view that started it. A
 * person can leave the queue's page and come back while the save is still on its way, and the
 * new view must see that save, wait its own saves behind it, and hear when it settles.
 */
type UnsavedMembers = {
  /** The stored shape, as the PATCH sends it. */
  raw: unknown[]
  /** The same members as the tiles on screen, in screen order. */
  tiles: ChannelMember[]
}

const unsaved = new Map<string, UnsavedMembers>()

/** Saves go out one at a time: each replaces the whole list, so the last must land last. */
let lastSave: Promise<void> = Promise.resolve()

let settledCount = 0

const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}

export const unsavedMembers = (setId: string) =>
  unsaved.get(setId)

export const settledMemberSaves = () => settledCount

/** Changes each time a save settles, which is when the server's members are current again. */
export const useSettledMemberSaves = () =>
  useSyncExternalStore(subscribe, settledMemberSaves)

/**
 * After a save answered: re-read the registry, then tell the grid to read its tiles again.
 * A save that a newer one has overtaken does nothing here, because the newer one settles for
 * both of them.
 */
const settle = async (
  setId: string,
  saved: UnsavedMembers,
) => {
  const isNewest = () => unsaved.get(setId) === saved

  if (!isNewest()) return

  try {
    const reg = await api<SetsResponse>("GET", "/api/sets")

    if (!isNewest()) return

    setState({ reg })
  } catch {
    /* offline: leave the local view */
  }

  if (!isNewest()) return

  unsaved.delete(setId)
  settledCount += 1

  for (const listener of listeners) listener()
}

/**
 * OPTIMISTIC write: put the new list into the local registry FIRST (so the grid and the very
 * next edit both see it) and PATCH in the background. Whatever the answer, the grid then
 * re-syncs from the server, so a refused edit can't linger. Rejects when the save was refused.
 */
export async function saveMembers(
  setId: string,
  raw: unknown[],
  tiles: ChannelMember[],
): Promise<void> {
  const entry = { raw, tiles }

  unsaved.set(setId, entry)

  const local = getState().reg?.sets.find(
    (set) => set.id === setId,
  )

  if (local) local.members = raw

  const save = lastSave.then(() =>
    api<unknown>("PATCH", `/api/sets/${setId}`, {
      members: raw,
    }),
  )

  lastSave = save.then(
    () => undefined,
    () => undefined,
  )

  try {
    await save
  } finally {
    await settle(setId, entry)
  }
}
