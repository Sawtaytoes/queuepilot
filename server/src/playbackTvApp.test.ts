import { beforeEach, expect, test, vi } from "vitest"

const ctl = vi.hoisted(() => ({
  inTvApp: null as Awaited<
    ReturnType<typeof import("./adb.js").tvAppPlayerCommand>
  >,
}))
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  request: vi.fn(async () => ({
    statusCode: 200,
    body: {
      text: async () =>
        JSON.stringify({ MediaContainer: { Server: [] } }),
    },
  })),
}))
vi.mock("./adb.js", () => ({
  tvAppPlayerCommand: vi.fn(() => ctl.inTvApp),
  usesModernPlayback: () => true,
  modernPlayerCommand: vi.fn(() => ({ ok: true })),
}))

import { request } from "undici"
import * as adb from "./adb.js"
import * as playback from "./playback.js"

beforeEach(() => {
  ctl.inTvApp = null
  vi.mocked(adb.modernPlayerCommand).mockClear()
  vi.mocked(adb.tvAppPlayerCommand).mockClear()
  vi.mocked(request).mockClear()
})

test("a queue a card started in QueuePilot TV is stopped there, not through Plex", async () => {
  ctl.inTvApp = { ok: true }
  expect(
    await playback.transport("stop", null, {
      isViewerCommand: true,
    }),
  ).toEqual({
    ok: true,
  })
  expect(adb.tvAppPlayerCommand).toHaveBeenCalledWith(
    "stop",
    null,
  )
  expect(adb.modernPlayerCommand).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

test("with Plex in front, the transport goes to Plex as before", async () => {
  expect(
    await playback.transport("pause", null, {
      isViewerCommand: true,
    }),
  ).toEqual({
    ok: true,
  })
  expect(adb.modernPlayerCommand).toHaveBeenCalledWith(
    "pause",
  )
})

test("the server's own stop stays on Plex while QueuePilot TV is in front", async () => {
  ctl.inTvApp = { ok: true }
  // The wrong-account kill is about a Plex sitting: Home on QueuePilot TV would leave it playing.
  expect(await playback.stopPlayback()).toBe(true)
  // A stop-at advance of a Plex sitting is a server command too.
  await playback.transport("next")
  expect(adb.tvAppPlayerCommand).not.toHaveBeenCalled()
  expect(adb.modernPlayerCommand).toHaveBeenCalledWith(
    "stop",
  )
  expect(adb.modernPlayerCommand).toHaveBeenCalledWith(
    "skipNext",
  )
})
