// The session cancel command as it arrives from the broker, and the state it leaves there.
import { beforeEach, expect, test, vi } from "vitest"

type Handler = (...args: unknown[]) => void
const ctl = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  published: [] as { topic: string; body: string }[],
  subscribed: [] as string[],
  outcome: "cancelled",
  cancels: [] as unknown[],
  tvStops: [] as unknown[],
}))
vi.mock("mqtt", () => ({
  connect: () => ({
    connected: true,
    on: (event: string, handler: Handler) => {
      ctl.handlers[event] = handler
    },
    subscribe: (topics: string[]) => {
      ctl.subscribed.push(...topics)
    },
    publish: (topic: string, body: string) => {
      ctl.published.push({ topic, body })
    },
    end: () => {},
  }),
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  MQTT_HOST: "broker.example",
}))
vi.mock("./devices.js", () => ({
  known: (id: string) =>
    id === "tv-two" ? { id: "tv-two" } : null,
  announceDevices: async () => {},
}))
vi.mock("./topupScheduler.js", () => ({
  startTopupScheduler: () => ({ stop: () => {} }),
}))
vi.mock("./session.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./session.js")
  >()),
  cancelPendingStart: (...args: unknown[]) => {
    ctl.cancels.push(args)
    return ctl.outcome
  },
}))
vi.mock("./tvAppStart.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./tvAppStart.js")
  >()),
  stopPendingStarts: (...args: unknown[]) => {
    ctl.tvStops.push(args)
  },
}))

import { start, stop } from "./mqttd.js"

const CANCEL = "queuepilot/cmd/session/cancel"
const send = (payload: unknown, isRetained = false) =>
  ctl.handlers.message?.(
    CANCEL,
    Buffer.from(JSON.stringify(payload)),
    { retain: isRetained },
  )

beforeEach(() => {
  stop()
  Object.assign(ctl, {
    handlers: {},
    published: [],
    subscribed: [],
    outcome: "cancelled",
    cancels: [],
    tvStops: [],
  })
  start()
  ctl.handlers.connect?.()
  return stop
})

test("a cancel names the player and the age, and stops a QueuePilot TV start too", () => {
  expect(ctl.subscribed).toContain(CANCEL)
  send({ target: "tv-two", older_than_seconds: 2 })
  expect(ctl.cancels).toEqual([
    [
      { id: "tv-two" },
      { isEveryStart: false, minAgeMs: 2000 },
    ],
  ])
  expect(ctl.tvStops).toEqual([
    [{ id: "tv-two" }, { isEveryStart: false }],
  ])
})

test("a cancel without a player stops every start", () => {
  send({})
  expect(ctl.cancels).toEqual([
    [null, { isEveryStart: true, minAgeMs: 0 }],
  ])
  expect(ctl.tvStops).toEqual([
    [null, { isEveryStart: true }],
  ])
})

test("a newer start keeps its QueuePilot TV start", () => {
  ctl.outcome = "newer"
  send({ target: "tv-two", older_than_seconds: 2 })
  expect(ctl.cancels).toHaveLength(1)
  expect(ctl.tvStops).toEqual([])
})

test("an unknown player and a retained message stop nothing", () => {
  send({ target: "tv-nine" })
  send({ target: "tv-two" }, true)
  expect(ctl.cancels).toEqual([])
  expect(ctl.tvStops).toEqual([])
})

test("the published state always carries `error`", () => {
  const state = ctl.published.find(
    ({ topic }) => topic === "queuepilot/state",
  )
  expect(JSON.parse(state?.body ?? "{}")).toMatchObject({
    error: null,
    boot: true,
  })
})
