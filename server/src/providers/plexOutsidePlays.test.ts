import { describe, expect, test } from "vitest"

import type { HomeUser } from "../plex.js"
import type {
  PlexClient,
  PlexMediaContainer,
} from "../types.js"
import { playOfHistoryRow, plexProvider } from "./plex.js"

// An invented Plex Home: the owner, two managed profiles, and nobody else. Account 900 is a
// friend outside the Home whose plays share the server's history.
const HOME: HomeUser[] = [
  {
    name: "Ada Owner",
    username: "ada",
    id: 1,
    uuid: null,
    admin: true,
    restricted: false,
  },
  {
    name: "Grace",
    username: null,
    id: 2001,
    uuid: "uuid-grace",
    admin: false,
    restricted: true,
  },
  {
    name: "Linus",
    username: null,
    id: 2002,
    uuid: "uuid-linus",
    admin: false,
    restricted: true,
  },
]

const HISTORY: Record<string, Record<string, unknown>[]> = {
  "1": [
    {
      historyKey: "/status/sessions/history/11",
      ratingKey: "101",
      type: "movie",
      viewedAt: 2000,
      accountID: 1,
    },
  ],
  "2001": [
    {
      historyKey: "/status/sessions/history/12",
      ratingKey: "301",
      parentKey: "/library/metadata/310",
      grandparentKey: "/library/metadata/300",
      type: "episode",
      viewedAt: 2100,
      accountID: 2001,
    },
    {
      // Plex answered with a row older than it was asked for.
      historyKey: "/status/sessions/history/5",
      ratingKey: "102",
      type: "movie",
      viewedAt: 500,
      accountID: 2001,
    },
  ],
  "900": [
    {
      historyKey: "/status/sessions/history/13",
      ratingKey: "103",
      type: "movie",
      viewedAt: 2200,
      accountID: 900,
    },
  ],
}

function fakeClient() {
  const paths: string[] = []
  const client: PlexClient = {
    container(path: string): PlexMediaContainer {
      paths.push(path)
      const account =
        new URLSearchParams(path.split("?")[1]).get(
          "accountID",
        ) ?? ""
      const rows = HISTORY[account] ?? []
      return {
        Metadata: rows,
        size: rows.length,
        totalSize: rows.length,
      } as PlexMediaContainer
    },
    accountToken: () => null,
  }
  return { client, paths }
}

const resolveProfileUser = async (
  title: string | null | undefined,
) =>
  HOME.find(
    (user) =>
      user.name === title || user.username === title,
  ) ?? null

describe("the Plex history a queue may count", () => {
  test("reads only the named profiles, bounded by the period, and resolves the owner by username", async () => {
    const { client, paths } = fakeClient()
    const provider = plexProvider({
      client,
      resolveProfileUser,
    })
    const result = await provider.outsidePlays?.({
      profiles: ["ada", "Grace", "Nobody"],
      sinceSec: 1000,
    })
    expect(result?.unknownProfiles).toEqual(["Nobody"])
    expect(
      result?.plays.map((play) => play.itemKey).sort(),
    ).toEqual(["101", "301"])
    expect(paths).toHaveLength(2)
    for (const path of paths) {
      const query = new URLSearchParams(path.split("?")[1])
      expect(query.get("viewedAt>")).toBe("1000")
      expect(["1", "2001"]).toContain(
        query.get("accountID"),
      )
    }
  })

  test("never reads an account outside the named profiles", async () => {
    const { client, paths } = fakeClient()
    const provider = plexProvider({
      client,
      resolveProfileUser,
    })
    const result = await provider.outsidePlays?.({
      profiles: ["Linus"],
      sinceSec: 0,
    })
    expect(result?.plays).toEqual([])
    expect(
      paths.every(
        (path) => !path.includes("accountID=900"),
      ),
    ).toBe(true)
  })

  test("names an episode's season and show from a history row's paths", () => {
    expect(
      playOfHistoryRow({
        historyKey: "/status/sessions/history/12",
        ratingKey: "301",
        parentKey: "/library/metadata/310",
        grandparentKey: "/library/metadata/300",
        viewedAt: 2100,
      }),
    ).toEqual({
      id: "/status/sessions/history/12",
      itemKey: "301",
      parentKeys: ["310", "300"],
      viewedAt: 2100,
    })
    expect(playOfHistoryRow({ viewedAt: 5 })).toBeNull()
  })
})

describe("a play's collections", () => {
  test("are read once per item through the provider's own client", async () => {
    let reads = 0
    const client: PlexClient = {
      container(): PlexMediaContainer {
        reads += 1
        return {
          Metadata: [
            {
              ratingKey: "555",
              Collection: [{ tag: "Shorts" }, {}],
            },
          ],
        } as PlexMediaContainer
      },
      accountToken: () => null,
    }
    const provider = plexProvider({
      client,
      resolveProfileUser,
    })
    expect(await provider.collectionsOf?.("555")).toEqual([
      "Shorts",
    ])
    expect(await provider.collectionsOf?.("555")).toEqual([
      "Shorts",
    ])
    expect(reads).toBe(1)
  })
})
