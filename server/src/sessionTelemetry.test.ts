import { expect, test, vi } from "vitest"
import { defined } from "./defined.js"
import type { NowPlaying } from "./types.js"

const ctl = vi.hoisted(() => ({
  listeners: [] as ((now: NowPlaying) => void)[],
  tokenEntered: false,
  release: null as ((token: string) => void) | null,
}))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  ADB_ENABLED: false,
}))
vi.mock("./mqttc.js", () => ({
  lastState: () => ({
    deviceId: "player-a",
    set: "queue-a",
    profile: "Ada",
  }),
  onNowPlaying: (fn: (now: NowPlaying) => void) => {
    ctl.listeners.push(fn)
  },
  offNowPlaying: vi.fn(),
}))
vi.mock("./engine/routing.js", () => ({
  loadSets: () => ({
    sets: {
      "queue-a": {
        id: "queue-a",
        source: "rotation",
        enabled: true,
      },
      "queue-b": {
        id: "queue-b",
        source: "rotation",
        enabled: true,
      },
    },
  }),
  bindingFor: () => ({}),
}))
vi.mock("./providers/index.js", () => ({
  providerFor: () => ({
    profileBinding: async () => ({}),
    profileToken: () => {
      ctl.tokenEntered = true
      return new Promise<string>((resolve) => {
        ctl.release = resolve
      })
    },
  }),
}))
vi.mock("./store/db/queueEntryHistory.js", () => ({
  savePosition: vi.fn(),
}))
vi.mock("./sets.js", async (original) => ({
  ...(await original<typeof import("./sets.js")>()),
  getSet: vi.fn(async () => ({
    id: "queue-b",
    power_off_when_done: true,
  })),
}))

import * as finished from "./finished.js"
import * as playback from "./playback.js"
import {
  advanceSession,
  SESSION,
  startSession,
} from "./session.js"
import * as history from "./store/db/queueEntryHistory.js"
import { topup } from "./topup.js"

test("does not let the old device finish or update history for a sitting held in token preparation", async () => {
  const playerA = {
    id: "player-a",
    name: "TV A",
    machineIdentifier: "player-a",
    uri: "http://192.0.2.31:32500",
    mode: "client",
    default: false,
  }
  Object.assign(SESSION, {
    device: playerA,
    set: "queue-a",
    profile: "Ada",
    isPreparing: false,
    queuedTotal: 1,
    target: 1,
    queue: [
      {
        ratingKey: "123",
        queueEntryKey: "entry-a",
        queueOwnHistory: true,
      },
    ],
  })
  const publish = vi.fn()
  finished.setFinishedPublisher(publish)
  finished.watchPlaybackEnd()
  const emit = (event: NowPlaying) =>
    ctl.listeners.forEach((fn) => {
      fn(event)
    })
  emit({
    deviceId: "player-a",
    state: "playing",
    ratingKey: "123",
    position: 10,
  })
  vi.mocked(history.savePosition).mockClear()
  const pending = startSession({
    set: "queue-b",
    target: {
      ...playerA,
      id: "player-b",
      name: "TV B",
      machineIdentifier: "player-b",
      uri: "http://192.0.2.32:32500",
    },
  })
  await vi.waitFor(() =>
    expect(ctl.tokenEntered).toBe(true),
  )
  expect(SESSION.device?.id).toBe("player-a")
  expect(SESSION.isPreparing).toBe(true)
  const play = vi.spyOn(playback, "playRatingKeys")
  const read = vi.spyOn(playback, "readPlayQueue")
  const cursor = SESSION.cursor
  expect(await advanceSession()).toEqual({
    error: "session is preparing",
  })
  expect(SESSION.cursor).toBe(cursor)
  expect(play).not.toHaveBeenCalled()
  expect((await topup()).reason).toBe(
    "session is preparing",
  )
  expect(read).not.toHaveBeenCalled()
  emit({ deviceId: "player-a", state: "idle" })
  emit({
    deviceId: "player-a",
    state: "playing",
    ratingKey: "123",
    position: 20,
  })
  await Promise.resolve()
  expect(publish).not.toHaveBeenCalled()
  expect(history.savePosition).not.toHaveBeenCalled()
  await startSession({ set: "missing" })
  defined(ctl.release)("fixture")
  expect(await pending).toEqual({ cancelled: true })
  expect(SESSION.isPreparing).toBe(false)
})
