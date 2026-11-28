// A request QueuePilot TV makes from the Shield never reads as the Plex app's profile.
// Decision 2026-11-28-a-card-start-plays-in-queuepilot-tv-when-the-shield-has-it-and-plex-otherwise.
import {
  appendFileSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

const log = vi.hoisted(() => ({ path: "" }))
vi.mock("./env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./env.js")>()),
  SHIELD_IP: "192.0.2.30",
  get PMS_LOG_PATH() {
    return log.path
  },
}))

import {
  _resetLineRe,
  profileOfLine,
  waitForProfile,
} from "./profiles.js"

afterEach(() => _resetLineRe())

// The shape of a Plex Media Server DEBUG request line.
const line = (
  address: string,
  request: string,
  profile = "Older Kids",
): string =>
  `Nov 28, 2026 13:48:20.560 [140515155524408] DEBUG - Request: [${address}:44070 (Allowed Network (LAN))] ${request} (10 live) #42d2ea GZIP Signed-in Token (${profile})`

describe("profileOfLine", () => {
  test("reads the Plex app's request from the Shield", () => {
    expect(
      profileOfLine(
        line("192.0.2.30", "GET /hubs?count=12"),
      ),
    ).toBe("Older Kids")
  })
  test.each([
    [
      "an API read",
      "GET /library/metadata/7?queuepilot-client=tv",
    ],
    [
      "a timeline report, with the mark among other parameters",
      "GET /:/timeline?state=playing&queuepilot-client=tv&time=4",
    ],
    [
      "a media read",
      "GET /library/parts/9/1/file.mkv?queuepilot-client=tv",
    ],
    [
      "artwork, with the mark after the encoded nested address",
      "GET /photo/:/transcode?width=360&url=%2Flibrary%2Fmetadata%2F7%2Fthumb%3Ft%3D1&queuepilot-client=tv",
    ],
    [
      "a write",
      "PUT /library/parts/9?audioStreamID=2&queuepilot-client=tv",
    ],
  ])("skips QueuePilot TV's %s", (_name, request) => {
    expect(
      profileOfLine(line("192.0.2.30", request)),
    ).toBeUndefined()
  })
  test.each([
    ["a longer value", "GET /hubs?queuepilot-client=tvx"],
    [
      "the name without its value",
      "GET /hubs?queuepilot-client=plex",
    ],
    [
      "the words in a path",
      "GET /queuepilot-client=tv/hubs",
    ],
    [
      "the mark inside a nested address that is not encoded",
      "GET /photo/:/transcode?width=360&url=/library/metadata/7/thumb?queuepilot-client=tv",
    ],
    [
      "the mark inside a nested address that is encoded",
      "GET /photo/:/transcode?width=360&url=%2Flibrary%2Fmetadata%2F7%2Fthumb%3Fqueuepilot-client%3Dtv",
    ],
  ])("still reads %s as the Plex app", (_name, request) => {
    expect(profileOfLine(line("192.0.2.30", request))).toBe(
      "Older Kids",
    )
  })
  test("reads nothing from another address", () => {
    expect(
      profileOfLine(line("192.0.2.31", "GET /hubs")),
    ).toBeUndefined()
  })
})

describe("waitForProfile, with QueuePilot TV making requests on the same Shield", () => {
  test("skips the TV app's requests that arrive after the watch starts, and returns the Plex app's", async () => {
    log.path = join(
      mkdtempSync(join(tmpdir(), "qp-pms-")),
      "Plex Media Server.log",
    )
    writeFileSync(
      log.path,
      `${line("192.0.2.30", "GET /hubs", "Earlier")}\n`,
    )
    const watch = waitForProfile({
      timeout: 5,
      poll: 0.02,
      match: null,
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    // A cold-started QueuePilot TV reads metadata as Alice while Plex opens on Bob.
    appendFileSync(
      log.path,
      `${line("192.0.2.30", "GET /library/metadata/7?queuepilot-client=tv", "Alice")}\n`,
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    appendFileSync(
      log.path,
      `${line("192.0.2.30", "GET /hubs?count=12", "Bob")}\n`,
    )
    expect(await watch).toBe("Bob")
  })
})
