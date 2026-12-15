import {
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

const ctl = vi.hoisted(() => ({
  activity: "",
  connected: true,
  onboarding: true,
  output: "",
  calls: [] as unknown[][],
  playbackMode: "client",
  onRun: null as ((args: string[]) => void) | null,
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  get PLAYBACK_MODE() {
    return ctl.playbackMode
  },
}))
vi.mock("./adbLegacy.js", () => ({
  foregroundActivity: () => ctl.activity,
  connect: () => ctl.connected,
  switchTo: async (...args: unknown[]) => {
    ctl.calls.push(["legacy", ...args])
    return [true, "legacy"]
  },
  isPickerForeground: () => true,
  selectedProfile: () => "Bob",
  parseUiNodes: () => [],
  sameProfile: async () => true,
  run: (args: string[]) => {
    ctl.calls.push(["run", ...args])
    ctl.onRun?.(args)
    return ctl.output
  },
}))
vi.mock(
  "./plexControlModern.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("./plexControlModern.js")
    >()),
    createModernPlexControl: () => ({
      switchTo: async (...args: unknown[]) => {
        ctl.calls.push(["modern", ...args])
        return [true, "modern"]
      },
      isPickerForeground: () => false,
      isOnboardingForeground: () => ctl.onboarding,
      profileScreen: () => ({
        onboarding: ctl.onboarding,
        picker: false,
      }),
      selectedProfile: () => "Alice",
    }),
  }),
)

import * as adb from "./adb.js"
import {
  invalidateDeviceOperations,
  withDevice,
} from "./deviceScope.js"
import type { Device } from "./types.js"

beforeEach(() => {
  ctl.activity = ""
  ctl.playbackMode = "client"
  ctl.connected = true
  ctl.onboarding = true
  ctl.output = ""
  ctl.calls = []
  ctl.onRun = null
})
describe("Plex UI adapter routing", () => {
  test("preserves the legacy switch, cancellation and profile hint for older Plex", async () => {
    ctl.activity = "com.plexapp.android/.HomeActivityTV"
    const cancel = { isSet: () => false }
    expect(
      await adb.switchTo("Bob", cancel, "Alice"),
    ).toEqual([true, "legacy"])
    expect(ctl.calls).toEqual([
      ["legacy", "Bob", cancel, "Alice"],
    ])
    expect(await adb.isOnboardingForeground()).toBe(false)
    expect(await adb.profileScreen()).toEqual({
      onboarding: false,
      picker: true,
    })
    expect(await adb.selectedProfile()).toBe("Bob")
  })
  test("routes the new Plex component to its own adapter and ignores remembered selection hints", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    const cancel = { isSet: () => false }
    expect(
      await adb.switchTo("Alice", cancel, "Bob"),
    ).toEqual([true, "modern"])
    expect(ctl.calls).toEqual([["modern", "Alice", cancel]])
    expect(await adb.isPickerForeground()).toBe(false)
    expect(await adb.isOnboardingForeground()).toBe(true)
    expect(await adb.profileScreen()).toEqual({
      onboarding: true,
      picker: false,
    })
    expect(await adb.pickerReady("Bob")).toEqual([
      true,
      "Alice",
    ])
  })
  test.each([
    "com.plexapp.android/.MainActivityDefault",
    "com.plexapp.android/.MainActivityNeon",
    "com.plexapp.android/com.plexapp.android.MainActivityDefault",
  ])(
    "routes Plex 2026.23.1's launcher alias %s to the new adapter",
    async (activity) => {
      ctl.activity = activity
      const cancel = { isSet: () => false }
      expect(
        await adb.switchTo("Alice", cancel, "Bob"),
      ).toEqual([true, "modern"])
      expect(ctl.calls).toEqual([
        ["modern", "Alice", cancel],
      ])
    },
  )
  test.each([
    "com.plexapp.android/.HomeActivityTV",
    "com.plexapp.android/tv.vizbee.api.RemoteActivity",
    "com.example.plex/.MainActivityDefault",
    "com.plexapp.android/.MainActivity.Extra",
  ])("keeps %s off the new adapter", async (activity) => {
    ctl.activity = activity
    await adb.switchTo("Bob")
    expect(ctl.calls[0]?.[0]).toBe("legacy")
  })
  test("does not mistake an unrelated MainActivity for the new Plex UI", async () => {
    ctl.activity = "com.example.launcher/.MainActivity"
    await adb.switchTo("Bob")
    expect(ctl.calls[0]?.[0]).toBe("legacy")
    expect(await adb.isOnboardingForeground()).toBe(false)
  })

  test("limits modern playback to the configured ADB player", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    const device = {
      id: "one",
      name: "Test TV",
      machineIdentifier: "test",
      uri: "http://192.0.2.31:32500",
      mode: "client",
      default: false,
    }
    expect(await adb.usesModernPlayback(device)).toBe(false)
    expect(
      await adb.usesModernPlayback({
        ...device,
        uri: "http://192.0.2.30:32500",
      }),
    ).toBe(true)
    expect(
      await adb.usesModernPlayback({
        ...device,
        uri: null,
      }),
    ).toBe(false)
  })

  test("leaves onboarding untouched and sends a scoped queue intent after setup", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    expect(
      (
        await adb.playModernQueue(
          "test-server",
          42,
          15000,
          "123",
        )
      ).ok,
    ).toBe(false)
    expect(ctl.calls).toEqual([])
    ctl.onboarding = false
    expect(
      (
        await adb.playModernQueue(
          "test-server",
          42,
          15000,
          "123",
        )
      ).ok,
    ).toBe(true)
    expect(ctl.calls[1]?.[2]).toContain(
      "-p com.plexapp.android",
    )
    expect(ctl.calls[1]?.[2]).toContain(
      "containerKey=%2FplayQueues%2F42",
    )
  })

  test("sends the web app's transport to QueuePilot TV when it plays the queue", async () => {
    ctl.activity =
      "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
    ctl.output =
      "  Media button session is dev.queuepilot.player.prototype/androidx.media3.session.id. (userId=0)"
    // Stop leaves the app: it pauses a sitting and cancels a start still preparing.
    ctl.calls = []
    expect((await adb.tvAppPlayerCommand("stop"))?.ok).toBe(
      true,
    )
    expect(ctl.calls).toEqual([
      ["run", "shell", "input keyevent KEYCODE_HOME"],
    ])
    for (const [verb, key] of [
      ["pause", "KEYCODE_MEDIA_PAUSE"],
      ["play", "KEYCODE_MEDIA_PLAY"],
    ] as const) {
      ctl.calls = []
      expect((await adb.tvAppPlayerCommand(verb))?.ok).toBe(
        true,
      )
      expect(ctl.calls).toEqual([
        ["run", "shell", "dumpsys media_session"],
        ["run", "shell", `input keyevent ${key}`],
      ])
    }
    ctl.calls = []
    expect(
      (await adb.tvAppPlayerCommand("skipNext"))?.ok,
    ).toBe(false)
    expect(ctl.calls).toEqual([])
  })

  test("leaves the transport to Plex when QueuePilot TV is not in front, or for another player", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    expect(await adb.tvAppPlayerCommand("stop")).toBeNull()
    ctl.activity =
      "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
    expect(
      await adb.tvAppPlayerCommand("stop", {
        id: "other",
        name: "Other TV",
        machineIdentifier: "other",
        uri: "http://192.0.2.31:32500",
        mode: "client",
        default: false,
      }),
    ).toBeNull()
    expect(ctl.calls).toEqual([])
  })

  test("a command for the registry's default entry reaches the ADB Shield, also with no Companion URI", async () => {
    const { withDevice } = await import("./deviceScope.js")
    const shield = {
      id: "shield",
      name: "Shield",
      machineIdentifier: "",
      uri: null,
      mode: "client",
      default: true,
    } as unknown as Device
    ctl.activity =
      "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
    // As the web app's control runs it, in the device's scope.
    expect(
      withDevice(shield, () =>
        adb.tvAppPlayerTarget(shield),
      ),
    ).toBe("192.0.2.30:5555")
    expect(
      (
        await withDevice(shield, () =>
          adb.tvAppPlayerCommand("stop", shield),
        )
      )?.ok,
    ).toBe(true)
    expect(ctl.calls).toEqual([
      ["run", "shell", "input keyevent KEYCODE_HOME"],
    ])
  })

  test("sends no media key while QueuePilot TV is in front without a player", async () => {
    // At its Home or PIN prompt, the media buttons still belong to the app played before.
    ctl.activity =
      "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
    ctl.output =
      "  Media button session is com.plexapp.android/native (userId=0)"
    for (const verb of ["pause", "play"] as const) {
      ctl.calls = []
      expect(await adb.tvAppPlayerCommand(verb)).toEqual({
        ok: false,
        error: "QueuePilot TV is not playing anything",
      })
      expect(ctl.calls).toEqual([
        ["run", "shell", "dumpsys media_session"],
      ])
    }
  })

  test("with Cast as the default, an untargeted command never goes to QueuePilot TV on the ADB Shield", async () => {
    ctl.playbackMode = "cast"
    ctl.activity =
      "dev.queuepilot.player.prototype/dev.queuepilot.player.MainActivity"
    expect(await adb.tvAppPlayerCommand("stop")).toBeNull()
    expect(ctl.calls).toEqual([])
  })

  test("refuses transport commands if another app owns media buttons", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    ctl.output =
      "Media button session is com.example/player"
    expect(
      (await adb.modernPlayerCommand("pause")).ok,
    ).toBe(false)
    expect(ctl.calls).toEqual([
      ["run", "shell", "dumpsys media_session"],
    ])
  })

  test("injects a remote key rather than an unattributed media_session dispatch", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    ctl.output =
      "Media button session is com.plexapp.android/native\n    androidx.media3.session.id.test-123 com.plexapp.android/native"
    expect(
      (await adb.modernPlayerCommand("pause")).ok,
    ).toBe(true)
    expect(ctl.calls[1]?.[2]).toBe(
      "input keyevent KEYCODE_MEDIA_PAUSE",
    )
  })

  test("stops an existing Plex player before opening a replacement queue", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    ctl.onboarding = false
    ctl.output =
      "Media button session is com.plexapp.android/native"
    expect(
      (
        await adb.playModernQueue(
          "test-server",
          42,
          0,
          "123",
        )
      ).ok,
    ).toBe(true)
    const commands = ctl.calls
      .filter((call) => call[0] === "run")
      .map((call) => String(call[2]))
    expect(
      commands.indexOf("input keyevent KEYCODE_MEDIA_STOP"),
    ).toBeLessThan(
      commands.findIndex((command) =>
        command.startsWith("am start"),
      ),
    )
  })
  test("does not reopen an old queue if replaced during the player settling delay", async () => {
    ctl.activity =
      "com.plexapp.android/tv.plex.app.MainActivity"
    ctl.onboarding = false
    ctl.output =
      "Media button session is com.plexapp.android/native"
    // Replaced once the old player's stop key is sent, before the settling delay ends.
    ctl.onRun = (args) => {
      if (
        args.includes("input keyevent KEYCODE_MEDIA_STOP")
      )
        invalidateDeviceOperations()
    }
    const pending = withDevice(null, () =>
      adb.playModernQueue("test-server", 42, 0, "123"),
    )
    expect((await pending).ok).toBe(false)
    expect(
      ctl.calls.some(
        (call) =>
          call[2] === "input keyevent KEYCODE_MEDIA_STOP",
      ),
    ).toBe(true)
    expect(
      ctl.calls.some((call) =>
        String(call[2]).startsWith("am start"),
      ),
    ).toBe(false)
  })
})
