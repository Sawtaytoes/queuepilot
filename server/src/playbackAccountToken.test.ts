// Which token a push plays with when the profile it names has lost its own.
import { beforeEach, expect, test, vi } from "vitest"

const ctl = vi.hoisted(() => ({
  token: null as string | null,
  requests: [] as { path: string; token: string }[],
}))
vi.mock("./config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.js")>()),
  PLEX_TOKEN: "owner-token",
  PLEX_URL: "http://192.0.2.10:32400",
}))
vi.mock("./plex.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plex.js")>()),
  accountToken: async () => ctl.token,
  machineIdentifier: async () => "test-server",
  // Only the server's own identity is read through this.
  plexGet: async () => ({
    MediaContainer: { machineIdentifier: "test-server" },
  }),
}))
vi.mock("./sets.js", () => ({ getSet: async () => null }))
vi.mock("./adb.js", () => ({
  usesModernPlayback: async () => false,
}))
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  request: async (
    url: string,
    { headers }: { headers: Record<string, string> },
  ) => {
    ctl.requests.push({
      path: new URL(url).pathname,
      token: headers["X-Plex-Token"] || "",
    })
    return {
      statusCode: 200,
      body: {
        text: async () =>
          JSON.stringify({
            MediaContainer: { playQueueID: 77, size: 1 },
          }),
      },
    }
  },
}))

import { playRatingKeys } from "./playback.js"

const device = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client" as const,
  default: false,
}

beforeEach(() => {
  ctl.token = null
  ctl.requests = []
})

test("a title is not played as the owner when its profile has no token", async () => {
  const result = await playRatingKeys(["5"], {
    device,
    userUuid: "kid-uuid",
  })
  expect(result).toMatchObject({
    played: false,
    error: expect.stringMatching(/did not give access/),
  })
  expect(ctl.requests).toEqual([])
})

test("a title plays with its profile's token, start to finish", async () => {
  ctl.token = "kid-token"
  expect(
    await playRatingKeys(["5"], {
      device,
      userUuid: "kid-uuid",
    }),
  ).toMatchObject({ played: true, playQueueID: 77 })
  expect(ctl.requests.map(({ path }) => path)).toEqual(
    expect.arrayContaining([
      "/playQueues",
      "/player/playback/playMedia",
    ]),
  )
  expect(
    new Set(ctl.requests.map(({ token }) => token)),
  ).toEqual(new Set(["kid-token"]))
})

test("the owner's title, and a queue, still play with the server's token", async () => {
  for (const options of [
    { device },
    { device, setName: "holiday", userUuid: "kid-uuid" },
  ])
    expect(
      await playRatingKeys(["5"], options),
    ).toMatchObject({ played: true })
  expect(
    new Set(ctl.requests.map(({ token }) => token)),
  ).toEqual(new Set(["owner-token"]))
})
