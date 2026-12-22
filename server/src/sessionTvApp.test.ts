import {
  afterEach,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"
import {
  deviceOperationCancelled,
  scopedDevice,
  withDevice,
} from "./deviceScope.js"
import { drawRandom, drawWithSeed } from "./drawRandom.js"
import {
  clearLineupSeeds,
  keptLineupSeed,
  lineupSeed,
} from "./nativeLineup.js"
import {
  _resetNativeNow,
  nativeNow,
  showNativeStart,
} from "./nativeNowPlaying.js"
import * as playback from "./playback.js"
import * as resume from "./resume.js"
import * as section from "./section.js"
import type { startInTvApp } from "./tvAppStart.js"

type TvStartResult = Awaited<
  ReturnType<typeof startInTvApp>
>

const ctl = vi.hoisted(() => ({
  route: {
    app: "queuepilot-tv",
    playsAs: "Older Kids",
    profileKey: "Older Kids",
  } as
    | {
        app: "queuepilot-tv"
        playsAs: string
        profileKey: string
      }
    | { app: "plex"; reason: string },
  started: { ok: true } as TvStartResult,
  isIntentSent: true,
  holdWake: null as Promise<void> | null,
  holdHandoff: null as Promise<void> | null,
  holdForeground: null as Promise<void> | null,
  isAdbEnabled: true,
  handoff: vi.fn(
    async (): Promise<playback.PlaybackResult> => {
      await ctl.holdHandoff
      return { error: "Companion request failed" }
    },
  ),
  requests: [] as unknown[],
  starts: [] as string[],
  // The `isSuperseded` callback each start handed the TV app.
  supersededChecks: [] as (() => boolean)[],
  stopMarks: [] as number[],
  boundProfiles: [] as string[],
  deviceDuringDispatch: [] as unknown[],
  routing: [] as string[],
  plexOpened: 0,
  // Runs while Plex comes forward: an edit saved during that wait.
  onPlexOpen: null as (() => void) | null,
  holiday: {} as Record<string, unknown>,
  isRegistryUnreadable: false,
  // The file reads, but a field cannot be normalized: the real loader throws.
  isRegistryMalformed: false,
  buckets: 0,
  // What `drawRandom()` gave each Plex-path draw: which seed it ran under.
  draws: [] as number[],
  states: [] as Record<string, unknown>[],
  // What the retained state topic holds, which is not always what this module sent last.
  retained: null as Record<string, unknown> | null,
  // The order of the steps that touch the Shield and the Plex server's log.
  steps: [] as string[],
  isFsm: true,
  account: null as { title: string } | null,
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  get ADB_ENABLED() {
    return ctl.isAdbEnabled
  },
  RESUME_ON_ADVANCE: true,
  get PLAYBACK_FSM() {
    return ctl.isFsm
  },
}))
vi.mock("./mqttc.js", () => ({
  lastState: () => ctl.retained,
  onNowPlaying: vi.fn(),
  offNowPlaying: vi.fn(),
}))
vi.mock("./engine/routing.js", () => ({
  // Read afresh each call, as the real loader parses the file each call.
  // Null: the file is absent or unreadable, which the real loader reports as null.
  loadSets: () => {
    if (ctl.isRegistryMalformed)
      throw new TypeError("sections.map is not a function")
    return ctl.isRegistryUnreadable
      ? null
      : { sets: { holiday: { ...ctl.holiday } } }
  },
  bindingFor: () => ({}),
}))
vi.mock("./adb.js", () => ({
  TV_APP_PACKAGE: "dev.queuepilot.player.prototype",
  ensurePlexOpen: async () => {
    ctl.plexOpened += 1
    ctl.steps.push("open Plex")
    ctl.onPlexOpen?.()
    return true
  },
  switchTo: async () => [false, "no picker in this test"],
}))
vi.mock("./playback.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./playback.js")
  >()),
  currentAccount: async () => ctl.account,
  findClient: vi.fn(async () => null),
  currentSession: vi.fn(async () => null),
}))
vi.mock("./profiles.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./profiles.js")
  >()),
  // Nothing signs in, so each Plex path stops at its profile check.
  waitForProfile: async () => {
    ctl.steps.push("watch the Plex log")
    return null
  },
}))
vi.mock("./tvAppStart.js", () => ({
  stopMark: () => {
    ctl.routing.push("stop mark")
    return 7
  },
  routeStart: async (request: unknown) => {
    ctl.requests.push(request)
    ctl.routing.push("route")
    return ctl.route
  },
  startInTvApp: async (
    setName: string,
    isSuperseded: () => boolean,
    stopMark: number,
    profileKey: string,
    beginPlaybackChange: () => void,
  ) => {
    ctl.starts.push(setName)
    // What a Stop with no target resolves to during the dispatch.
    ctl.deviceDuringDispatch.push(
      ctl.states.at(-1)?.deviceId ?? null,
    )
    ctl.stopMarks.push(stopMark)
    ctl.boundProfiles.push(profileKey)
    ctl.supersededChecks.push(isSuperseded)
    if (ctl.holdWake) await ctl.holdWake
    if (isSuperseded())
      return { ok: false, error: "the start was cancelled" }
    if (ctl.isIntentSent) beginPlaybackChange()
    if (ctl.holdForeground) await ctl.holdForeground
    return ctl.started
  },
}))
vi.mock("./providers/index.js", () => ({
  providerFor: () => ({
    profileBinding: async (binding: object) => binding,
    buckets: async () => {
      ctl.buckets += 1
      const { drawRandom } = await import("./drawRandom.js")
      ctl.draws.push(drawRandom())
      if (!ctl.isAdbEnabled)
        return {
          play: [
            { ratingKey: "2", sectionEndMs: 60_000 },
            {
              ratingKey: "3",
              viewOffset: 60_000,
              duration: 600_000,
            },
          ],
        }
      throw new Error("stop here: the Plex path was taken")
    },
    hasSectionPlayback: true,
    materialize: (items: unknown[]) => ({ items }),
    handoff: ctl.handoff,
  }),
}))
vi.mock("./providers/profileToken.js", () => ({
  profileTokenOf: async () => "token",
}))

import {
  SESSION,
  setPublishers,
  startSession,
} from "./session.js"

beforeEach(() => {
  ctl.route = {
    app: "queuepilot-tv",
    playsAs: "Older Kids",
    profileKey: "older-kids-profile",
  }
  ctl.started = { ok: true }
  ctl.isIntentSent = true
  ctl.holdWake = null
  ctl.holdHandoff = null
  ctl.holdForeground = null
  ctl.isAdbEnabled = true
  ctl.handoff.mockClear()
  ctl.requests = []
  ctl.starts = []
  ctl.supersededChecks = []
  ctl.stopMarks = []
  ctl.boundProfiles = []
  ctl.deviceDuringDispatch = []
  ctl.routing = []
  ctl.plexOpened = 0
  ctl.onPlexOpen = null
  ctl.isRegistryUnreadable = false
  ctl.isRegistryMalformed = false
  ctl.holiday = {
    id: "holiday",
    label: "Holiday",
    source: "queue",
    enabled: true,
    requires_profile: "Older Kids",
  }
  ctl.buckets = 0
  ctl.draws = []
  ctl.states = []
  ctl.retained = null
  ctl.steps = []
  ctl.isFsm = true
  ctl.account = null
  // A Plex sitting is running when the card is tapped.
  SESSION.device = null
  SESSION.kind = null
  SESSION.playQueueID = 42
  SESSION.queue = [{ ratingKey: "1" }]
  SESSION.set = "earlier"
  SESSION.profile = null
  SESSION.cursor = 0
  SESSION.userUuid = null
  SESSION.queuedTotal = 1
  SESSION.target = null
  setPublishers({
    state: (extra) => {
      ctl.states.push(extra as Record<string, unknown>)
    },
  })
})

test("a card for a queue QueuePilot TV plays starts there, and never opens Plex", async () => {
  expect(
    await startSession({
      set: "holiday",
      kind: "picks",
      profile: "Older Kids",
    }),
  ).toEqual({
    ok: true,
    playback: {
      isDispatched: true,
      app: "queuepilot-tv",
      queue: "holiday",
    },
    set: "holiday",
    count: 0,
  })
  expect(ctl.requests).toEqual([
    {
      setName: "holiday",
      cfg: expect.objectContaining({ id: "holiday" }),
      only: null,
      cardProfile: "Older Kids",
      target: null,
    },
  ])
  expect(ctl.starts).toEqual(["holiday"])
  // The Stop mark is taken before the routing check, which can wait on Plex, and goes with
  // the start, so a Stop during that wait stops it.
  expect(ctl.stopMarks).toEqual([7])
  // The ticket is bound to the profile the native API approved.
  expect(ctl.boundProfiles).toEqual(["older-kids-profile"])
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.buckets).toBe(0)
  expect(ctl.routing).toEqual(["stop mark", "route"])
  expect(ctl.steps).toEqual([])
  // The app owns the sitting. No Plex sitting is left for advance or top-up to extend, or for
  // the Plex completion watcher to announce or reconcile.
  expect(SESSION.playQueueID).toBeNull()
  expect(SESSION.queue).toEqual([])
  expect(SESSION.set).toBeNull()
  expect(SESSION.device).toBeNull()
  expect(SESSION.queuedTotal).toBe(0)
  const last = ctl.states.at(-1)
  expect(last).toMatchObject({
    playback: { app: "queuepilot-tv", isDispatched: true },
    set: null,
  })
  // A dispatch is never reported as playing: the app may still ask for the TV PIN.
  expect(last?.playback).not.toHaveProperty("played")
})

test("the handoff keeps the player it was sent to, so the web app's controls reach that TV", async () => {
  const tvTwo = {
    id: "tv-two",
    name: "TV Two",
    machineIdentifier: "tv-two-player",
    uri: "http://192.0.2.31:32500",
    mode: "client",
    default: false,
  }
  // The last sitting played on another player.
  SESSION.device = {
    ...tvTwo,
    id: "tv-one",
    name: "Android TV",
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
      target: tvTwo,
    }),
  ).toMatchObject({ ok: true })
  // While the start is on its way, the state already names this player, so a Stop with no
  // target stops this start, not one on the player the last sitting used.
  expect(ctl.deviceDuringDispatch).toEqual(["tv-two"])
  // The route is chosen for that player: a Cast receiver or another TV stays on Plex.
  expect(ctl.requests).toEqual([
    expect.objectContaining({ target: tvTwo }),
  ])
  expect(SESSION.device).toEqual(tvTwo)
  expect(ctl.states.at(-1)).toMatchObject({
    deviceId: "tv-two",
    playback: { app: "queuepilot-tv" },
    set: null,
  })
})

test("a newer start makes the TV refuse the replaced start's unposted ticket", async () => {
  const tickets = await vi.importActual<
    typeof import("./tvAppStart.js")
  >("./tvAppStart.js")
  await startSession({
    set: "holiday",
    profile: "Older Kids",
  })
  const [isFirstSuperseded] = ctl.supersededChecks
  // The ticket the TV app would bring back, issued with the callback the session handed it.
  const ticket = tickets.issueStartTicket(
    "holiday",
    isFirstSuperseded,
  )
  expect(isFirstSuperseded?.()).toBe(false)
  await startSession({
    set: "holiday",
    profile: "Older Kids",
  })
  expect(isFirstSuperseded?.()).toBe(true)
  // The replaced start's TV session arrives late and is refused.
  expect(tickets.claimStartTicket(ticket, "holiday")).toBe(
    false,
  )
})

test("a start the TV app refused is a stated error, not a silent Plex play", async () => {
  ctl.started = {
    ok: false,
    error: "QueuePilot TV did not come to the front",
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
    }),
  ).toEqual({ error: "queuepilot tv start" })
  expect(ctl.plexOpened).toBe(0)
  expect(
    ctl.states.some((state) =>
      String(state.error).includes(
        "'Holiday' could not start in QueuePilot TV",
      ),
    ),
  ).toBe(true)
})

test("a start routed to Plex opens Plex and takes the Plex path", async () => {
  ctl.route = { app: "plex", reason: "no remote start" }
  await expect(
    startSession({ set: "holiday", profile: "Older Kids" }),
  ).rejects.toThrow("the Plex path was taken")
  expect(ctl.starts).toEqual([])
  expect(ctl.plexOpened).toBe(1)
  expect(ctl.buckets).toBe(1)
  expect(ctl.steps).toEqual(["open Plex"])
})

test("a start routed to Plex reads the queue again after Plex comes forward", async () => {
  ctl.route = { app: "plex", reason: "no remote start" }
  // Disabled while the Shield woke and Plex came forward.
  ctl.onPlexOpen = () => {
    ctl.holiday = { ...ctl.holiday, enabled: false }
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
    }),
  ).toEqual({ error: "disabled" })
  // Given another required profile meanwhile: the card's profile no longer agrees.
  ctl.holiday = { ...ctl.holiday, enabled: true }
  ctl.onPlexOpen = () => {
    ctl.holiday = {
      ...ctl.holiday,
      requires_profile: "Younger Kids",
    }
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
    }),
  ).toEqual({ error: "profile mismatch" })
  expect(ctl.plexOpened).toBe(2)
  expect(ctl.buckets).toBe(0)
})

test.each([
  ["auto"],
  [""],
  [undefined],
  // MQTT and HTTP bodies are untyped JSON.
  [false],
  [0],
  [{}],
  [["holiday"]],
])(
  "a start that names no queue (%j) touches no player and leaves the sitting alone",
  async (untypedSet) => {
    const set = untypedSet as string | undefined
    const sittingId = SESSION.sittingId
    SESSION.set = "already-playing"
    expect(await startSession({ set })).toEqual({
      error: "no queue named",
    })
    expect(ctl.steps).toEqual([])
    expect(ctl.requests).toEqual([])
    expect(ctl.starts).toEqual([])
    expect(SESSION.set).toBe("already-playing")
    expect(SESSION.sittingId).toBe(sittingId)
    expect(SESSION.isPreparing).toBe(false)
  },
)

test("a start that names no queue adds its error to what a settled start published", async () => {
  await startSession({ set: "holiday" })
  expect(ctl.states.at(-1)).toHaveProperty("playback")
  const settled = ctl.states.at(-1)
  ctl.retained = settled ?? null
  await startSession({ set: "auto" })
  expect(ctl.states.at(-1)).toEqual({
    ...settled,
    error: expect.stringContaining("names no queue"),
  })
})

test("a start that names no queue does not bring back what another message replaced", async () => {
  await startSession({ set: "holiday" })
  expect(ctl.states.at(-1)).toHaveProperty("playback")
  // The daemon's own message about a start that threw, with a wait that is over.
  ctl.retained = {
    awaiting: "queuepilot-tv",
    error: "Plex is unreachable",
  }
  await startSession({ set: "auto" })
  expect(ctl.states.at(-1)).toEqual({
    ...SESSION.asDict(),
    error: expect.stringContaining("names no queue"),
  })
})

test("a start that names no queue leaves a start on its way alone, and its player on the topic", async () => {
  const wake = Promise.withResolvers<void>()
  ctl.holdWake = wake.promise
  const pending = startSession({
    set: "holiday",
    target: tvTwo,
  })
  await vi.waitFor(() =>
    expect(ctl.starts).toEqual(["holiday"]),
  )
  const published = [...ctl.states]
  expect(published.at(-1)?.deviceId).toBe("tv-two")
  expect(await startSession({ set: "auto" })).toEqual({
    error: "no queue named",
  })
  expect(ctl.states).toEqual(published)
  expect(ctl.supersededChecks[0]?.()).toBe(false)
  wake.resolve()
  expect(await pending).toMatchObject({ ok: true })
})

// The path that reads the Plex server's log is as it was: Plex opens, then the watch starts.
test("the log-based profile gate (PLAYBACK_FSM off) opens Plex before it watches", async () => {
  ctl.isFsm = false
  ctl.route = { app: "plex", reason: "no remote start" }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
    }),
  ).toEqual({ error: "profile gate" })
  expect(ctl.steps).toEqual([
    "open Plex",
    "watch the Plex log",
  ])
  expect(ctl.buckets).toBe(0)
})

test("a card whose profile disagrees with the queue never reaches QueuePilot TV, and is refused after Plex comes forward, as on main", async () => {
  expect(
    await startSession({
      set: "holiday",
      profile: "Alice",
    }),
  ).toEqual({ error: "profile mismatch" })
  expect(ctl.requests).toEqual([])
  expect(ctl.plexOpened).toBe(1)
  expect(ctl.buckets).toBe(0)
})

test("a registry unreadable when a named card is read goes the Plex way, and plays once it reads again", async () => {
  ctl.route = { app: "plex", reason: "no remote start" }
  ctl.isRegistryUnreadable = true
  ctl.onPlexOpen = () => {
    ctl.isRegistryUnreadable = false
  }
  await expect(
    startSession({ set: "holiday", profile: "Older Kids" }),
  ).rejects.toThrow("the Plex path was taken")
  expect(ctl.requests).toEqual([])
  expect(ctl.plexOpened).toBe(1)
})

test("a registry that fails to read when a named card is read goes the Plex way, and plays once corrected", async () => {
  ctl.route = { app: "plex", reason: "no remote start" }
  ctl.isRegistryMalformed = true
  ctl.onPlexOpen = () => {
    ctl.isRegistryMalformed = false
  }
  await expect(
    startSession({ set: "holiday", profile: "Older Kids" }),
  ).rejects.toThrow("the Plex path was taken")
  expect(ctl.requests).toEqual([])
  expect(ctl.plexOpened).toBe(1)
})

test("a queue corrected or enabled while Plex comes forward plays, as on main", async () => {
  ctl.route = { app: "plex", reason: "no remote start" }
  // The card's profile disagreed, and the queue was corrected while the Shield woke.
  ctl.holiday = {
    ...ctl.holiday,
    requires_profile: "Alice",
  }
  ctl.onPlexOpen = () => {
    ctl.holiday = {
      ...ctl.holiday,
      requires_profile: "Older Kids",
    }
  }
  await expect(
    startSession({ set: "holiday", profile: "Older Kids" }),
  ).rejects.toThrow("the Plex path was taken")
  // Disabled when the card was read, and enabled while the Shield woke.
  ctl.holiday = { ...ctl.holiday, enabled: false }
  ctl.onPlexOpen = () => {
    ctl.holiday = { ...ctl.holiday, enabled: true }
  }
  await expect(
    startSession({ set: "holiday", profile: "Older Kids" }),
  ).rejects.toThrow("the Plex path was taken")
  // Neither first read reached the QueuePilot TV routing check.
  expect(ctl.requests).toEqual([])
  expect(ctl.buckets).toBe(2)
})

const tvTwo = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
}

const tvThree = {
  ...tvTwo,
  id: "tv-three",
  machineIdentifier: "tv-three-player",
  uri: "http://192.0.2.32:32500",
}

afterEach(() => {
  resume.disarm()
  section.disarm()
  vi.useRealTimers()
})

function sittingOnTvTwo(): void {
  SESSION.device = tvTwo
  SESSION.kind = "picks"
  SESSION.set = "earlier"
  SESSION.profile = "Older Kids"
  SESSION.queue = [{ ratingKey: "1" }]
  SESSION.cursor = 0
  SESSION.userUuid = "profile-1"
  SESSION.playQueueID = 42
  SESSION.queuedTotal = 1
  SESSION.target = 3
}

test("a failed wake on another player preserves the sitting and its running watcher", async () => {
  sittingOnTvTwo()
  const nextReading = Promise.withResolvers<{
    ratingKey: string
    viewOffset: number
  }>()
  const sittingId = SESSION.sittingId
  const operation = vi.fn()
  const seek = vi.fn(() => {
    if (!deviceOperationCancelled())
      operation(scopedDevice())
    return { seeked: true }
  })
  withDevice(tvTwo, () => {
    resume.arm({
      device: tvTwo,
      plan: new Map([["1", 60_000]]),
    })
    resume.startWatch({
      fetchSession: () => nextReading.promise,
      seek,
      intervalMs: 1,
    })
  })
  ctl.isIntentSent = false
  ctl.started = {
    ok: false,
    error: "cannot reach tv-three over adb",
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
      target: tvThree,
    }),
  ).toEqual({ error: "queuepilot tv start" })
  expect(ctl.plexOpened).toBe(0)
  expect(ctl.deviceDuringDispatch).toEqual(["tv-three"])
  expect(SESSION.device).toEqual(tvTwo)
  expect(SESSION.sittingId).toBe(sittingId)
  expect(SESSION.kind).toBe("picks")
  expect(SESSION.set).toBe("earlier")
  expect(SESSION.profile).toBe("Older Kids")
  expect(SESSION.queue).toEqual([{ ratingKey: "1" }])
  expect(SESSION.cursor).toBe(0)
  expect(SESSION.userUuid).toBe("profile-1")
  expect(SESSION.playQueueID).toBe(42)
  expect(SESSION.queuedTotal).toBe(1)
  expect(SESSION.target).toBe(3)
  expect(ctl.states.at(-1)).toMatchObject({
    deviceId: "tv-two",
    set: "earlier",
    queue_len: 1,
    profile: "Older Kids",
    kind: "picks",
    error: expect.stringContaining(
      "'Holiday' could not start in QueuePilot TV",
    ),
  })
  expect(resume.watching()).toBe(true)
  nextReading.resolve({ ratingKey: "1", viewOffset: 0 })
  await vi.waitFor(() =>
    expect(operation).toHaveBeenCalledWith(tvTwo),
  )
  expect(seek).toHaveBeenCalledWith(60_000)
})

test("a failed foreground check after sending the start clears the prior sitting", async () => {
  sittingOnTvTwo()
  ctl.started = {
    ok: false,
    error: "QueuePilot TV did not come to the front",
  }
  expect(
    await startSession({
      set: "holiday",
      profile: "Older Kids",
      target: tvThree,
    }),
  ).toEqual({ error: "queuepilot tv start" })
  expect(SESSION.device).toBeNull()
  expect(SESSION.set).toBeNull()
  expect(SESSION.queue).toEqual([])
  expect(SESSION.playQueueID).toBeNull()
  expect(SESSION.queuedTotal).toBe(0)
  expect(ctl.states.at(-1)).toMatchObject({
    deviceId: null,
    set: null,
    queue_len: 0,
  })
})

test.each([false, true])(
  "a superseding preflight keeps only playback established before either attempt (intent sent: %s)",
  async (isIntentSent) => {
    sittingOnTvTwo()
    const wake = Promise.withResolvers<void>()
    const pending = startSession({
      set: "holiday",
      profile: "Older Kids",
      target: tvThree,
    })
    if (isIntentSent) {
      // Hold the next await in the mock after the intent was sent.
      ctl.holdForeground = wake.promise
    } else {
      ctl.holdWake = wake.promise
    }
    await vi.waitFor(() =>
      expect(ctl.starts).toEqual(["holiday"]),
    )
    expect(SESSION.device).toEqual(
      isIntentSent ? null : tvTwo,
    )
    ctl.isAdbEnabled = false
    expect(
      await startSession({
        set: "missing",
        target: tvThree,
      }),
    ).toEqual({
      error: "disabled",
    })
    wake.resolve()
    expect(await pending).toEqual({ cancelled: true })
    expect(SESSION.device).toEqual(
      isIntentSent ? null : tvTwo,
    )
    expect(ctl.states.at(-1)).toMatchObject({
      deviceId: isIntentSent ? null : "tv-two",
      set: isIntentSent ? null : "earlier",
    })
  },
)

test.each([false, true])(
  "an ADB-off handoff retires the old sitting before Companion can play (FSM: %s)",
  async (isFsm) => {
    sittingOnTvTwo()
    ctl.route = { app: "plex", reason: "no remote start" }
    ctl.holiday = {
      ...ctl.holiday,
      source: "rotation",
      requires_profile: null,
    }
    ctl.isAdbEnabled = false
    ctl.isFsm = isFsm
    const handoff = Promise.withResolvers<void>()
    ctl.holdHandoff = handoff.promise
    resume.arm({
      device: tvTwo,
      plan: new Map([["1", 60_000]]),
    })
    resume.startWatch({
      fetchSession: () => null,
      seek: () => ({ seeked: true }),
    })
    const pending = startSession({
      set: "holiday",
      target: tvThree,
    })
    await vi.waitFor(() =>
      expect(ctl.handoff).toHaveBeenCalledOnce(),
    )
    expect(ctl.handoff).toHaveBeenCalledWith(
      {
        items: [
          expect.objectContaining({ ratingKey: "2" }),
          expect.objectContaining({ ratingKey: "3" }),
        ],
      },
      expect.objectContaining({
        device: tvThree,
        isFsmUsed: isFsm,
      }),
    )
    expect(SESSION.device).toBeNull()
    expect(resume.armedCount()).toBe(0)
    expect(section.armedCount()).toBe(0)
    expect(resume.watching()).toBe(false)
    handoff.resolve()
    expect(await pending).toEqual({
      error: "Companion request failed",
    })
    expect(ctl.plexOpened).toBe(0)
    expect(SESSION.device).toBeNull()
    expect(ctl.states.at(-1)).toMatchObject({
      deviceId: null,
      set: null,
    })
    expect(resume.watching()).toBe(false)
  },
)

test("a successful Plex handoff starts both watcher plans against its own play queue", async () => {
  vi.useFakeTimers()
  sittingOnTvTwo()
  ctl.route = { app: "plex", reason: "no remote start" }
  ctl.holiday = {
    ...ctl.holiday,
    source: "rotation",
    requires_profile: null,
  }
  ctl.isAdbEnabled = false
  ctl.handoff.mockResolvedValueOnce({
    played: true,
    playQueueID: 71,
  })
  expect(
    await startSession({ set: "holiday", target: tvThree }),
  ).toMatchObject({
    ok: true,
    count: 2,
  })
  expect(SESSION.device).toEqual(tvThree)
  expect(SESSION.playQueueID).toBe(71)
  expect(resume.armedCount()).toBe(1)
  expect(section.armedCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(playback.currentSession).toHaveBeenCalledWith(
    expect.objectContaining({
      device: tvThree,
      playQueueID: 71,
    }),
  )
})

test("a Plex start plays the lineup the TV showed, and the next read draws a new one", async () => {
  clearLineupSeeds()
  vi.useFakeTimers()
  sittingOnTvTwo()
  ctl.route = { app: "plex", reason: "no remote start" }
  ctl.holiday = {
    ...ctl.holiday,
    source: "rotation",
    requires_profile: null,
  }
  ctl.isAdbEnabled = false
  ctl.handoff.mockResolvedValueOnce({
    played: true,
    playQueueID: 72,
  })
  // The TV's guide or full queue drew the queue under this seed.
  const seed = lineupSeed("holiday")
  const shown = await drawWithSeed(seed, async () =>
    drawRandom(),
  )
  expect(
    await startSession({ set: "holiday", target: tvThree }),
  ).toMatchObject({ ok: true })
  expect(ctl.draws).toEqual([shown])
  expect(keptLineupSeed("holiday")).toBeNull()
  vi.useRealTimers()
})

test("a Plex start with no lineup shown draws as it always did", async () => {
  clearLineupSeeds()
  ctl.route = { app: "plex", reason: "no remote start" }
  ctl.holiday = {
    ...ctl.holiday,
    source: "rotation",
    requires_profile: null,
  }
  ctl.isAdbEnabled = false
  const random = vi
    .spyOn(Math, "random")
    .mockReturnValue(0.75)
  ctl.handoff.mockImplementationOnce(async () => {
    // A TV opens Home while the handoff is still on its way.
    lineupSeed("holiday")
    return { played: true, playQueueID: 73 }
  })
  vi.useFakeTimers()
  expect(
    await startSession({ set: "holiday", target: tvThree }),
  ).toMatchObject({ ok: true })
  expect(ctl.draws).toEqual([0.75])
  // This sitting never drew under that seed, so what the TV shows stays.
  expect(keptLineupSeed("holiday")).not.toBeNull()
  vi.useRealTimers()
  random.mockRestore()
})

test("a sitting QueuePilot TV shows leaves the bar only when a start changes playback", async () => {
  _resetNativeNow()
  const show = () =>
    showNativeStart({
      playerId: null,
      setId: "earlier",
      startedAt: Date.now(),
    })
  show()
  // Fails while it still prepares: the TV plays on.
  ctl.isIntentSent = false
  ctl.started = { ok: false, error: "cannot reach the TV" }
  await startSession({ set: "holiday" })
  expect(nativeNow(null)?.set).toBe("earlier")
  // Plex comes to the front: the TV app keeps the sitting, paused behind it.
  ctl.route = { app: "plex", reason: "test" }
  await expect(
    startSession({ set: "holiday" }),
  ).rejects.toThrow("the Plex path was taken")
  expect(ctl.plexOpened).toBe(1)
  expect(nativeNow(null)).toBeNull()
  _resetNativeNow()
})
