import { useSyncExternalStore } from "react"

import { api } from "../lib/api"
import { storedMembers } from "../lib/memberTiles"
import type { ChannelMember } from "../lib/types"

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
const unsaved = new Map<string, ChannelMember[]>()

/** Saves go out one at a time: each replaces the whole list, so the last must land last. */
let lastSave: Promise<void> = Promise.resolve()

/** How many saves of each queue have settled. */
const settledCounts = new Map<string, number>()

const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)

  return () => {
    listeners.delete(listener)
  }
}

export const unsavedMembers = (setId: string) =>
  unsaved.get(setId)

/** Changes each time a save of this queue settles: the server's members are current again. */
export const useSettledMemberSaves = (setId: string) =>
  useSyncExternalStore(
    subscribe,
    () => settledCounts.get(setId) ?? 0,
  )

/**
 * OPTIMISTIC write: the tiles are the edit already, and their list goes out in the background.
 * Whatever the answer, the grid then re-syncs from the server, so a refused edit can't linger.
 * Rejects when the save was refused.
 *
 * The registry in `store.ts` plays no part. It carries every queue at once and has several
 * readers, so a late answer to one of them can hold this queue as it was before the save.
 */
export async function saveMembers(
  setId: string,
  tiles: ChannelMember[],
): Promise<void> {
  unsaved.set(setId, tiles)

  const save = lastSave.then(() =>
    api<unknown>("PATCH", `/api/sets/${setId}`, {
      members: storedMembers(tiles),
    }),
  )

  lastSave = save.then(
    () => undefined,
    () => undefined,
  )

  try {
    await save
  } finally {
    // A save that a newer one has overtaken settles nothing: the newer one does it for both.
    if (unsaved.get(setId) === tiles) {
      unsaved.delete(setId)
      settledCounts.set(
        setId,
        (settledCounts.get(setId) ?? 0) + 1,
      )

      for (const listener of listeners) listener()
    }
  }
}
