import { expect, test, vi } from "vitest"

const hooks = vi.hoisted(() => ({
  account: vi.fn(),
  audit: vi.fn(),
  play: vi.fn(async () => ({ played: true })),
}))
vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: false,
  PLAYBACK_MODE: "client",
}))
vi.mock("./playback.js", () => ({
  currentAccount: hooks.account,
  verifyAccount: hooks.audit,
  playRatingKeys: hooks.play,
  companionReady: async () => true,
}))
vi.mock("./adb.js", () => ({
  tvAppPlayerCommand: () => null,
  usesModernPlayback: () => false,
  sameProfile: (left: string, right: string) =>
    left === right,
}))
vi.mock("./store/db/gatedPush.js", () => ({
  recordPush: vi.fn(),
}))

import {
  invalidateDeviceOperations,
  withDevice,
} from "./deviceScope.js"
import { driveToPlaying } from "./driver.js"
import * as profiles from "./profiles.js"

const device = {
  id: "test-player",
  name: "Test TV",
  machineIdentifier: "test-player-id",
  uri: "http://192.0.2.33:32500",
  mode: "client",
  default: false,
}
for (const boundary of ["preflight", "audit"] as const) {
  test(`discards the superseded ${boundary} account response on the same player`, async () => {
    let hasEntered = false
    let release!: () => void
    const held = async () => {
      hasEntered = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return {
        accountId: 1,
        title: "Old",
        hasSession: true,
        isMismatch: false,
      }
    }
    hooks.account
      .mockReset()
      .mockImplementation(
        boundary === "preflight"
          ? held
          : async () => ({ accountId: 1, title: "Old" }),
      )
    hooks.audit.mockReset().mockImplementation(held)
    hooks.play.mockClear()
    const pending = driveToPlaying({
      ratingKeys: ["123"],
      requiredProfile: "Old",
      accountId: 1,
      device,
    })
    await vi.waitFor(() => expect(hasEntered).toBe(true))
    invalidateDeviceOperations()
    withDevice(device, () =>
      profiles.recordObservedProfile("Replacement"),
    )
    release()
    expect(await pending).toEqual({ cancelled: true })
    withDevice(device, () => {
      expect(profiles.LAST_SEEN.title).toBe("Replacement")
      expect(profiles.LAST_SEEN.isObserved).toBe(true)
    })
    if (boundary === "preflight")
      expect(hooks.play).not.toHaveBeenCalled()
  })
}
test("prevents all profile writers in a superseded operation from changing new evidence", async () => {
  let release!: () => void
  const pending = withDevice(device, async () => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    profiles.recordObservedProfile("Old")
    profiles.recordProfileClaim("Old claim")
    profiles.invalidateObservedProfile()
  })
  invalidateDeviceOperations()
  withDevice(device, () =>
    profiles.recordObservedProfile("Replacement"),
  )
  release()
  await pending
  withDevice(device, () => {
    expect(profiles.LAST_SEEN.title).toBe("Replacement")
    expect(profiles.LAST_SEEN.isObserved).toBe(true)
  })
})
