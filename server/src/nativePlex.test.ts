import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

vi.mock("./config.js", () => ({
  PLEX_CLIENT_IDENTIFIER: "fixture-client",
  PLEX_TOKEN: "fixture-owner",
}))

import {
  CLOUD_READ_TTL_MS,
  clearNativePlexCaches,
  nativeGrant,
  nativeHomeUsers,
  nativeLanguages,
  nativeScopeProof,
  nativeVerifiedProfile,
  verifiedFetch,
} from "./nativePlex.js"

let connections: {
  uri: string
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a Plex API field
  local: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- a Plex API field
  relay: boolean
}[]
let actualIdentity = "fixture-server"
beforeEach(() => {
  clearNativePlexCaches()
  connections = [
    {
      uri: "http://10.0.0.2:32400",
      local: true,
      relay: false,
    },
  ]
  actualIdentity = "fixture-server"
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (
        input: string,
        options?: RequestInit & { dispatcher?: unknown },
      ) => {
        expect(options?.dispatcher).toBeDefined() // Every new call opts into certificate verification.
        const userToken = (
          options?.headers as
            | Record<string, string>
            | undefined
        )?.["X-Plex-Token"]
        if (
          input.endsWith("/api/v2/user") &&
          userToken === "fixture-unavailable"
        )
          return new Response("", { status: 503 })
        if (
          input.endsWith("/api/v2/user") &&
          userToken === "fixture-languages"
        )
          return Response.json({
            id: 2,
            uuid: "grace-uuid",
            profile: {
              defaultAudioLanguage: "ja",
              autoSelectAudio: true,
              defaultSubtitleLanguage: " en ",
              autoSelectSubtitle: 1,
            },
          })
        if (input.endsWith("/api/v2/user"))
          return Response.json(
            (
              options?.headers as
                | Record<string, string>
                | undefined
            )?.["X-Plex-Token"] === "fixture-child"
              ? { id: 2, uuid: "grace-uuid" }
              : { id: 11, uuid: "owner-uuid" },
          )
        if (input.endsWith("/home/users/grace-uuid/switch"))
          return Response.json(
            { authToken: "fixture-switched-grace" },
            { status: 201 },
          )
        if (input.endsWith("/home/users"))
          return Response.json({
            users: [
              { id: 11, admin: true, title: "Ada" },
              { id: 2, uuid: "grace-uuid", title: "Grace" },
            ],
          })
        if (input.includes("/resources?"))
          return Response.json([
            {
              clientIdentifier: "fixture-server",
              provides: "server",
              accessToken: "fixture-scoped",
              connections,
            },
          ])
        if (input.endsWith("/identity")) {
          expect(
            (
              options?.headers as
                | Record<string, string>
                | undefined
            )?.["X-Plex-Token"],
          ).toBe("fixture-scoped")
          return Response.json({
            MediaContainer: {
              machineIdentifier: actualIdentity,
            },
          })
        }
        throw new Error("Unexpected fixture request")
      },
    ),
  )
})
describe("native profile languages", () => {
  test("reads the profile's plex.tv language settings, and null when plex.tv cannot say", async () => {
    expect(
      await nativeLanguages("fixture-languages"),
    ).toEqual({
      defaultAudioLanguage: "ja",
      autoSelectAudio: true,
      defaultSubtitleLanguage: "en",
      autoSelectSubtitle: 1,
    })
    // A user record with no `profile`, and a plex.tv failure, leave Plex's selection alone.
    expect(
      await nativeLanguages("fixture-child"),
    ).toBeNull()
    expect(
      await nativeLanguages("fixture-unavailable"),
    ).toBeNull()
  })
})
describe("native direct Plex grants", () => {
  test("verifies actual managed and owner identities", async () => {
    expect(
      (await nativeVerifiedProfile("fixture-child")).uuid,
    ).toBe("grace-uuid")
    expect(
      (await nativeVerifiedProfile("fixture-owner")).uuid,
    ).toBeNull()
    await expect(nativeVerifiedProfile("")).rejects.toThrow(
      "sign-in",
    )
  })
  test("derives a scoped direct connection and requires matching server identity", async () => {
    expect(
      (await nativeGrant("fixture-child", "fixture-server"))
        .token,
    ).toBe("fixture-scoped")
    actualIdentity = "another-server"
    await expect(
      nativeGrant("fixture-child", "fixture-server"),
    ).rejects.toThrow("verified direct")
  })
  test("rejects relays, public HTTP, credentials and URL suffixes before probing", async () => {
    for (const connection of [
      {
        uri: "https://relay.example.com",
        local: false,
        relay: true,
      },
      {
        uri: "http://public.example.com",
        local: false,
        relay: false,
      },
      { uri: "http://8.8.8.8", local: true, relay: false },
      {
        uri: "https://user@media.example.com",
        local: false,
        relay: false,
      },
      {
        uri: "https://media.example.com/path",
        local: false,
        relay: false,
      },
    ]) {
      connections = [connection]
      // plex.tv's answer is kept for a minute; each case here is a new answer.
      clearNativePlexCaches()
      await expect(
        nativeGrant("fixture-child", "fixture-server"),
      ).rejects.toThrow("verified direct")
    }
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([url]) =>
          String(url).endsWith("/identity"),
        ),
    ).toBe(false)
  })
  test("uses an explicit TLS dispatcher for credential-free image requests too", async () => {
    await verifiedFetch("https://plex.tv/api/v2/user", {
      headers: { "X-Plex-Token": "fixture-owner" },
    })
    expect(fetch).toHaveBeenCalledOnce()
  })
})
describe("plex.tv reads shared by every guide row", () => {
  const callsTo = (suffix: string) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) =>
        String(url).split("?")[0]?.endsWith(suffix),
      ).length
  afterEach(() => {
    vi.useRealTimers()
  })
  test("one answer per token is kept for a minute, and a read in flight is shared", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    await Promise.all([
      nativeVerifiedProfile("fixture-child"),
      nativeVerifiedProfile("fixture-child"),
    ])
    await nativeVerifiedProfile("fixture-child")
    expect(callsTo("/api/v2/user")).toBe(1)
    expect(callsTo("/home/users")).toBe(1)
    // Another token is another question.
    expect(
      (await nativeVerifiedProfile("fixture-owner")).admin,
    ).toBe(true)
    expect(callsTo("/api/v2/user")).toBe(2)
    expect(callsTo("/home/users")).toBe(1)
    vi.setSystemTime(Date.now() + CLOUD_READ_TTL_MS)
    await nativeVerifiedProfile("fixture-child")
    expect(callsTo("/api/v2/user")).toBe(3)
    expect(callsTo("/home/users")).toBe(2)
  })
  test("a failed read is not kept", async () => {
    expect(
      await nativeLanguages("fixture-unavailable"),
    ).toBeNull()
    expect(
      await nativeLanguages("fixture-unavailable"),
    ).toBeNull()
    expect(callsTo("/api/v2/user")).toBe(2)
  })
  test("each caller gets its own copy of a kept answer", async () => {
    const first = await nativeHomeUsers()
    first.splice(0, first.length)
    expect(
      (await nativeHomeUsers()).map((user) => user.name),
    ).toEqual(["Ada", "Grace"])
    expect(callsTo("/home/users")).toBe(1)
  })
  test("a profile switch in flight is shared, and never kept as a read", async () => {
    const [first, second] = await Promise.all([
      nativeScopeProof("grace-uuid"),
      nativeScopeProof("grace-uuid"),
    ])
    expect(first).toBe("fixture-switched-grace")
    expect(second).toBe("fixture-switched-grace")
    expect(callsTo("/switch")).toBe(1)
    // A POST is not a read: after the minted token is forgotten, plex.tv is asked again.
    clearNativePlexCaches()
    await nativeScopeProof("grace-uuid")
    expect(callsTo("/switch")).toBe(2)
  })
})
