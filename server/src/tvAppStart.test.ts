import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

const ctl = vi.hoisted(() => ({
  playbackMode: "client",
  connected: true,
  awake: true as boolean | null,
  resolveOutput: "" as string | null,
  startOutput: "Starting: Intent { }" as string | null,
  foreground: "",
  profile: null as unknown,
  refusal: null as string | null,
  authorized: [] as unknown[][],
  calls: [] as string[][],
  // What adb.run would log for each call.
  shown: [] as string[][],
  // The preview before tickets declares the action without the ticket category.
  hasTicketCategory: true,
  pressed: [] as string[],
  // Runs while a `connect` or `isAwake` read is in flight, as a request arriving mid-read does.
  duringRead: null as
    | ((read: "connect" | "isAwake") => void)
    | null,
  // The app never reaches the front, as on a slow cold launch.
  staysBehind: false,
  readMs: 0,
  // Each foreground read's timeout and the clock when it began.
  readTimeouts: [] as {
    timeoutSec: number | null
    at: number
  }[],
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  get PLAYBACK_MODE() {
    return ctl.playbackMode
  },
  TV_APP_START: true,
}))
vi.mock("./adb.js", () => ({
  TV_APP_PACKAGE: "dev.queuepilot.player.prototype",
  connect: () => {
    ctl.duringRead?.("connect")
    return ctl.connected
  },
  isAwake: () => {
    ctl.duringRead?.("isAwake")
    return ctl.awake
  },
  press: async (key: string) => {
    ctl.pressed.push(key)
    return true
  },
  // The ADB target a web-app command for `device` reaches (adb.ts has the rule).
  tvAppPlayerTarget: (
    device: { mode?: string; adbTarget?: string } | null,
  ) =>
    device
      ? device.mode === "client"
        ? (device.adbTarget ?? null)
        : null
      : ctl.playbackMode === "client"
        ? "192.0.2.30:5555"
        : null,
  foregroundActivity: (timeoutSec: number | null) => {
    ctl.readTimeouts.push({ timeoutSec, at: Date.now() })
    // A read that takes this long, as a slow `dumpsys` does.
    if (ctl.readMs) vi.advanceTimersByTime(ctl.readMs)
    return ctl.foreground
  },
  run: (
    args: string[],
    _timeout: number | null = null,
    shown: string[] = args,
  ) => {
    ctl.calls.push(args)
    ctl.shown.push(shown)
    if (args.includes("resolve-activity"))
      return args.includes(
        "dev.queuepilot.player.category.START_TICKET",
      ) && !ctl.hasTicketCategory
        ? "No activity found\n"
        : ctl.resolveOutput
    if (args.includes("am")) {
      if (!ctl.staysBehind)
        ctl.foreground =
          "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
      return ctl.startOutput
    }
    return ""
  },
}))
vi.mock("./nativeAccess.js", () => ({
  authorizeQueue: async (...args: unknown[]) => {
    ctl.authorized.push(args)
    if (ctl.refusal) throw new Error(ctl.refusal)
    return { profile: ctl.profile }
  },
  profileKeyOf: (profile: { name: string }) =>
    `${profile.name}-key`,
}))
// The provider's KIND decides, as in `authorizeQueue`: `library-two` is another provider id of
// kind `plex`.
vi.mock("./providers/index.js", () => ({
  providerFor: (id: string) => ({
    kind: id === "kavita" ? "kavita" : "plex",
  }),
}))

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withDevice } from "./deviceScope.js"
import { loadSets } from "./engine/routing.js"
import {
  _resetNativeNow,
  nativeNow,
} from "./nativeNowPlaying.js"
import {
  claimStartTicket,
  hasStartTicket,
  issueStartTicket,
  profileRoute,
  queueRefusal,
  releaseStartTicket,
  routeStart,
  startInTvApp,
  stopMark,
  stopPendingStarts,
  TV_APP_PACKAGE,
  TV_APP_QUEUE_EXTRA,
  TV_APP_START_ACTION,
  TV_APP_START_ENTRY,
  TV_APP_TICKET_CATEGORY,
  TV_APP_TICKET_EXTRA,
  takeStartTicket,
} from "./tvAppStart.js"
import type { Device, RoutingSetCfg } from "./types.js"

const owner = {
  id: 1,
  uuid: null,
  admin: true,
  restricted: false,
  name: "Alice",
  username: "alice",
}
const kids = {
  id: 7,
  uuid: "kids-uuid",
  admin: false,
  restricted: true,
  name: "Older Kids",
  username: "",
}
const gated = {
  source: "queue",
  enabled: true,
  requires_profile: "Older Kids",
} as unknown as RoutingSetCfg
const kavita = {
  source: "queue",
  enabled: true,
  providers: [{ provider: "kavita", library: "1" }],
} as unknown as RoutingSetCfg
const secondPlexServer = {
  source: "queue",
  enabled: true,
  providers: [{ provider: "library-two", library: "1" }],
} as unknown as RoutingSetCfg
const castReceiver = {
  id: "tv-two",
  name: "TV Two",
  mode: "cast",
} as unknown as Device
const otherShield = {
  id: "tv-two",
  name: "TV Two",
  mode: "client",
  uri: "http://192.0.2.40:32500",
} as unknown as Device
const otherShieldWithAdb = {
  id: "tv-two",
  name: "TV Two",
  mode: "client",
  uri: "http://192.0.2.41:32500",
  adbTarget: "192.0.2.41:5555",
} as unknown as Device
const request = (
  overrides: Partial<Parameters<typeof queueRefusal>[0]>,
): Parameters<typeof queueRefusal>[0] => ({
  setName: "holiday",
  cfg: gated,
  isAuto: false,
  only: null,
  cardProfile: null,
  target: null,
  ...overrides,
})
const resolved = `priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n${TV_APP_PACKAGE}/${TV_APP_START_ENTRY}\n`

beforeEach(() => {
  ctl.duringRead = null
  ctl.playbackMode = "client"
  ctl.connected = true
  ctl.awake = true
  ctl.resolveOutput = resolved
  ctl.startOutput = "Starting: Intent { }"
  ctl.foreground = ""
  ctl.profile = kids
  ctl.refusal = null
  ctl.authorized = []
  ctl.calls = []
  ctl.shown = []
  ctl.hasTicketCategory = true
  ctl.pressed = []
  ctl.staysBehind = false
  ctl.readMs = 0
  ctl.readTimeouts = []
})

describe("which starts QueuePilot TV can take", () => {
  test("a named Plex queue, including one whose Plex provider has another id", () => {
    expect(queueRefusal(request({}))).toBeNull()
    expect(
      queueRefusal(request({ cfg: secondPlexServer })),
    ).toBeNull()
  })
  test.each([
    ["set auto", { isAuto: true }],
    ["a single-entry start", { only: "rk:1" }],
    ["a non-Plex queue", { cfg: kavita }],
    [
      "a queue that mixes providers",
      {
        cfg: {
          source: "queue",
          providers: [
            { provider: "plex", library: "1" },
            { provider: "kavita", library: "2" },
          ],
        } as unknown as RoutingSetCfg,
      },
    ],
    [
      "a queue that powers the room off when done",
      {
        cfg: {
          ...gated,
          power_off_when_done: true,
        } as unknown as RoutingSetCfg,
      },
    ],
    [
      "a queue that picks an audio language",
      {
        cfg: {
          ...gated,
          audio_language: "jpn",
        } as unknown as RoutingSetCfg,
      },
    ],
    [
      "a start sent to a Cast receiver",
      { target: { ...castReceiver } },
    ],
    ["an id a shell would read", { setName: "a;reboot" }],
    ["an id with a space", { setName: "a b" }],
  ])("%s stays on Plex", (_name, overrides) => {
    expect(queueRefusal(request(overrides))).toEqual(
      expect.any(String),
    )
  })
})

test("a stored queue set to power off when done stays on Plex, read as a start reads it", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "routing-")),
    "sets.yaml",
  )
  writeFileSync(
    file,
    [
      "sets:",
      "  - id: holiday",
      "    label: Holiday",
      "    kind: picks",
      "    source: queue",
      "    sections: [1]",
      "    power_off_when_done: true",
      "  - id: evening",
      "    label: Evening",
      "    kind: picks",
      "    source: queue",
      "    sections: [1]",
      "",
    ].join("\n"),
  )
  const sets = loadSets(file)?.sets ?? {}
  expect(
    queueRefusal(
      request({ setName: "holiday", cfg: sets.holiday }),
    ),
  ).toMatch(/powers the room off/)
  expect(
    queueRefusal(
      request({ setName: "evening", cfg: sets.evening }),
    ),
  ).toBeNull()
})

describe("the card's profile", () => {
  test("agrees by the profile's title", () => {
    expect(
      profileRoute(kids, "Older Kids", "Older Kids"),
    ).toEqual({
      app: "queuepilot-tv",
      playsAs: "Older Kids",
      profileKey: "Older Kids",
    })
  })
  test("agrees with the owner by username", () => {
    expect(profileRoute(owner, "alice", "alice")).toEqual({
      app: "queuepilot-tv",
      playsAs: "Alice",
      profileKey: "alice",
    })
  })
  test("a card with no profile plays as the queue's own profile", () => {
    expect(profileRoute(owner, null, "alice").app).toBe(
      "queuepilot-tv",
    )
  })
  test("another profile than the queue plays as stays on Plex", () => {
    const route = profileRoute(owner, "Older Kids", "alice")
    expect(route.app).toBe("plex")
    expect(route).toMatchObject({
      reason: expect.stringContaining("'Older Kids'"),
    })
  })
})

describe("routeStart asks the Shield, then the native API", () => {
  test("routes to QueuePilot TV when Android resolves the start action and the TV may play it", async () => {
    expect(
      await routeStart(
        request({ cardProfile: "Older Kids" }),
      ),
    ).toEqual({
      app: "queuepilot-tv",
      playsAs: "Older Kids",
      // The profile's identity (`nativeAccess.profileKeyOf`), which the ticket is bound to.
      profileKey: "Older Kids-key",
    })
    expect(ctl.calls[0]).toEqual([
      "shell",
      "cmd",
      "package",
      "resolve-activity",
      "--brief",
      "-a",
      TV_APP_START_ACTION,
      "-c",
      "android.intent.category.DEFAULT",
      "-c",
      TV_APP_TICKET_CATEGORY,
      "-p",
      TV_APP_PACKAGE,
    ])
    // No device: the TV PIN is asked by the TV itself when it starts the queue.
    expect(ctl.authorized).toEqual([["holiday", null]])
  })
  test("a queue the native API refuses stays on Plex, with the reason", async () => {
    ctl.refusal =
      "This queue's Plex binding does not match its profile"
    const route = await routeStart(request({}))
    expect(route.app).toBe("plex")
    expect(route).toMatchObject({
      reason: expect.stringContaining(
        "binding does not match",
      ),
    })
  })
  test.each([
    ["an older build", "No activity found\n"],
    ["no QueuePilot TV", null],
    [
      "a preview that declared the action on MainActivity and does not mark its Plex requests",
      resolved.replace(
        TV_APP_START_ENTRY,
        "dev.queuepilot.player.MainActivity",
      ),
    ],
    [
      "the preview whose alias was RemoteStart and drops the start ticket",
      resolved.replace(
        TV_APP_START_ENTRY,
        "dev.queuepilot.player.RemoteStart",
      ),
    ],
    [
      "another entry whose name only starts with the entry's name",
      resolved.replace(
        TV_APP_START_ENTRY,
        `${TV_APP_START_ENTRY}Later`,
      ),
    ],
  ])(
    "%s keeps Plex and never asks the native API",
    async (_name, output) => {
      ctl.resolveOutput = output
      expect((await routeStart(request({}))).app).toBe(
        "plex",
      )
      expect(ctl.authorized).toEqual([])
    },
  )
  test("with Cast as the default playback, an untargeted start stays on Plex", async () => {
    // The Cast receiver can be another TV than the Shield ADB reaches.
    ctl.playbackMode = "cast"
    expect((await routeStart(request({}))).app).toBe("plex")
    expect(ctl.calls).toEqual([])
    expect(ctl.authorized).toEqual([])
  })
  test("a start sent to another player than the Shield ADB reaches stays on Plex", async () => {
    // A session start runs in its player's device scope, as here.
    const route = await withDevice(otherShield, () =>
      routeStart(request({ target: otherShield })),
    )
    expect(route.app).toBe("plex")
    expect(ctl.calls).toEqual([])
    expect(ctl.authorized).toEqual([])
  })
  test("a build that would drop the start ticket keeps Plex", async () => {
    ctl.hasTicketCategory = false
    expect((await routeStart(request({}))).app).toBe("plex")
    expect(ctl.authorized).toEqual([])
  })
  test("a claimed ticket is held for one request, returned after a refusal, and used up after", async () => {
    await startInTvApp("holiday")
    const ticket = String(ctl.calls.at(-1)?.[16])
    expect(claimStartTicket(ticket, "other")).toBe(false)
    expect(claimStartTicket(ticket, "holiday")).toBe(true)
    expect(claimStartTicket(ticket, "holiday")).toBe(false)
    releaseStartTicket(ticket)
    expect(claimStartTicket(ticket, "holiday")).toBe(true)
    takeStartTicket(ticket)
    releaseStartTicket(ticket)
    expect(claimStartTicket(ticket, "holiday")).toBe(false)
  })
  test("a build installed after the check, without the entry, never takes the start", async () => {
    // `am start -n` reaches only the named component, which an earlier preview does not have.
    ctl.startOutput =
      "Error: Activity class {dev.queuepilot.player.prototype/dev.queuepilot.player.TicketedRemoteStart} does not exist."
    expect(await startInTvApp("holiday")).toEqual({
      ok: false,
      error: "QueuePilot TV did not accept the start",
    })
  })
  test("an intent Android refused uses up its ticket", async () => {
    ctl.startOutput = "Error: Activity not started"
    await startInTvApp("holiday")
    expect(
      hasStartTicket(
        String(ctl.calls.at(-1)?.[16]),
        "holiday",
      ),
    ).toBe(false)
  })
  test("an unreachable Shield keeps Plex and reads nothing else", async () => {
    ctl.connected = false
    expect((await routeStart(request({}))).app).toBe("plex")
    expect(ctl.calls).toEqual([])
    expect(ctl.authorized).toEqual([])
  })
  test("a refused request never asks the Shield", async () => {
    expect(
      (await routeStart(request({ isAuto: true }))).app,
    ).toBe("plex")
    expect(ctl.calls).toEqual([])
  })
})

describe("startInTvApp", () => {
  test("sends the queue id in the start intent and waits for the app to be in front", async () => {
    expect(await startInTvApp("holiday")).toEqual({
      ok: true,
    })
    expect(ctl.calls.at(-1)).toEqual([
      "shell",
      "am",
      "start",
      "-a",
      TV_APP_START_ACTION,
      "-c",
      "android.intent.category.DEFAULT",
      "-c",
      TV_APP_TICKET_CATEGORY,
      "-n",
      `${TV_APP_PACKAGE}/${TV_APP_START_ENTRY}`,
      "--es",
      TV_APP_QUEUE_EXTRA,
      "holiday",
      "--es",
      TV_APP_TICKET_EXTRA,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      "--activity-clear-top",
      "--activity-single-top",
    ])
    expect(ctl.pressed).toEqual([])
    // The ticket is this start's, for this queue only, until the TV's session uses it.
    const ticket = String(ctl.calls.at(-1)?.[16])
    // A failed command is logged, and the log never shows the live ticket.
    expect(ctl.shown.at(-1)).toContain("<ticket>")
    expect(ctl.shown.at(-1)).not.toContain(ticket)
    expect(hasStartTicket(ticket, "holiday")).toBe(true)
    expect(hasStartTicket(ticket, "other")).toBe(false)
    takeStartTicket(ticket)
    expect(hasStartTicket(ticket, "holiday")).toBe(false)
  })
  test("a ticket expires after ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      await startInTvApp("holiday")
      const ticket = String(ctl.calls.at(-1)?.[16])
      vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1)
      expect(hasStartTicket(ticket, "holiday")).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
  test("a ticket claimed in time is not dropped by another start's cleanup", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const claimed = issueStartTicket("holiday")
      expect(claimStartTicket(claimed, "holiday")).toBe(
        true,
      )
      // The request waits on Plex past the ten minutes, and another card issues a ticket.
      vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1)
      issueStartTicket("holiday")
      expect(takeStartTicket(claimed)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
  test("wakes a sleeping Shield first", async () => {
    ctl.awake = false
    const beforeIntent = vi.fn(() => {
      expect(ctl.pressed).toEqual(["KEYCODE_WAKEUP"])
      expect(
        ctl.calls.some((args) => args.includes("am")),
      ).toBe(false)
    })
    expect(
      (
        await startInTvApp(
          "holiday",
          undefined,
          undefined,
          null,
          beforeIntent,
        )
      ).ok,
    ).toBe(true)
    expect(beforeIntent).toHaveBeenCalledOnce()
  })
  test("a start cancelled during the wake never reaches the TV", async () => {
    ctl.awake = false
    let isCancelled = false
    const beforeIntent = vi.fn()
    const pending = startInTvApp(
      "holiday",
      () => isCancelled,
      undefined,
      null,
      beforeIntent,
    )
    // Cancelled after the wake key, during the pause that lets the panel come up. The start's
    // adb calls are asynchronous, so a cancel set right after the call would land before it.
    await vi.waitFor(() => {
      expect(ctl.pressed).toEqual(["KEYCODE_WAKEUP"])
    })
    isCancelled = true
    expect((await pending).ok).toBe(false)
    expect(beforeIntent).not.toHaveBeenCalled()
    expect(ctl.pressed).toEqual(["KEYCODE_WAKEUP"])
    expect(
      ctl.calls.some((args) => args.includes("am")),
    ).toBe(false)
  })
  test("never sends an id a shell would read", async () => {
    expect((await startInTvApp("a$(x)")).ok).toBe(false)
    expect(ctl.calls).toEqual([])
  })
  test("a start the TV never took is withdrawn when the app does not come to the front", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(6000)
      expect(await pending).toEqual({
        ok: false,
        error: "QueuePilot TV did not come to the front",
      })
    } finally {
      vi.useRealTimers()
    }
    const ticket = String(ctl.calls.at(-1)?.[16])
    expect(claimStartTicket(ticket, "holiday")).toBe(false)
  })
  test("an app seen in front only by a read that ends after the deadline does not count", async () => {
    vi.useFakeTimers()
    try {
      ctl.readMs = 6000
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({
        ok: false,
        error: "QueuePilot TV did not come to the front",
      })
    } finally {
      vi.useRealTimers()
    }
    expect(
      claimStartTicket(
        String(ctl.calls.at(-1)?.[16]),
        "holiday",
      ),
    ).toBe(false)
  })
  test("each read is bounded by the time left, and the reads stop at the deadline", async () => {
    let started = 0
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      // 400 ms reads with 250 ms pauses leave 50 ms after the last read: the pause is cut to fit.
      ctl.readMs = 400
      started = Date.now()
      let ended = 0
      const pending = startInTvApp("holiday").then(
        (result) => {
          ended = Date.now()
          return result
        },
      )
      await vi.advanceTimersByTimeAsync(6000)
      expect((await pending).ok).toBe(false)
      expect(ended - started).toBe(5000)
    } finally {
      vi.useRealTimers()
    }
    // Each read may take only the time left: a fixed timeout would let the last read, begun
    // at 4,550 ms, run long past the deadline.
    expect(ctl.readTimeouts.length).toBeGreaterThan(1)
    for (const { timeoutSec, at } of ctl.readTimeouts)
      expect(Number(timeoutSec) * 1000).toBeCloseTo(
        started + 5000 - at,
      )
  })
  test("Stop during the wake sends no intent", async () => {
    ctl.awake = false
    const pending = startInTvApp("holiday")
    await wakeKeysSent(1)
    stopPendingStarts(null)
    expect(await pending).toEqual({
      ok: false,
      error: "the start was stopped",
    })
    expect(
      ctl.calls.some((args) => args.includes("am")),
    ).toBe(false)
  })
  test("Stop before the app comes to the front withdraws a ticket the TV has not posted", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      stopPendingStarts(null)
      // The slow TV posts after Stop: refused, so the queue never starts after the stop.
      expect(claimStartTicket(ticket, "holiday")).toBe(
        false,
      )
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({
        ok: false,
        error: "the start was stopped",
      })
    } finally {
      vi.useRealTimers()
    }
  })
  test("Stop after the TV posted its ticket refuses the TV PIN retry and a session being made", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      // The TV posted it and the queue asked for the PIN (423).
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      releaseStartTicket(ticket)
      // The PIN is entered; the retry holds the ticket while its session is made.
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      stopPendingStarts(null)
      // The session made meanwhile is not handed to the TV.
      expect(takeStartTicket(ticket)).toMatch(/stopped/)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({
        ok: false,
        error: "the start was stopped",
      })
    } finally {
      vi.useRealTimers()
    }
  })
  test("Stop after a TV PIN refusal refuses the retry", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      releaseStartTicket(ticket)
      stopPendingStarts(null)
      expect(claimStartTicket(ticket, "holiday")).toBe(
        false,
      )
      await vi.advanceTimersByTimeAsync(6000)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })
  test.each(["connect", "isAwake"] as const)(
    "Stop while the %s read runs never wakes the Shield",
    async (read) => {
      ctl.awake = false
      ctl.duringRead = (current) => {
        if (current === read) stopPendingStarts(null)
      }
      expect(await startInTvApp("holiday")).toEqual({
        ok: false,
        error: "the start was stopped",
      })
      expect(ctl.pressed).toEqual([])
      expect(
        ctl.calls.some((args) => args.includes("am")),
      ).toBe(false)
    },
  )
  test("Stop during the routing check stops the start", async () => {
    // The session takes the mark before routeStart, which can wait on Plex.
    const mark = stopMark()
    stopPendingStarts(null)
    expect(
      await startInTvApp("holiday", () => false, mark),
    ).toEqual({ ok: false, error: "the start was stopped" })
    expect(
      ctl.calls.some((args) => args.includes("am")),
    ).toBe(false)
  })
  test("Power Off during the routing check never wakes the Shield", async () => {
    ctl.awake = false
    const mark = stopMark()
    stopPendingStarts(null)
    expect(
      await startInTvApp("holiday", () => false, mark),
    ).toEqual({ ok: false, error: "the start was stopped" })
    expect(ctl.pressed).toEqual([])
    expect(ctl.calls).toEqual([])
  })
  test("Stop during the last pause before the deadline refuses a posted ticket", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      releaseStartTicket(ticket)
      // Into the last pause, after the last foreground read.
      await vi.advanceTimersByTimeAsync(4400)
      stopPendingStarts(null)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await pending).toEqual({
        ok: false,
        error: "the start was stopped",
      })
    } finally {
      vi.useRealTimers()
    }
  })
  test("Stop for a TV on another port of the same host leaves this start alone", async () => {
    // Two TVs behind one host, each reached through its own ADB port and Companion host match.
    const portTwo = {
      id: "tv-two",
      name: "TV Two",
      mode: "client",
      uri: "http://192.0.2.30:32500",
      adbTarget: "192.0.2.30:5556",
    } as unknown as Device
    const portThree = {
      ...(portTwo as object),
      id: "port-three",
      adbTarget: "192.0.2.30:5557",
    } as unknown as Device
    ctl.awake = false
    const onTwo = withDevice(portTwo, () =>
      startInTvApp("holiday"),
    )
    withDevice(portThree, () =>
      stopPendingStarts(portThree),
    )
    expect(await onTwo).toEqual({ ok: true })
    // A Stop for that port stops a start there.
    ctl.foreground = ""
    const again = withDevice(portTwo, () =>
      startInTvApp("holiday"),
    )
    await wakeKeysSent(2)
    withDevice(portTwo, () => stopPendingStarts(portTwo))
    expect(await again).toEqual({
      ok: false,
      error: "the start was stopped",
    })
  })
  test("a ticket is bound to the profile routing approved", () => {
    const ticket = issueStartTicket(
      "holiday",
      () => false,
      () => false,
      "Older Kids",
    )
    expect(claimStartTicket(ticket, "holiday")).toBe(true)
    // The queue was rebound to another profile before the TV's session was made.
    expect(takeStartTicket(ticket, "Alice")).toMatch(
      /another profile/,
    )
    const kept = issueStartTicket(
      "holiday",
      () => false,
      () => false,
      "Older Kids",
    )
    expect(claimStartTicket(kept, "holiday")).toBe(true)
    expect(takeStartTicket(kept, "Older Kids")).toBeNull()
  })
  test("Stop for another TV leaves this start alone", async () => {
    ctl.awake = false
    const pending = startInTvApp("holiday")
    withDevice(otherShieldWithAdb, () =>
      stopPendingStarts(otherShieldWithAdb),
    )
    expect(await pending).toEqual({ ok: true })
  })
  test("a Stop for the Cast receiver leaves a start sent to a Shield alone", async () => {
    ctl.playbackMode = "cast"
    ctl.awake = false
    const pending = withDevice(otherShieldWithAdb, () =>
      startInTvApp("holiday"),
    )
    stopPendingStarts(null)
    expect(await pending).toEqual({ ok: true })
    // A Stop for that Shield does stop the next one.
    ctl.foreground = ""
    const next = withDevice(otherShieldWithAdb, () =>
      startInTvApp("holiday"),
    )
    await wakeKeysSent(2)
    withDevice(otherShieldWithAdb, () =>
      stopPendingStarts(otherShieldWithAdb),
    )
    expect(await next).toEqual({
      ok: false,
      error: "the start was stopped",
    })
  })
  test("a Stop that names no player stops a start on any Shield, also while it routes, and never wakes it", async () => {
    // The last sitting played on the default Shield; this start goes to another one, and the
    // state the control reads can still name the default.
    ctl.awake = false
    const mark = stopMark()
    stopPendingStarts(null, { isEveryStart: true })
    expect(
      await withDevice(otherShieldWithAdb, () =>
        startInTvApp("holiday", () => false, mark),
      ),
    ).toEqual({ ok: false, error: "the start was stopped" })
    expect(ctl.pressed).toEqual([])
    expect(ctl.calls).toEqual([])
    // A start after it is not stopped.
    expect(
      await withDevice(otherShieldWithAdb, () =>
        startInTvApp("holiday"),
      ),
    ).toEqual({ ok: true })
  })
  test("Stop pressed before a start does not stop it", async () => {
    stopPendingStarts(null)
    expect(await startInTvApp("holiday")).toEqual({
      ok: true,
    })
  })
  test("a start a newer one replaced before the TV posted its ticket never plays", async () => {
    ctl.staysBehind = true
    let isSuperseded = false
    vi.useFakeTimers()
    try {
      const pending = startInTvApp(
        "holiday",
        () => isSuperseded,
      )
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      // A newer scan replaces it (and fails before it reaches the TV), then the slow TV posts.
      isSuperseded = true
      expect(claimStartTicket(ticket, "holiday")).toBe(
        false,
      )
      await vi.advanceTimersByTimeAsync(1000)
      expect((await pending).ok).toBe(false)
      expect(claimStartTicket(ticket, "holiday")).toBe(
        false,
      )
    } finally {
      vi.useRealTimers()
    }
  })
  test("a start the TV posted before a newer one replaced it keeps its ticket for the PIN", async () => {
    ctl.staysBehind = true
    let isSuperseded = false
    vi.useFakeTimers()
    try {
      const pending = startInTvApp(
        "holiday",
        () => isSuperseded,
      )
      await vi.advanceTimersByTimeAsync(500)
      const ticket = String(ctl.calls.at(-1)?.[16])
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      releaseStartTicket(ticket)
      isSuperseded = true
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      await vi.advanceTimersByTimeAsync(6000)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })
  test("a start waiting for the TV PIN is kept though the app was not seen in front", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(1000)
      const ticket = String(ctl.calls.at(-1)?.[16])
      // The TV posts the ticket, the queue is locked (423), and the ticket waits for the PIN.
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      releaseStartTicket(ticket)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await pending).toEqual({ ok: true })
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
  test("a start the TV already took counts as started though the app was not seen in front", async () => {
    ctl.staysBehind = true
    vi.useFakeTimers()
    try {
      const pending = startInTvApp("holiday")
      await vi.advanceTimersByTimeAsync(1000)
      const ticket = String(ctl.calls.at(-1)?.[16])
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await pending).toEqual({ ok: true })
      // Still the TV's: a refusal returns it for the retry.
      releaseStartTicket(ticket)
      expect(claimStartTicket(ticket, "holiday")).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
  test("the web app shows a start on its own player from the dispatch, and drops one that failed", async () => {
    _resetNativeNow()
    const tvTwo = {
      id: "tv-two",
      mode: "client",
      adbTarget: "192.0.2.31:5555",
    } as Device
    expect(
      await withDevice(tvTwo, () =>
        startInTvApp("holiday"),
      ),
    ).toEqual({ ok: true })
    expect(nativeNow("tv-two")).toMatchObject({
      set: "holiday",
      now: { state: "starting", deviceId: "tv-two" },
    })
    expect(nativeNow(null)).toBeNull()
    ctl.startOutput = null
    await startInTvApp("holiday")
    expect(nativeNow(null)).toBeNull()
    expect(nativeNow("tv-two")).not.toBeNull()
    _resetNativeNow()
  })
  test("a start the TV holds stays in the bar when a newer start replaces it, and leaves it on Stop", async () => {
    vi.useFakeTimers()
    try {
      for (const isStopPressed of [false, true]) {
        _resetNativeNow()
        ctl.foreground = ""
        ctl.staysBehind = true
        let isReplaced = false
        const pending = startInTvApp(
          "holiday",
          () => isReplaced,
        )
        await vi.advanceTimersByTimeAsync(500)
        // The TV posts the ticket, and is asked for the TV PIN.
        const ticket = String(ctl.calls.at(-1)?.[16])
        expect(claimStartTicket(ticket, "holiday")).toBe(
          true,
        )
        releaseStartTicket(ticket)
        if (isStopPressed) stopPendingStarts(null)
        else isReplaced = true
        await vi.advanceTimersByTimeAsync(1000)
        expect((await pending).ok).toBe(false)
        expect(nativeNow(null) == null).toBe(isStopPressed)
      }
    } finally {
      vi.useRealTimers()
      _resetNativeNow()
    }
  })
  test("reports an intent Android refused", async () => {
    ctl.startOutput =
      "Error: Activity not started, unable to resolve Intent"
    expect(await startInTvApp("holiday")).toEqual({
      ok: false,
      error: "QueuePilot TV did not accept the start",
    })
  })
})

/**
 * Wait until the start has sent `count` wake keys in this test. The start's adb calls are
 * asynchronous, so a Stop sent right after calling it lands before the wake, not during it.
 */
async function wakeKeysSent(count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(
      ctl.pressed.filter((key) => key === "KEYCODE_WAKEUP"),
    ).toHaveLength(count)
  })
}
