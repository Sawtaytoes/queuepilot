// What a cancelled start still does in the driver: nothing the player or the state topic sees.
import { beforeEach, expect, test, vi } from "vitest"

const ctl = vi.hoisted(() => ({
  cancelAt: "",
  isCancelled: false,
  calls: [] as string[],
}))
const step = vi.hoisted(
  () =>
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      ctl.calls.push(name)
      if (ctl.cancelAt === name) ctl.isCancelled = true
      return value
    },
)
vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  PLAYBACK_MODE: "client",
}))
vi.mock("./playback.js", () => ({
  currentAccount: step("account", { accountId: null }),
  verifyAccount: step("audit", {}),
  playRatingKeys: step("play", { played: true }),
  companionReady: step("probe", true),
}))
vi.mock("./adb.js", () => ({
  profileScreen: step("screen", {
    onboarding: false,
    picker: false,
  }),
  switchTo: step("switch", [true, "selected"]),
  foregroundActivity: step(
    "foreground",
    "com.plexapp.android/.Home",
  ),
  ensurePlexOpen: step("open", true),
  usesModernPlayback: step("modern", false),
  tvAppPlayerCommand: () => null,
  sameProfile: (left: string, right: string) =>
    left === right,
}))
vi.mock("./store/db/gatedPush.js", () => ({
  recordPush: vi.fn(),
}))

import {
  driveToPlaying,
  setPublishState,
} from "./driver.js"

const awaiting: unknown[] = []
const drive = () =>
  driveToPlaying({
    ratingKeys: ["123"],
    requiredProfile: "Older Kids",
    accountId: 1,
    cancel: { isSet: () => ctl.isCancelled },
    device: {
      id: "tv-two",
      name: "TV Two",
      machineIdentifier: "tv-two-player",
      uri: "http://192.0.2.31:32500",
      mode: "client",
      default: false,
    },
  })

beforeEach(() => {
  Object.assign(ctl, {
    cancelAt: "",
    isCancelled: false,
    calls: [],
  })
  awaiting.length = 0
  setPublishState((extra) => awaiting.push(extra))
  vi.spyOn(console, "log").mockImplementation(() => {})
})

test("a start that nobody cancels waits for its profile, then plays", async () => {
  await drive()
  expect(awaiting).toEqual([
    { awaiting: "profile:Older Kids" },
  ])
  expect(ctl.calls).toContain("probe")
  expect(ctl.calls).toContain("play")
})

test("a cancel while the screen is read publishes no wait and presses nothing", async () => {
  ctl.cancelAt = "screen"
  expect(await drive()).toEqual({ cancelled: true })
  expect(awaiting).toEqual([])
  expect(ctl.calls).not.toContain("switch")
})

test.each(["foreground", "modern"])(
  "a cancel during the %s check before play neither probes the player nor plays",
  async (cancelAt) => {
    ctl.cancelAt = cancelAt
    expect(await drive()).toEqual({ cancelled: true })
    expect(ctl.calls).not.toContain("probe")
    expect(ctl.calls).not.toContain("play")
  },
)

test("a cancel during the player probe does not play", async () => {
  ctl.cancelAt = "probe"
  expect(await drive()).toEqual({ cancelled: true })
  expect(ctl.calls).not.toContain("play")
})
