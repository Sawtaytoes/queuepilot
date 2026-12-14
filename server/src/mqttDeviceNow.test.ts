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
