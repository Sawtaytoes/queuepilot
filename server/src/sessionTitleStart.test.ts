// How a start that names one title runs through the session. `titleStart.test.ts` has the lineup.
import { beforeEach, expect, test, vi } from "vitest"

import type { TitleLineup } from "./titleStart.js"

const ctl = vi.hoisted(() => ({
  lineup: null as unknown,
  lineups: [] as unknown[],
  account: null as { title: string } | null,
  logProfile: null as string | null,
  plexOpened: 0,
  registryReads: 0,
  artifacts: [] as unknown[],
  handoffs: [] as unknown[],
  result: {} as Record<string, unknown>,
  holdLineup: null as Promise<void> | null,
  states: [] as Record<string, unknown>[],
  lastPlayed: [] as unknown[],
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  PLAYBACK_FSM: true,
}))
vi.mock("./mqttc.js", () => ({
  lastState: () => null,
  onNowPlaying: vi.fn(),
  offNowPlaying: vi.fn(),
}))
vi.mock("./engine/routing.js", () => ({
  loadSets: () => {
    ctl.registryReads += 1
    return { sets: {} }
  },
  bindingFor: () => ({}),
  channelFor: () => null,
}))
vi.mock("./adb.js", () => ({
  TV_APP_PACKAGE: "dev.queuepilot.player.prototype",
  ensurePlexOpen: async () => {
    ctl.plexOpened += 1
    return true
  },
}))
vi.mock("./playback.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./playback.js")
  >()),
  currentAccount: async () => ctl.account,
}))
vi.mock("./profiles.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./profiles.js")
  >()),
  waitForProfile: async () => ctl.logProfile,
}))
vi.mock("./titleStart.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./titleStart.js")
  >()),
  titleLineup: async (...request: unknown[]) => {
    ctl.lineups.push(request)
    await ctl.holdLineup
    return ctl.lineup
  },
}))
vi.mock("./providers/index.js", () => ({
  providerFor: (id: string) => ({
    materialize: (items: unknown, options: object) => {
      const artifact = { id, items, ...options }
      ctl.artifacts.push(artifact)
      return artifact
    },
    handoff: async (
      _artifact: unknown,
      options: object,
    ) => {
      ctl.handoffs.push(options)
      return ctl.result
    },
  }),
}))

import {
  advanceSession,
  SESSION,
  setPublishers,
  startSession,
} from "./session.js"

const tvTwo = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client" as const,
  default: false,
}

beforeEach(() => {
  ctl.lineup = {
    label: "Sample Movie",
    items: [
      {
        ratingKey: "5",
        title: "Sample Movie",
        type: "movie",
      },
    ],
    offsetMs: 90_000,
    userUuid: "kid-uuid",
    accountId: 22,
  } satisfies TitleLineup
  ctl.lineups = []
  ctl.account = { title: "Older Kids" }
  ctl.logProfile = null
  ctl.plexOpened = 0
  ctl.registryReads = 0
  ctl.artifacts = []
  ctl.handoffs = []
  ctl.result = { played: true, playQueueID: 77 }
  ctl.holdLineup = null
  ctl.states = []
  ctl.lastPlayed = []
  // A queue is playing when the title is asked for.
  Object.assign(SESSION, {
    device: null,
    kind: "picks",
    set: "earlier",
    profile: "Ada",
    queue: [{ ratingKey: "1" }],
    cursor: 0,
    userUuid: null,
    playQueueID: 42,
    queuedTotal: 1,
    target: 3,
  })
  setPublishers({
    state: (extra) => {
      ctl.states.push(extra as Record<string, unknown>)
    },
    lastPlayed: (played) => {
      ctl.lastPlayed.push(played)
    },
  })
})

test("a title plays in Plex as the signed-in profile, and leaves no queue behind", async () => {
  expect(
    await startSession({ rating_key: "5", target: tvTwo }),
  ).toEqual({
    ok: true,
    playback: ctl.result,
    set: null,
    count: 1,
  })
  expect(ctl.plexOpened).toBe(1)
  expect(ctl.registryReads).toBe(0)
  expect(ctl.lineups).toEqual([["5", "Older Kids"]])
  expect(ctl.artifacts).toEqual([
    expect.objectContaining({
      id: "plex",
      offset: 90_000,
      setName: null,
      binding: expect.objectContaining({
        user_uuid: "kid-uuid",
        account_id: 22,
      }),
    }),
  ])
  // No profile gate: the profile that is signed in is the one that plays.
  expect(ctl.handoffs).toEqual([
    expect.objectContaining({
      device: tvTwo,
      requiredProfile: null,
      setLabel: "Sample Movie",
    }),
  ])
  expect(SESSION).toMatchObject({
    device: tvTwo,
    set: null,
    kind: null,
    queue: [],
    playQueueID: null,
    target: null,
    profile: "Older Kids",
    userUuid: "kid-uuid",
  })
  expect(ctl.states.at(-1)).toMatchObject({
    playback: { played: true },
    set: null,
    deviceId: "tv-two",
  })
  expect(ctl.lastPlayed).toEqual([
    {
      title: "Sample Movie",
      type: "movie",
      ratingKey: "5",
    },
  ])
  expect(await advanceSession()).toEqual({
    error: "no active session",
  })
})

test("the profile comes from the server's log when nothing is playing", async () => {
  ctl.account = null
  ctl.logProfile = "Younger Kids"
  await startSession({ rating_key: 5 })
  expect(ctl.lineups).toEqual([["5", "Younger Kids"]])
})

test("with no profile signed in, nothing is read or played", async () => {
  ctl.account = null
  expect(await startSession({ rating_key: "5" })).toEqual({
    error: "no profile",
  })
  expect(ctl.lineups).toEqual([])
  expect(ctl.handoffs).toEqual([])
  expect(ctl.states.at(-1)?.error).toMatch(
    /no profile is signed in/,
  )
})

test("a refused request touches neither the player nor the queue that is playing", async () => {
  for (const payload of [
    { rating_key: "../1" },
    { rating_key: "5", set: "earlier" },
  ])
    expect(await startSession(payload)).toEqual({
      error: "title",
    })
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.handoffs).toEqual([])
  expect(SESSION.set).toBe("earlier")
  expect(SESSION.playQueueID).toBe(42)
})

test("a title the profile cannot play is reported in words", async () => {
  ctl.lineup = {
    error:
      "The 'Older Kids' profile cannot find that title in Plex.",
  }
  expect(await startSession({ rating_key: "5" })).toEqual({
    error: "title",
  })
  expect(ctl.handoffs).toEqual([])
  expect(ctl.states.at(-1)?.error).toBe(
    "The 'Older Kids' profile cannot find that title in Plex.",
  )
})

test("a failed push reports its error and claims no player", async () => {
  ctl.result = { error: "Companion request failed" }
  expect(
    await startSession({ rating_key: "5", target: tvTwo }),
  ).toEqual({ error: "Companion request failed" })
  expect(SESSION.device).toBeNull()
  expect(ctl.lastPlayed).toEqual([])
})

test("a newer start stops a title that is still being read", async () => {
  let release = (): void => {}
  ctl.holdLineup = new Promise((resolve) => {
    release = resolve
  })
  const first = startSession({ rating_key: "5" })
  await vi.waitFor(() => {
    expect(ctl.lineups).toHaveLength(1)
  })
  ctl.holdLineup = null
  const second = startSession({ rating_key: "6" })
  release()
  expect(await first).toEqual({ cancelled: true })
  expect(await second).toMatchObject({ ok: true })
  expect(ctl.handoffs).toHaveLength(1)
})
