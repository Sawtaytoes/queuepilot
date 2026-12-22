// Whose token a search and a profile's token request really use, down to the HTTP request.
import {
  afterEach,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"

const http = vi.hoisted(() => ({
  requests: [] as { url: string; token: string }[],
  isPlexTvUp: true,
}))
vi.mock("./config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.js")>()),
  PLEX_TOKEN: "owner-token",
  PLEX_URL: "http://plex.example",
}))
vi.mock("./plexTv.js", () => ({
  plextv: async (path: string) => {
    http.requests.push({ url: path, token: "" })
    if (!http.isPlexTvUp)
      throw new Error("plex.tv is unreachable")
    return path.includes("/switch")
      ? { authToken: "switched" }
      : [
          {
            clientIdentifier: "home-server",
            accessToken: "kids-token",
          },
        ]
  },
}))
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  request: async (
    url: string,
    options: { headers: Record<string, string> },
  ) => {
    http.requests.push({
      url,
      token: options.headers["X-Plex-Token"] ?? "",
    })
    return {
      statusCode: 200,
      body: {
        json: async () => ({
          MediaContainer: {
            machineIdentifier: "home-server",
            Metadata: [
              {
                ratingKey: "5",
                type: "movie",
                title: "Film",
              },
            ],
          },
        }),
      },
    }
  },
}))

import { accountToken, search } from "./plex.js"

beforeEach(() => {
  http.requests = []
  http.isPlexTvUp = true
})
afterEach(() => {
  vi.useRealTimers()
})

test("a search sends the token it is given, and the owner's without one", async () => {
  expect(
    await search([1], "Film", { token: "kids-token" }),
  ).toHaveLength(1)
  await search([1], "Film")
  expect(http.requests.map(({ token }) => token)).toEqual([
    "kids-token",
    "owner-token",
  ])
})

test("a failed token request is tried again after a minute, and a good token is kept", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  http.isPlexTvUp = false
  expect(await accountToken("kids-uuid")).toBeNull()
  http.isPlexTvUp = true
  http.requests = []
  // One page asks for the same profile many times; plex.tv is not asked again for each.
  expect(await accountToken("kids-uuid")).toBeNull()
  expect(http.requests).toEqual([])

  vi.setSystemTime(Date.now() + 60_000)
  expect(await accountToken("kids-uuid")).toBe("kids-token")
  http.requests = []
  expect(await accountToken("kids-uuid")).toBe("kids-token")
  expect(http.requests).toEqual([])
})
