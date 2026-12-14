import { afterEach, expect, test, vi } from "vitest"

vi.mock("./mqttc.js", () => ({
  lastState: () => null,
  recordDeviceNowPlaying: vi.fn(),
}))
vi.mock("./playback.js", () => ({
  currentSession: vi.fn(),
}))

import { startDeviceNowPlaying } from "./deviceNowPlaying.js"
import type { Device } from "./types.js"

const device: Device = {
  id: "tv-two",
  name: "TV Two",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
  machineIdentifier: "tv-two-player",
}
afterEach(() => {
  vi.useRealTimers()
})
test("polls only the selected configured player, reports seconds, and stops cleanly", async () => {
  vi.useFakeTimers()
  let active: string | null = null
  const read = vi.fn(async () => ({
    ratingKey: "123",
    state: "paused",
    viewOffset: 12000,
    duration: 90000,
    title: "Test episode",
  }))
  const publish = vi.fn()
  const stop = startDeviceNowPlaying({
    targets: [device],
    active: () => active,
    read,
    publish,
  })
  await vi.advanceTimersByTimeAsync(1500)
  expect(read).not.toHaveBeenCalled()
  active = "tv-two"
  await vi.advanceTimersByTimeAsync(1500)
  expect(read).toHaveBeenCalledWith(device, {
    playQueueID: null,
    userUuid: null,
  })
  expect(publish).toHaveBeenLastCalledWith(
    "tv-two",
    expect.objectContaining({
      state: "paused",
      position: 12,
      duration: 90,
      deviceId: "tv-two",
    }),
  )
  stop()
  const calls = read.mock.calls.length
  await vi.advanceTimersByTimeAsync(10000)
  expect(read).toHaveBeenCalledTimes(calls)
})
test("discards a late reading after switching devices and does not turn read failures into idle", async () => {
  vi.useFakeTimers()
  let active: string | null = "tv-two"
  let resolve!: (v: null) => void
  const read = vi.fn(
    () =>
      new Promise<null>((resolveRead) => {
        resolve = resolveRead
      }),
  )
  const publish = vi.fn()
  const stop = startDeviceNowPlaying({
    targets: [device],
    active: () => active,
    read,
    publish,
  })
  active = "shield"
  resolve(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(publish).not.toHaveBeenCalled()
  stop()
  const fail = startDeviceNowPlaying({
    targets: [device],
    active: () => "tv-two",
    read: async () => {
      throw new Error("offline")
    },
    publish,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(publish).not.toHaveBeenCalled()
  fail()
})
test("passes the active queue and profile to source-aware session reads", async () => {
  vi.useFakeTimers()
  const playback = await import("./playback.js")
  vi.mocked(playback.currentSession).mockResolvedValue({
    ratingKey: "shared-episode",
    state: "playing",
    viewOffset: 1000,
  })
  const publish = vi.fn()
  const stop = startDeviceNowPlaying({
    targets: [device],
    active: () => "tv-two",
    context: () => ({
      playQueueID: 42,
      userUuid: "grace-profile",
    }),
    publish,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(playback.currentSession).toHaveBeenCalledWith(
    expect.objectContaining({
      device,
      playQueueID: 42,
      userUuid: "grace-profile",
      isThrowingOnError: true,
    }),
  )
  expect(publish).toHaveBeenCalledWith(
    "tv-two",
    expect.objectContaining({
      state: "playing",
      ratingKey: "shared-episode",
    }),
  )
  stop()
})
test("discards an observation from an earlier queue on the same device", async () => {
  vi.useFakeTimers()
  let queue = 42
  let resolve!: (v: null) => void
  const publish = vi.fn()
  const stop = startDeviceNowPlaying({
    targets: [device],
    active: () => "tv-two",
    context: () => ({
      playQueueID: queue,
      userUuid: "grace-profile",
    }),
    read: () =>
      new Promise<null>((resolveRead) => {
        resolve = resolveRead
      }),
    publish,
  })
  queue = 43
  resolve(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(publish).not.toHaveBeenCalled()
  stop()
})
test("does not observe a preparing sitting or reuse an older sitting’s delayed response", async () => {
  vi.useFakeTimers()
  let context = {
    playQueueID: 42,
    userUuid: "grace-profile",
    sittingId: 1,
    isPreparing: true,
  }
  let resolve!: (v: null) => void
  const read = vi.fn(
    () =>
      new Promise<null>((resolveRead) => {
        resolve = resolveRead
      }),
  )
  const publish = vi.fn()
  const stop = startDeviceNowPlaying({
    targets: [device],
    active: () => "tv-two",
    context: () => context,
    read,
    publish,
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(read).not.toHaveBeenCalled()
  context = { ...context, isPreparing: false }
  await vi.advanceTimersByTimeAsync(1500)
  expect(read).toHaveBeenCalledTimes(1)
  context = { ...context, sittingId: 2 }
  resolve(null)
  await vi.advanceTimersByTimeAsync(0)
  expect(publish).not.toHaveBeenCalled()
  stop()
})
