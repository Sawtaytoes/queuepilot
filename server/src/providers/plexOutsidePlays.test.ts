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

describe("a collection's members", () => {
  /** Two libraries: "Shorts" is in the second, and a third read would be a wrong one. */
  const clientWith = (memberKey: string) => {
    const paths: string[] = []
    const client: PlexClient = {
      container(path: string): PlexMediaContainer {
        paths.push(path)
        if (path.startsWith("/library/sections/2/"))
          return {
            Metadata: [
              { ratingKey: "70", title: "Shorts" },
            ],
          } as PlexMediaContainer
        if (path === "/library/collections/70/children")
          return {
            Metadata: [
              { ratingKey: memberKey, type: "show" },
            ],
          } as PlexMediaContainer
        return { Metadata: [] } as PlexMediaContainer
      },
      accountToken: () => null,
    }
    return { client, paths }
  }
  const cfg = { queue_sections: [1, 2] }

  test("come from the queue's own libraries, through the provider's own client", async () => {
    const first = clientWith("500")
    const second = clientWith("600")
    const membersIn = async (client: PlexClient) =>
      plexProvider({
        client,
        resolveProfileUser,
      }).collectionMembers?.({ cfg, names: ["Shorts"] })
    expect(
      (await membersIn(first.client))?.get("Shorts"),
    ).toEqual(new Set(["500"]))
    expect(first.paths).toHaveLength(3)
    // Another client's answer is never served from the first one's.
    expect(
      (await membersIn(second.client))?.get("Shorts"),
    ).toEqual(new Set(["600"]))
  })

  test("are empty for a name no library holds", async () => {
    const provider = plexProvider({
      client: clientWith("500").client,
      resolveProfileUser,
    })
    const members = await provider.collectionMembers?.({
      cfg,
      names: ["Nothing"],
    })
    expect(members?.get("Nothing")).toEqual(new Set())
  })
})
