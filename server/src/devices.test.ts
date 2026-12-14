import { beforeEach, expect, test, vi } from "vitest"

const secondary = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
  adbTarget: "192.0.2.31:5555",
}
vi.mock("./playbackTargets.js", () => ({
  configuredPlaybackTargets: () => [secondary],
}))
vi.mock("./playback.js", () => ({
  playerDevices: vi.fn(async () => []),
}))

import {
  _reset,
  announceDevices,
  known,
} from "./devices.js"
import { playerDevices } from "./playback.js"

beforeEach(() => {
  _reset()
  vi.mocked(playerDevices).mockReset().mockResolvedValue([])
})
test("announces configured clients without discovery and preserves the default", async () => {
  const pub = vi.fn()
  await announceDevices(pub)
  expect(known("tv-two")).toMatchObject(secondary)
  expect(known("shield")?.default).toBe(true)
  expect(known("missing")).toBeNull()
  expect(
    pub.mock.calls.filter(
      (call) => typeof call[1] === "object",
    ),
  ).toHaveLength(2)
})
test("deduplicates a discovered configured player by machine identity", async () => {
  vi.mocked(playerDevices).mockResolvedValue([
    {
      name: secondary.name,
      machineIdentifier: secondary.machineIdentifier,
      uri: secondary.uri,
    },
  ])
  const pub = vi.fn()
  await announceDevices(pub)
  expect(
    pub.mock.calls.filter(
      (call) => typeof call[1] === "object",
    ),
  ).toHaveLength(2)
  expect(known(secondary.machineIdentifier)).toBeNull()
})
