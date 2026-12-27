import { beforeEach, expect, test, vi } from "vitest"

const state = vi.hoisted(() => ({
  deviceId: "tv-two" as string | null,
  set: "original-queue",
  stopScopes: [] as (string | null)[],
  cancelOutcome: "none",
}))
const device = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
  adbTarget: "192.0.2.31:5555",
}
vi.mock("../devices.js", () => ({
  known: (id: string) => (id === "tv-two" ? device : null),
}))
vi.mock("../mqttc.js", () => ({
  lastState: () => state,
  connected: () => true,
  endActivity: vi.fn(() => ({ sent: true })),
  play: vi.fn(),
}))
vi.mock("../playback.js", () => ({
  transport: vi.fn(async () => ({ ok: true })),
  seekTo: vi.fn(async () => ({
    seeked: true,
    offset: 12000,
  })),
  stopPlayback: vi.fn(async () => true),
}))

vi.mock("../session.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../session.js")
  >()),
  cancelPendingStart: vi.fn(() => state.cancelOutcome),
}))

vi.mock("../tvAppStart.js", async () => {
  const scope = await import("../deviceScope.js")
  return {
    // Records the device scope it runs in: the ADB endpoint a Stop reaches is read there.
    stopPendingStarts: vi.fn(() => {
      state.stopScopes.push(
        scope.scopedDevice()?.id ?? null,
      )
    }),
  }
})

import { invalidateDeviceOperations } from "../deviceScope.js"
import * as mqttc from "../mqttc.js"
import {
  _resetNativeNow,
  nativeNow,
  showNativeStart,
} from "../nativeNowPlaying.js"
import * as playback from "../playback.js"
import { cancelPendingStart } from "../session.js"
import * as sets from "../sets.js"
import * as tvAppStart from "../tvAppStart.js"
import { playbackRoutes } from "./playbackRoutes.js"

const request = (path: string, body: unknown) =>
  playbackRoutes().request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
beforeEach(() => {
  vi.clearAllMocks()
  state.deviceId = "tv-two"
  state.set = "original-queue"
  state.cancelOutcome = "none"
  _resetNativeNow()
})
test("routes omitted control targets to the active sitting, including seek and power off", async () => {
  expect(
    (await request("/control", { action: "pause" })).status,
  ).toBe(200)
  expect(playback.transport).toHaveBeenCalledWith(
    "pause",
    device,
    { isViewerCommand: true },
  )
  await request("/control", {
    action: "seek",
    offset: 12000,
  })
  expect(playback.seekTo).toHaveBeenCalledWith(12000, {
    device,
  })
  await request("/control", { action: "power_off" })
  expect(playback.transport).toHaveBeenCalledWith(
    "stop",
    device,
    { isViewerCommand: true },
  )
  expect(mqttc.endActivity).toHaveBeenCalledWith(
    expect.objectContaining({ target: "tv-two" }),
  )
})
test("suppresses activity off when the sitting is replaced while stop is pending", async () => {
  let release!: () => void
  let isEntered = false
  vi.mocked(playback.transport).mockImplementationOnce(
    async () => {
      isEntered = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return {
        ok: false,
        error: "playback operation was replaced",
      }
    },
  )
  const pending = request("/control", {
    action: "power_off",
  })
  await vi.waitFor(() => expect(isEntered).toBe(true))
  invalidateDeviceOperations()
  state.set = "replacement-queue"
  release()
  expect((await pending).status).toBe(409)
  expect(mqttc.endActivity).not.toHaveBeenCalled()
})
test("keeps the original queue in an activity-off request after an ordinary failed stop", async () => {
  vi.mocked(playback.transport).mockImplementationOnce(
    async () => {
      state.set = "later-retained-state"
      return { ok: false, error: "unreachable" }
    },
  )
  expect(
    (await request("/control", { action: "power_off" }))
      .status,
  ).toBe(200)
  expect(mqttc.endActivity).toHaveBeenCalledWith({
    set: "original-queue",
    target: "tv-two",
  })
})
test("rejects unknown explicit start and control targets without changing a player", async () => {
  expect(
    (
      await request("/control", {
        action: "stop",
        target: "missing",
      })
    ).status,
  ).toBe(400)
  expect(
    (
      await request("/play", {
        set: "original-queue",
        target: "missing",
      })
    ).status,
  ).toBe(400)
  expect(playback.transport).not.toHaveBeenCalled()
  expect(mqttc.play).not.toHaveBeenCalled()
})

test.each([
  ["auto"],
  [""],
  [undefined],
  // The body is untyped JSON.
  [false],
  [0],
  [{}],
  [["holiday"]],
])(
  "refuses a play that names no queue (%j) and publishes nothing",
  async (set) => {
    const response = await request("/play", { set })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: expect.stringContaining("names no queue"),
    })
    expect(mqttc.play).not.toHaveBeenCalled()
  },
)

test("a play reads the queue id as the MQTT topic does, without the spaces around it", async () => {
  const getSet = vi
    .spyOn(sets, "getSet")
    .mockResolvedValue(null)
  await request("/play", { set: " holiday " })
  expect(getSet).toHaveBeenCalledWith("holiday")
  getSet.mockRestore()
})

test("Stop and Power Off stop a start still on its way to QueuePilot TV; Pause does not", async () => {
  await request("/control", { action: "pause" })
  expect(
    tvAppStart.stopPendingStarts,
  ).not.toHaveBeenCalled()
  // A control that names no player is for the sitting being started, wherever it goes: the
  // state can still name the last sitting's player.
  for (const action of ["stop", "power_off"]) {
    vi.mocked(tvAppStart.stopPendingStarts).mockClear()
    await request("/control", { action })
    expect(
      vi.mocked(tvAppStart.stopPendingStarts).mock.calls,
    ).toEqual([[null, { isEveryStart: true }]])
  }
  // Before the stop itself, so a start that lands meanwhile cannot open the queue.
  expect(
    vi.mocked(tvAppStart.stopPendingStarts).mock
      .invocationCallOrder[0],
  ).toBeLessThan(
    vi
      .mocked(playback.transport)
      .mock.invocationCallOrder.at(-1) ?? 0,
  )
})
test("an untargeted Stop or Power Off stops pending starts even when the retained player left the registry", async () => {
  state.deviceId = "gone"
  for (const action of ["stop", "power_off"]) {
    vi.mocked(tvAppStart.stopPendingStarts).mockClear()
    expect(
      (await request("/control", { action })).status,
    ).toBe(400)
    expect(
      vi.mocked(tvAppStart.stopPendingStarts).mock.calls,
    ).toEqual([[null, { isEveryStart: true }]])
  }
})
test("a Stop that names its player stops only the starts on that player", async () => {
  state.stopScopes = []
  for (const action of ["stop", "power_off"]) {
    vi.mocked(tvAppStart.stopPendingStarts).mockClear()
    await request("/control", { action, target: "tv-two" })
    expect(
      vi.mocked(tvAppStart.stopPendingStarts).mock.calls,
    ).toEqual([[device]])
  }
  // In that player's scope, where its own ADB endpoint is read.
  expect(state.stopScopes).toEqual(["tv-two", "tv-two"])
})
test("a QueuePilot TV sitting is what /now answers for its player, until Stop or Power Off", async () => {
  for (const action of ["stop", "power_off"]) {
    showNativeStart({
      playerId: "tv-two",
      setId: "family",
      startedAt: Date.now(),
    })
    expect(
      await (await playbackRoutes().request("/now")).json(),
    ).toMatchObject({
      now: { app: "queuepilot-tv", state: "starting" },
      set: "family",
    })
    await request("/control", { action: "pause" })
    expect(nativeNow("tv-two")).not.toBeNull()
    // A sitting left behind Home has no player in front to stop, and still leaves the bar.
    vi.mocked(playback.transport).mockResolvedValueOnce({
      ok: false,
      error: "nothing to stop",
    })
    await request("/control", { action, target: "tv-two" })
    expect(nativeNow("tv-two")).toBeNull()
    expect(
      await (await playbackRoutes().request("/now")).json(),
    ).toMatchObject({ now: null, set: "original-queue" })
    _resetNativeNow()
  }
})
test("a slow Stop leaves a QueuePilot TV start that was made while it was answered", async () => {
  vi.mocked(playback.transport).mockImplementationOnce(
    async () => {
      showNativeStart({
        playerId: "tv-two",
        setId: "family",
        startedAt: Date.now() + 1,
      })
      return { ok: false, error: "nothing to stop" }
    },
  )
  await request("/control", {
    action: "stop",
    target: "tv-two",
  })
  expect(nativeNow("tv-two")).not.toBeNull()
})

test("Stop and Power Off cancel a start still on its way in Plex; Pause does not", async () => {
  await request("/control", { action: "pause" })
  expect(cancelPendingStart).not.toHaveBeenCalled()
  for (const action of ["stop", "power_off"]) {
    vi.mocked(cancelPendingStart).mockClear()
    await request("/control", { action })
    await request("/control", { action, target: "tv-two" })
    expect(
      vi.mocked(cancelPendingStart).mock.calls,
    ).toEqual([[null, { isEveryStart: true }], [device]])
  }
})
test("a Stop that cancelled a start still says when the player did not stop", async () => {
  const nothingPlays = {
    ok: false,
    error: "Plex does not own the active player controls",
  }
  vi.mocked(playback.transport).mockResolvedValueOnce(
    nothingPlays,
  )
  expect(
    (await request("/control", { action: "stop" })).status,
  ).toBe(503)
  state.cancelOutcome = "cancelled"
  vi.mocked(playback.transport).mockResolvedValueOnce(
    nothingPlays,
  )
  const answer = await request("/control", {
    action: "stop",
  })
  expect(answer.status).toBe(503)
  expect(await answer.json()).toEqual({
    error:
      "The start was stopped. The player did not take Stop: Plex does not own the active player controls",
  })
})
