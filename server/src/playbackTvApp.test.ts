import { beforeEach, expect, test, vi } from "vitest"

const ctl = vi.hoisted(() => ({
  inTvApp: null as ReturnType<
    typeof import("./adb.js").tvAppPlayerCommand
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
  vi.mocked(request).mockClear()
})

test("a queue a card started in QueuePilot TV is stopped there, not through Plex", async () => {
  ctl.inTvApp = { ok: true }
  expect(await playback.transport("stop")).toEqual({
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
  expect(await playback.transport("pause")).toEqual({
    ok: true,
  })
  expect(adb.modernPlayerCommand).toHaveBeenCalledWith(
    "pause",
  )
})
