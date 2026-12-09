import { describe, expect, test } from "vitest"

import type { PlexMediaContainer } from "../types.js"
import { watchedForSet } from "./select.js"

describe("watchedForSet", () => {
  test("reads every account and section at once, keeps each read's pages in order, and returns their union", async () => {
    const reads: string[] = []
    let inFlight = 0
    let mostInFlight = 0
    // Two pages for account 1 in section 10; one page for every other read.
    const pages: Record<string, string[][]> = {
      "1/10": [["a", "b"], ["c"]],
      "1/20": [["d"]],
      "2/10": [["b", "e"]],
      "2/20": [[]],
    }
    const client = {
      async container(
        path: string,
      ): Promise<PlexMediaContainer> {
        const query = new URLSearchParams(
          path.split("?")[1],
        )
        const read = `${query.get("accountID")}/${query.get("librarySectionID")}`
        const start = Number(
          query.get("X-Plex-Container-Start"),
        )
        reads.push(`${read}@${start}`)
        inFlight += 1
        mostInFlight = Math.max(mostInFlight, inFlight)
        await new Promise((resolve) =>
          setTimeout(resolve, 1),
        )
        inFlight -= 1
        const readPages = pages[read] ?? [[]]
        const index = start === 0 ? 0 : 1
        const rows = readPages[index] ?? []
        return {
          Metadata: rows.map((ratingKey) => ({
            ratingKey,
          })),
          totalSize: readPages.flat().length,
        }
      },
      accountToken: async () => null,
    }
    const watched = await watchedForSet(
      client,
      { episodic_sections: [10], item_sections: [20] },
      {
        plex_user: null,
        account_id: 1,
        user_uuid: null,
        allowed_ratings: null,
        movie_ratings: null,
        watch_count_accounts: [1, 2],
        movie_excludes: [],
      },
    )
    expect([...watched].sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ])
    expect(mostInFlight).toBe(4)
    expect(
      reads.filter((read) => read.startsWith("1/10")),
    ).toEqual(["1/10@0", "1/10@2"])
    expect(reads).toHaveLength(5)
  })
})
