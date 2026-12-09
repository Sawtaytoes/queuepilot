import { describe, expect, test } from "vitest"

import type { PlexMediaContainer } from "../types.js"
import { historyRows, watchedForSet } from "./select.js"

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

describe("historyRows", () => {
  /** A history of `total` rows, served `page` at a time; `change` edits one read's answer. */
  const history = (
    total: number,
    change: (
      start: number,
      answer: PlexMediaContainer,
    ) => PlexMediaContainer = (_start, answer) => answer,
  ) => {
    const reads: number[] = []
    let inFlight = 0
    let mostInFlight = 0
    const rows = Array.from(
      { length: total },
      (_, index) => ({
        ratingKey: String(index),
      }),
    )
    const client = {
      async container(
        path: string,
      ): Promise<PlexMediaContainer> {
        const query = new URLSearchParams(
          path.split("?")[1],
        )
        const start = Number(
          query.get("X-Plex-Container-Start"),
        )
        const size = Number(
          query.get("X-Plex-Container-Size"),
        )
        reads.push(start)
        inFlight += 1
        mostInFlight = Math.max(mostInFlight, inFlight)
        // Later pages answer first, so the order of the answer must come from the request.
        await new Promise((resolve) =>
          setTimeout(resolve, 10 - start / 100),
        )
        inFlight -= 1
        return change(start, {
          Metadata: rows.slice(start, start + size),
          totalSize: rows.length,
        })
      },
      accountToken: async () => null,
    }
    return {
      client,
      reads,
      keys: rows.map((row) => row.ratingKey),
      mostInFlight: () => mostInFlight,
    }
  }

  test("reads the pages after the first a few at a time, and keeps their order", async () => {
    const plex = history(1_150)
    const rows = await historyRows(plex.client, 1, 10, 100)
    expect(rows.map((row) => row.ratingKey)).toEqual(
      plex.keys,
    )
    expect(plex.reads[0]).toBe(0)
    expect(
      [...plex.reads].sort((left, right) => left - right),
    ).toEqual(
      Array.from({ length: 12 }, (_, index) => index * 100),
    )
    expect(plex.mostInFlight()).toBe(4)
  })

  test("reads one page when it holds the whole history", async () => {
    const plex = history(80)
    expect(
      (await historyRows(plex.client, 1, 10, 100)).length,
    ).toBe(80)
    expect(plex.reads).toEqual([0])
  })

  test("reads the history again one page at a time when it changed while it was read", async () => {
    let isChanged = true
    const plex = history(350, (start, answer) => {
      if (start !== 200 || !isChanged) return answer
      isChanged = false
      return {
        ...answer,
        totalSize: 351,
      }
    })
    const rows = await historyRows(plex.client, 1, 10, 100)
    expect(rows.map((row) => row.ratingKey)).toEqual(
      plex.keys,
    )
    expect(plex.reads.slice(4)).toEqual([0, 100, 200, 300])
  })

  test("follows a short first page one page at a time, as iterHistory does", async () => {
    const plex = history(250, (start, answer) =>
      start === 0
        ? {
            ...answer,
            Metadata: answer.Metadata?.slice(0, 60),
          }
        : answer,
    )
    const rows = await historyRows(plex.client, 1, 10, 100)
    expect(rows.map((row) => row.ratingKey)).toEqual(
      plex.keys,
    )
    expect(plex.reads).toEqual([0, 60, 160])
  })
})
