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
 */
export async function proposeClaims({
  claims,
  gameId,
  personIds,
}: {
  claims: readonly KnownHowClaim[]
  gameId: string
  personIds: readonly string[]
}): Promise<{ created: string[]; known: string[] }> {
  const already = knownHowFor(claims, gameId)
  const created = knownHowProposal(personIds).filter(
    (id) => !already.includes(id),
  )
  for (const personId of created)
    await setClaim(gameId, personId, true)
  return {
    created,
    known: [...new Set([...already, ...created])],
  }
}
