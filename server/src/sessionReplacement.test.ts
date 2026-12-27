import { expect, test, vi } from "vitest"
import { defined } from "./defined.js"

const ctl = vi.hoisted(() => ({
  resolve: null as ((binding: object) => void) | null,
  entered: false,
}))
vi.mock("./mqttc.js", () => ({
  lastState: () => null,
  onNowPlaying: vi.fn(),
  offNowPlaying: vi.fn(),
}))
vi.mock("./engine/routing.js", () => ({
  loadSets: () => ({
    sets: {
      sample: {
        id: "sample",
        source: "rotation",
        enabled: true,
      },
    },
  }),
  bindingFor: () => ({}),
}))
vi.mock("./providers/index.js", () => ({
  providerFor: () => ({
    profileBinding: () => {
      ctl.entered = true
      return new Promise<object>((resolve) => {
        ctl.resolve = resolve
      })
    },
  }),
}))

import {
  cancelPendingStart,
  SESSION,
  startSession,
} from "./session.js"

test("does not let a replaced profile lookup overwrite the active device or sitting", async () => {
  const active = {
    id: "active",
    name: "Active TV",
    machineIdentifier: "active-player",
    uri: "http://192.0.2.32:32500",
    mode: "client",
    default: false,
  }
  SESSION.device = active
  const pending = startSession({
    set: "sample",
    target: { ...active, id: "old" },
  })
  await vi.waitFor(() => expect(ctl.entered).toBe(true))
  expect(await startSession({ set: "missing" })).toEqual({
    error: "disabled",
  })
  const replacementDevice = SESSION.device
  defined(ctl.resolve)({})
  expect(await pending).toEqual({ cancelled: true })
  expect(SESSION.device).toBe(replacementDevice)
})

test("a cancel stops a queue start while its profile is looked up", async () => {
  ctl.entered = false
  const target = {
    id: "tv-two",
    name: "TV Two",
    machineIdentifier: "tv-two-player",
    uri: "http://192.0.2.31:32500",
    mode: "client",
    default: false,
  }
  const pending = startSession({ set: "sample", target })
  await vi.waitFor(() => expect(ctl.entered).toBe(true))
  expect(cancelPendingStart(target)).toBe("cancelled")
  defined(ctl.resolve)({})
  expect(await pending).toEqual({ cancelled: true })
  expect(SESSION.isPreparing).toBe(false)
})
