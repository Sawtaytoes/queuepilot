import { expect, test, vi } from "vitest"
import { defined } from "./defined.js"

const ctl = vi.hoisted(() => ({
  hold: false,
  release: null as ((text: string) => void) | null,
}))
const queue = {
  MediaContainer: {
    playQueueID: 77,
    size: 1,
    playQueueSelectedItemOffset: 0,
    Metadata: [{ ratingKey: "123" }],
  },
}
vi.mock("undici", async (original) => ({
  ...(await original<typeof import("undici")>()),
  request: vi.fn(
    async (url: string, options: { method: string }) => ({
      statusCode: 200,
      body: {
        text: async () => {
          if (options.method === "POST")
            return JSON.stringify({
              MediaContainer: { playQueueID: 77, size: 1 },
            })
          if (url.includes("/playQueues/")) {
            if (ctl.hold) {
              ctl.hold = false
              return new Promise<string>((resolve) => {
                ctl.release = resolve
              })
            }
            return JSON.stringify(queue)
          }
          return JSON.stringify({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: "123",
                  viewOffset: 1000,
                  Player: {
                    machineIdentifier: "tv-two-player",
                    title: "TV Two",
                  },
                },
              ],
            },
          })
        },
      },
    }),
  ),
}))
vi.mock("./adb.js", () => ({
  tvAppPlayerCommand: () => null,
  usesModernPlayback: () => true,
  modernPlayerCommand: vi.fn(() => ({ ok: true })),
  playModernQueue: vi.fn(async () => ({ ok: true })),
}))

import * as adb from "./adb.js"
import { invalidateDeviceOperations } from "./deviceScope.js"
import * as playback from "./playback.js"

test("issues no stop or launch when a replacement sitting arrives during a seek read", async () => {
  await playback.createPlayQueue(["123"], {
    token: "fixture",
    host: "http://192.0.2.10:32400",
    machineIdentifier: "fixture-server",
  })
  ctl.hold = true
  const pending = playback.seekTo(12000, {
    device: {
      id: "tv-two",
      name: "TV Two",
      machineIdentifier: "tv-two-player",
      uri: "http://192.0.2.31:32500",
      mode: "client",
      default: false,
    },
    playQueueID: 77,
  })
  await vi.waitFor(() => expect(ctl.release).not.toBeNull())
  invalidateDeviceOperations()
  defined(ctl.release)(JSON.stringify(queue))
  expect((await pending).seeked).toBe(false)
  expect(adb.modernPlayerCommand).not.toHaveBeenCalled()
  expect(adb.playModernQueue).not.toHaveBeenCalled()
})
