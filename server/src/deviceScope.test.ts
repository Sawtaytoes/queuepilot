vi.mock("./mqttc.js", () => ({
  lastState: () => null,
  onNowPlaying: vi.fn(),
  offNowPlaying: vi.fn(),
}))

import { execFile } from "node:child_process"
import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  SHIELD_IP: "192.0.2.30",
}))
vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (
      _bin: string,
      args: string[],
      _options: unknown,
      done: (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void,
    ) => {
      const stdout = args.some((arg) =>
        arg.includes("dumpsys window"),
      )
        ? "mCurrentFocus=Window{abc u0 com.plexapp.android/tv.plex.app.MainActivity}"
        : args.some((arg) =>
              arg.includes("dumpsys media_session"),
            )
          ? "Media button session is com.plexapp.android/player"
          : args.includes("get-state")
            ? "device"
            : ""
      setImmediate(() => {
        done(null, stdout, "")
      })
    },
  ),
}))

import * as legacy from "./adbLegacy.js"
import { adbTarget, withDevice } from "./deviceScope.js"
import * as playback from "./playback.js"
import * as profiles from "./profiles.js"
import { startSession } from "./session.js"
import type { Device } from "./types.js"

const second: Device = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
  adbTarget: "192.0.2.31:5555",
}
beforeEach(() => {
  vi.clearAllMocks()
})
describe("device control isolation", () => {
  test("refuses an unknown start target before opening any device", async () => {
    expect(
      await startSession({
        set: "unused",
        target: "missing-device",
      }),
    ).toEqual({ error: "unknown device 'missing-device'" })
    expect(execFile).not.toHaveBeenCalled()
  })
  test("preserves the default and separates overlapping asynchronous operations", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = withDevice(second, async () => {
      await gate
      await legacy.run([
        "shell",
        "getprop ro.product.model",
      ])
      return adbTarget()
    })
    const other = withDevice(null, async () => {
      await legacy.run([
        "shell",
        "getprop ro.product.model",
      ])
      return adbTarget()
    })
    release()
    expect(await first).toBe("192.0.2.31:5555")
    expect(await other).toBe("192.0.2.30:5555")
    expect(
      vi
        .mocked(execFile)
        .mock.calls.map((call) => call[1]?.[1]),
    ).toEqual(["192.0.2.30:5555", "192.0.2.31:5555"])
  })
  test("issues no subprocess for a foreign client without explicit ADB configuration", async () => {
    await withDevice(
      { ...second, adbTarget: undefined },
      async () => {
        expect(await legacy.connect()).toBe(false)
        expect(
          await legacy.run([
            "shell",
            "input keyevent KEYCODE_MEDIA_STOP",
          ]),
        ).toBeNull()
      },
    )
    expect(execFile).not.toHaveBeenCalled()
  })
  test("does not reuse a default-room profile observation on the secondary player", () => {
    profiles.recordObservedProfile("Ada")
    withDevice(second, () => {
      expect(profiles.LAST_SEEN.title).toBeNull()
      expect(profiles.isObservationFresh()).toBe(false)
      profiles.recordProfileClaim("Grace")
    })
    expect(profiles.LAST_SEEN.title).toBe("Ada")
    withDevice(second, () =>
      expect(profiles.LAST_SEEN.isObserved).toBe(false),
    )
  })
  test("routes each direct modern transport command to the chosen player", async () => {
    for (const action of [
      "pause",
      "resume",
      "next",
      "stop",
    ] as const) {
      expect(
        await playback.transport(action, second),
      ).toEqual({ ok: true })
    }
    const calls = vi.mocked(execFile).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    expect(
      calls.every(
        (call) => call[1]?.[1] === "192.0.2.31:5555",
      ),
    ).toBe(true)
    expect(
      calls
        .filter((call) =>
          String(call[1]?.[3]).startsWith("input keyevent"),
        )
        .map((call) => call[1]?.[3]),
    ).toEqual([
      "input keyevent KEYCODE_MEDIA_PAUSE",
      "input keyevent KEYCODE_MEDIA_PLAY",
      "input keyevent KEYCODE_MEDIA_NEXT",
      "input keyevent KEYCODE_MEDIA_STOP",
    ])
  })
})
