import { beforeEach, expect, test, vi } from "vitest"
import { defined } from "./defined.js"

type Handler = (topic: string, buf: Buffer) => void
const broker = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
}))
vi.mock("mqtt", () => ({
  connect: () => ({
    on: (name: string, fn: Handler) =>
      broker.handlers.set(name, fn),
    subscribe: vi.fn(),
    connected: true,
  }),
}))
vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  MQTT_HOST: "broker.example.test",
}))

import { T_NOW_PLAYING, T_STATE } from "./env.js"
import * as mqttc from "./mqttc.js"

const message = (topic: string, value: unknown): void => {
  defined(broker.handlers.get("message"))(
    topic,
    Buffer.from(JSON.stringify(value)),
  )
}
beforeEach(() => {
  message(T_STATE, { deviceId: null })
})
// First: this is the only test that sees the module before any player has an observation.
test("tells when Plex starts on a player, also one not selected or first seen before anyone listened", () => {
  const began = vi.fn()
  const plex = (state: string) =>
    message(T_NOW_PLAYING, { state })
  // The retained message lands while the server still boots.
  plex("idle")
  mqttc.onPlexStart(began)
  plex("playing")
  expect(began.mock.calls).toEqual([["shield"]])
  plex("buffering")
  plex("playing")
  expect(began).toHaveBeenCalledTimes(1)
  // Plex stops on the default player while another one is selected.
  message(T_STATE, { deviceId: "tv-two" })
  plex("idle")
  message(T_STATE, { deviceId: null })
  plex("playing")
  expect(began).toHaveBeenCalledTimes(2)
  // Nothing says what this player did before, so a first "playing" is no change.
  mqttc.recordDeviceNowPlaying("tv-two", {
    state: "playing",
  })
  expect(began).toHaveBeenCalledTimes(2)
  mqttc.recordDeviceNowPlaying("tv-two", null)
  mqttc.recordDeviceNowPlaying("tv-two", {
    state: "playing",
  })
  expect(began).toHaveBeenLastCalledWith("tv-two")
})
test("keeps the legacy default feed out of a secondary sitting and restores it on selection", () => {
  message(T_NOW_PLAYING, {
    state: "playing",
    ratingKey: "default-episode",
  })
  expect(mqttc.lastNowPlaying()?.ratingKey).toBe(
    "default-episode",
  )
  message(T_STATE, { deviceId: "tv-two" })
  expect(mqttc.lastNowPlaying()).toBeNull()
  const listener = vi.fn()
  mqttc.onNowPlaying(listener)
  mqttc.recordDeviceNowPlaying("tv-two", {
    state: "playing",
    ratingKey: "tv-two-episode",
  })
  expect(mqttc.lastNowPlaying()?.deviceId).toBe("tv-two")
  listener.mockClear()
  message(T_NOW_PLAYING, { state: "idle" })
  expect(listener).not.toHaveBeenCalled()
  expect(mqttc.lastNowPlaying()?.ratingKey).toBe(
    "tv-two-episode",
  )
  message(T_STATE, { deviceId: null })
  expect(mqttc.lastNowPlaying()).toBeNull()
  message(T_STATE, { deviceId: "tv-two" })
  expect(mqttc.lastNowPlaying()).toBeNull()
  expect(listener).not.toHaveBeenCalled()
  mqttc.recordDeviceNowPlaying("tv-two", {
    state: "playing",
    ratingKey: "new-tv-two-episode",
  })
  expect(listener).toHaveBeenCalledTimes(1)
  mqttc.offNowPlaying(listener)
})
