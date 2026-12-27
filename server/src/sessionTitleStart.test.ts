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
  handoff: null as (() => Promise<unknown>) | null,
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
      return ctl.handoff ? ctl.handoff() : ctl.result
    },
  }),
}))

import {
  advanceSession,
  cancelPendingStart,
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
  ctl.handoff = null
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

/** Holds a start inside its handoff until `finish` is called. */
const heldHandoff = () => {
  let finish: (result: unknown) => void = () => {}
  let fail: (error: Error) => void = () => {}
  const held = new Promise<unknown>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  ctl.handoff = () => held
  return {
    finish: (result: unknown) => finish(result),
    fail: (error: Error) => fail(error),
  }
}

test("a cancel during the lineup read stops the start before Plex comes forward", async () => {
  let release: () => void = () => {}
  ctl.holdLineup = new Promise<void>((resolve) => {
    release = resolve
  })
  const start = startSession({ ...title, target: tvTwo })
  await vi.waitFor(() =>
    expect(ctl.lineups).toHaveLength(1),
  )

  expect(cancelPendingStart(tvTwo)).toBe("cancelled")
  release()

  expect(await start).toEqual({ cancelled: true })
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.handoffs).toEqual([])
  // What played before this start was never replaced, and nothing is announced as an error.
  expect(SESSION.set).toBe("earlier")
  expect(SESSION.isPreparing).toBe(false)
  expect(ctl.states.filter((state) => state.error)).toEqual(
    [],
  )
})

test("a cancel during the handoff cancels the device work and publishes no error", async () => {
  const held = heldHandoff()
  const start = startSession({ ...title, target: tvTwo })
  await vi.waitFor(() =>
    expect(ctl.handoffs).toHaveLength(1),
  )
  const { cancel } = ctl.handoffs[0] as {
    cancel: { isSet: () => boolean }
  }
  expect(cancel.isSet()).toBe(false)
  // The retained message now says the start waits for its profile.
  ctl.states.push({ awaiting: "profile:Older Kids" })

  expect(cancelPendingStart(tvTwo)).toBe("cancelled")
  expect(cancel.isSet()).toBe(true)
  held.finish({ error: "the profile did not change" })

  expect(await start).toEqual({ cancelled: true })
  expect(ctl.states.filter((state) => state.error)).toEqual(
    [],
  )
  expect(ctl.states.at(-1)).toMatchObject({ set: null })
  expect(ctl.states.at(-1)).not.toHaveProperty("awaiting")
})

test("a device command that a cancel makes throw is not an error", async () => {
  const held = heldHandoff()
  const start = startSession({ ...title, target: tvTwo })
  await vi.waitFor(() =>
    expect(ctl.handoffs).toHaveLength(1),
  )
  cancelPendingStart(tvTwo)
  held.fail(new Error("adb operation was replaced"))

  expect(await start).toEqual({ cancelled: true })
  expect(SESSION.isPreparing).toBe(false)
  expect(ctl.states.filter((state) => state.error)).toEqual(
    [],
  )
})

test("a cancel leaves another player's start, and a start newer than the age it names", async () => {
  const held = heldHandoff()
  const start = startSession({ ...title, target: tvTwo })
  await vi.waitFor(() =>
    expect(ctl.handoffs).toHaveLength(1),
  )
  // `null` is the default player.
  expect(cancelPendingStart(null)).toBe("none")
  expect(
    cancelPendingStart(tvTwo, { minAgeMs: 60_000 }),
  ).toBe("newer")
  held.finish(ctl.result)
  expect(await start).toMatchObject({ ok: true })

  // It plays now, so there is nothing left to cancel.
  expect(cancelPendingStart(tvTwo)).toBe("none")
  expect(SESSION.device).toEqual(tvTwo)
})

test("a cancel that names no player stops a start on any player, and the next start plays", async () => {
  const held = heldHandoff()
  const start = startSession({ ...title, target: tvTwo })
  await vi.waitFor(() =>
    expect(ctl.handoffs).toHaveLength(1),
  )
  expect(
    cancelPendingStart(null, { isEveryStart: true }),
  ).toBe("cancelled")
  held.finish(ctl.result)
  expect(await start).toEqual({ cancelled: true })

  ctl.handoff = null
  expect(
    await startSession({ ...title, target: tvTwo }),
  ).toMatchObject({ ok: true })
})

test("a start that names no player is the default player's start, and the other way round", async () => {
  const defaultPlayer = {
    ...tvTwo,
    id: "shield",
    default: true,
  }
  for (const [target, cancelled] of [
    [undefined, defaultPlayer],
    [defaultPlayer, null],
  ] as const) {
    ctl.handoffs = []
    const held = heldHandoff()
    const start = startSession({
      ...title,
      ...(target ? { target } : {}),
    })
    await vi.waitFor(() =>
      expect(ctl.handoffs).toHaveLength(1),
    )
    expect(cancelPendingStart(tvTwo)).toBe("none")
    expect(cancelPendingStart(cancelled)).toBe("cancelled")
    held.finish(ctl.result)
    expect(await start).toEqual({ cancelled: true })
  }
})

test("a start on another player does not take away the age of this player's start", async () => {
  ctl.handoff = null
  await startSession({ ...title, target: tvTwo })
  await startSession(title)
  expect(
    cancelPendingStart(tvTwo, { minAgeMs: 60_000 }),
  ).toBe("newer")
})
