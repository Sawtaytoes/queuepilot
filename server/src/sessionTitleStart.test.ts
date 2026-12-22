// How a start that names one title runs through the session. `titleStart.test.ts` has the lineup.
import { beforeEach, expect, test, vi } from "vitest"

import type { TitleLineup } from "./titleStart.js"

const ctl = vi.hoisted(() => ({
  lineup: null as unknown,
  lineups: [] as unknown[],
  plexOpened: 0,
  playbackMode: "client",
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
  PLAYBACK_FSM: false,
  get PLAYBACK_MODE() {
    return ctl.playbackMode
  },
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
}))
vi.mock("./adb.js", () => ({
  TV_APP_PACKAGE: "dev.queuepilot.player.prototype",
  ensurePlexOpen: async () => {
    ctl.plexOpened += 1
    return true
  },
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

const title = { rating_key: "5", profile: "Older Kids" }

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
  ctl.plexOpened = 0
  ctl.playbackMode = "client"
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

test("a title plays in Plex as the profile it names, and leaves no queue behind", async () => {
  expect(
    await startSession({ ...title, target: tvTwo }),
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
  // Through the driver even with the flag off, because the driver checks the profile.
  expect(ctl.handoffs).toEqual([
    expect.objectContaining({
      device: tvTwo,
      isFsmUsed: true,
      requiredProfile: "Older Kids",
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

test("a refused request touches neither the player nor what is playing", async () => {
  for (const payload of [
    { ...title, rating_key: "../1" },
    { ...title, set: "earlier" },
    { rating_key: "5" },
  ])
    expect(await startSession(payload)).toEqual({
      error: "title",
    })
  expect(ctl.lineups).toEqual([])
  expect(ctl.plexOpened).toBe(0)
  expect(SESSION.set).toBe("earlier")
  expect(SESSION.playQueueID).toBe(42)
  expect(ctl.states.at(-1)).toMatchObject({
    error: expect.stringMatching(/without a Plex profile/),
    set: "earlier",
  })
})

test("a refused request does not stop a start on its way", async () => {
  let release = (): void => {}
  ctl.holdLineup = new Promise((resolve) => {
    release = resolve
  })
  const first = startSession(title)
  await vi.waitFor(() => {
    expect(ctl.lineups).toHaveLength(1)
  })
  const told = ctl.states.length
  await startSession({ rating_key: "5" })
  await startSession({
    ...title,
    target: { ...tvTwo, mode: "cast" },
  })
  expect(ctl.states).toHaveLength(told)
  release()
  expect(await first).toMatchObject({ ok: true })
})

test("a title the profile cannot play is reported in words, and Plex stays where it was", async () => {
  ctl.lineup = {
    error:
      "The 'Older Kids' profile cannot find that title in Plex.",
  }
  expect(await startSession(title)).toEqual({
    error: "title",
  })
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.handoffs).toEqual([])
  expect(SESSION.set).toBe("earlier")
  expect(ctl.states.at(-1)?.error).toBe(
    "The 'Older Kids' profile cannot find that title in Plex.",
  )
})

// The Cast sidecar would play it with the server owner's token.
test("a title never starts on a Cast player, named or by default", async () => {
  expect(
    await startSession({
      ...title,
      target: { ...tvTwo, mode: "cast" },
    }),
  ).toEqual({ error: "title" })
  ctl.playbackMode = "cast"
  expect(await startSession(title)).toEqual({
    error: "title",
  })
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.handoffs).toEqual([])
  expect(SESSION.set).toBe("earlier")
  // One message for each, and neither title was read.
  expect(ctl.lineups).toEqual([])
  expect(ctl.states.map(({ error }) => error)).toEqual([
    expect.stringMatching(/Cast player/),
    expect.stringMatching(/Cast player/),
  ])
})

test("a failed push reports its error and claims no player", async () => {
  ctl.result = { error: "Companion request failed" }
  expect(
    await startSession({ ...title, target: tvTwo }),
  ).toEqual({ error: "Companion request failed" })
  expect(SESSION.device).toBeNull()
  expect(ctl.lastPlayed).toEqual([])
})

test("a newer start stops a title that is still being read", async () => {
  let release = (): void => {}
  ctl.holdLineup = new Promise((resolve) => {
    release = resolve
  })
  const first = startSession(title)
  await vi.waitFor(() => {
    expect(ctl.lineups).toHaveLength(1)
  })
  ctl.holdLineup = null
  const second = startSession({ ...title, rating_key: "6" })
  release()
  expect(await first).toEqual({ cancelled: true })
  expect(await second).toMatchObject({ ok: true })
  expect(ctl.handoffs).toHaveLength(1)
})
