import { api } from "./api"
import { knownHowFor, knownHowProposal } from "./boardGames"
import type { KnownHowClaim } from "./types"

/** One claim, stated or withdrawn. The ONLY door that creates one. Answers who knows it now. */
export async function setClaim(
  gameId: string,
  personId: string,
  isKnown: boolean,
): Promise<string[]> {
  const res = await api<{ knownHow: KnownHowClaim[] }>(
    "POST",
    `/api/board-games/${encodeURIComponent(gameId)}/known`,
    { isKnown, personId },
  )
  return knownHowFor(res.knownHow, gameId)
}

/**
 * Everyone at the table is proposed as knowing the game. Only the people who had NOT already said
 * so are written, so `created` is exactly what Undo owns — undoing must never withdraw a claim
 * somebody stated months ago.
 *
 * It never throws, because the play is in the log by now. A claim that cannot be saved is in
 * `failed`, and the ones that were saved still have their Undo.
 */
export async function proposeClaims({
  claims,
  gameId,
  personIds,
}: {
  claims: readonly KnownHowClaim[]
  gameId: string
  personIds: readonly string[]
}): Promise<{
  created: string[]
  /** Why a claim was not saved, or null when each one was. */
  failed: string | null
  known: string[]
}> {
  const already = knownHowFor(claims, gameId)
  const created: string[] = []
  let failed: string | null = null
  for (const personId of knownHowProposal(personIds)) {
    if (already.includes(personId)) continue
    try {
      await setClaim(gameId, personId, true)
      created.push(personId)
    } catch (error) {
      failed = (error as Error).message
    }
  }
  return {
    created,
    failed,
    known: [...new Set([...already, ...created])],
  }
}

/** The play itself is safe, and the panel under this message shows who is marked. */
export const claimsFailedLabel = (why: string): string =>
  `The play is logged, but not everybody is marked as knowing the rules: ${why}`
