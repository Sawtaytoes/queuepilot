// The waits and the Cast handoff of a start end when it is cancelled.
import { beforeEach, expect, test, vi } from "vitest"

const ctl = vi.hoisted(() => ({
  isCancelled: false,
  sessionReads: 0,
  published: 0,
  onConnect: null as (() => void) | null,
}))
vi.mock("./config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.js")>()),
  PLEX_TOKEN: "owner-token",
  PLEX_URL: "http://192.0.2.10:32400",
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  MQTT_HOST: "broker.example",
}))
vi.mock("mqtt", () => ({
  connect: () => ({
    on: (event: string, handler: () => void) => {
      if (event === "connect") ctl.onConnect = handler
    },
    publish: (
      _topic: string,
      _body: string,
      _options: unknown,
      done: () => void,
    ) => {
      ctl.published += 1
      done()
    },
    end: () => {},
  }),
}))
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  request: async () => {
    ctl.sessionReads += 1
    return {
      statusCode: 200,
      body: {
        text: async () =>
          JSON.stringify({ MediaContainer: {} }),
      },
    }
  },
}))

import { withCancellation } from "./deviceScope.js"
import { castPlay, verifyAccount } from "./playback.js"

const device = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client" as const,
  default: false,
}
const asStart = <T>(work: () => T): T =>
  withCancellation(() => ctl.isCancelled, work)

const brokerConnects = (): void => ctl.onConnect?.()

beforeEach(() => {
  Object.assign(ctl, {
    isCancelled: false,
    sessionReads: 0,
    published: 0,
    onConnect: null,
  })
})

test("the wait for a Plex session ends when the start is cancelled", async () => {
  const startedAt = Date.now()
  const pending = asStart(() =>
    verifyAccount(1, {
      device,
      timeoutMs: 20_000,
      pollMs: 100,
    }),
  )
  await vi.waitFor(() =>
    expect(ctl.sessionReads).toBeGreaterThan(0),
  )
  ctl.isCancelled = true
  expect(await pending).toMatchObject({
    hasSession: false,
    isMismatch: false,
  })
  expect(Date.now() - startedAt).toBeLessThan(2_000)
})

test("the wait reads the sessions once each poll, not without a pause", async () => {
  await asStart(() =>
    verifyAccount(1, {
      device,
      timeoutMs: 250,
      pollMs: 100,
    }),
  )
  expect(ctl.sessionReads).toBeGreaterThan(1)
  expect(ctl.sessionReads).toBeLessThan(6)
})

test("a Cast start cancelled while the broker connects publishes nothing", async () => {
  for (const isCancelled of [false, true]) {
    ctl.isCancelled = false
    ctl.published = 0
    ctl.onConnect = null
    const pending = asStart(() => castPlay(["5"]))
    await vi.waitFor(() =>
      expect(ctl.onConnect).not.toBeNull(),
    )
    ctl.isCancelled = isCancelled
    brokerConnects()
    expect((await pending).played).toBe(!isCancelled)
    expect(ctl.published).toBe(isCancelled ? 0 : 1)
  }
})
