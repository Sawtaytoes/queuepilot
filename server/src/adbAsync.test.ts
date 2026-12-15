// adb runs as a real child process here: a stub `adb` shell script that logs when each command
// starts and ends. These prove the two things the move off `spawnSync` must hold:
//
// * a slow adb call (a ~2 s `uiautomator dump`) no longer stalls the server — timers and HTTP
//   requests are answered while it runs;
// * one device's commands still run one at a time, in the order they were asked for, and an
//   operation's guard read and the press it guards are never split by another request.
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

const ctl = vi.hoisted(() => ({ bin: "adb" }))
vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  SHIELD_IP: "192.0.2.30",
  PLAYBACK_MODE: "client",
  get ADB_BIN() {
    return ctl.bin
  },
}))

import * as adb from "./adb.js"
import * as legacy from "./adbLegacy.js"
import { pauseAdbLock, withAdbLock } from "./adbLock.js"
import {
  invalidateDeviceOperations,
  withDevice,
} from "./deviceScope.js"
import type { Device } from "./types.js"

// `-s <target> shell <command>`, or `connect <target>`. A command naming "slow" takes two
// seconds, as a uiautomator dump does on the TV; everything else 50 ms.
const STUB = `#!/bin/sh
echo "start $*" >> "$QP_ADB_STUB_LOG"
case "$*" in
  *slow*) sleep 2 ;;
  *) sleep 0.05 ;;
esac
case "$*" in
  connect*) out="connected" ;;
  *get-state*) out="device" ;;
  *mCurrentFocus*) out="  mCurrentFocus=Window{a1 u0 com.plexapp.android/tv.plex.app.MainActivity}" ;;
  *media_session*) out="Media button session is com.plexapp.android/player" ;;
  *) out="ok" ;;
esac
echo "end $*" >> "$QP_ADB_STUB_LOG"
echo "$out"
`

const second: Device = {
  id: "tv-two",
  name: "TV Two",
  machineIdentifier: "tv-two-player",
  uri: "http://192.0.2.31:32500",
  mode: "client",
  default: false,
  adbTarget: "192.0.2.31:5555",
}

const directory = mkdtempSync(
  join(tmpdir(), "qp-adb-stub-"),
)
let logPath = ""
let logCount = 0
const previousLog = process.env.QP_ADB_STUB_LOG

beforeAll(() => {
  ctl.bin = join(directory, "adb")
  writeFileSync(ctl.bin, STUB)
  chmodSync(ctl.bin, 0o755)
})
afterAll(() => {
  rmSync(directory, { recursive: true })
  if (previousLog == null)
    delete process.env.QP_ADB_STUB_LOG
  else process.env.QP_ADB_STUB_LOG = previousLog
})
beforeEach(() => {
  // A fresh log per test; adb inherits the server's environment, so the stub finds it.
  logCount += 1
  logPath = join(directory, `log-${logCount}.txt`)
  process.env.QP_ADB_STUB_LOG = logPath
})

/** The stub's log, one `start …` / `end …` line per event, without the `-s <target>`. */
function log(): string[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) =>
      line.replace(/^(start|end) -s \S+ shell /, "$1 "),
    )
}

/** Every command's start is followed directly by its own end: no two ever overlapped. */
function expectNoOverlap(lines: string[]): void {
  for (let index = 0; index < lines.length; index += 2) {
    const start = lines[index] ?? ""
    expect(start.startsWith("start ")).toBe(true)
    expect(lines[index + 1]).toBe(
      start.replace(/^start /, "end "),
    )
  }
}

describe("adb runs without blocking the server", () => {
  test("a timer and an HTTP request are answered while a 2-second adb call runs", async () => {
    const server = createServer((_request, response) => {
      response.end("pong")
    })
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    try {
      const { port } = server.address() as AddressInfo
      const startedAt = Date.now()
      let adbDoneAt = 0
      const call = legacy
        .run(["shell", "slow-uiautomator-dump"])
        .then((output) => {
          adbDoneAt = Date.now()
          return output
        })
      const timerAt = await new Promise<number>(
        (resolve) => {
          setTimeout(() => {
            resolve(Date.now())
          }, 50)
        },
      )
      const body = await (
        await fetch(`http://127.0.0.1:${port}/`)
      ).text()
      const httpAt = Date.now()
      expect(body).toBe("pong")
      // Both were answered while adb was still running.
      expect(adbDoneAt).toBe(0)
      expect(await call).toBe("ok\n")
      expect(timerAt).toBeLessThan(adbDoneAt)
      expect(httpAt).toBeLessThan(adbDoneAt)
      expect(adbDoneAt - startedAt).toBeGreaterThanOrEqual(
        1900,
      )
    } finally {
      server.close()
    }
  })

  test("the timeout still kills a command that runs too long, and it resolves to null", async () => {
    const written: string[] = []
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        written.push(args.join(" "))
      })
    try {
      const startedAt = Date.now()
      expect(
        await legacy.run(["shell", "slow-hang"], 0.3),
      ).toBeNull()
      expect(Date.now() - startedAt).toBeLessThan(1500)
      expect(written.join("\n")).toContain("ETIMEDOUT")
    } finally {
      spy.mockRestore()
    }
  })

  test("another device's commands do not wait behind a slow one", async () => {
    const slow = withDevice(second, () =>
      legacy.run(["shell", "slow-dump-on-tv-two"]),
    )
    const startedAt = Date.now()
    expect(await legacy.run(["shell", "getprop"])).toBe(
      "ok\n",
    )
    expect(Date.now() - startedAt).toBeLessThan(1500)
    expect(await slow).toBe("ok\n")
  })
})

describe("one device's adb commands keep their order", () => {
  test("concurrent commands run one at a time, first asked first run", async () => {
    await Promise.all([
      legacy.run(["shell", "one"]),
      legacy.run(["shell", "two"]),
      legacy.run(["shell", "three"]),
    ])
    const lines = log()
    expectNoOverlap(lines)
    expect(lines).toEqual([
      "start one",
      "end one",
      "start two",
      "end two",
      "start three",
      "end three",
    ])
  })

  test("a key press asked for mid-operation waits until the guarded press it would split has gone", async () => {
    // The pause command's media-session read, foreground read, and key event are one guard and
    // its press. A HOME press and a play command arrive while it runs.
    const pause = adb.modernPlayerCommand("pause")
    const home = legacy.press("KEYCODE_HOME")
    const play = adb.modernPlayerCommand("play")
    expect((await pause).ok).toBe(true)
    expect(await home).toBe(true)
    expect((await play).ok).toBe(true)
    const lines = log()
    expectNoOverlap(lines)
    const starts = lines.filter((line) =>
      line.startsWith("start "),
    )
    const pauseKey = starts.indexOf(
      "start input keyevent KEYCODE_MEDIA_PAUSE",
    )
    const homeKey = starts.indexOf(
      "start input keyevent KEYCODE_HOME",
    )
    const playKey = starts.indexOf(
      "start input keyevent KEYCODE_MEDIA_PLAY",
    )
    expect(pauseKey).toBeGreaterThan(0)
    expect(homeKey).toBe(pauseKey + 1)
    expect(playKey).toBeGreaterThan(homeKey + 1)
    // Nothing of the play command ran before HOME, and nothing else ran inside the pause.
    expect(
      starts
        .slice(0, pauseKey)
        .every((line) => !line.includes("KEYCODE")),
    ).toBe(true)
  })

  test("an operation's sleep lets other work in, as the synchronous code did, and its commands still never overlap", async () => {
    const guarded = withAdbLock(async () => {
      await legacy.run(["shell", "a-guard"])
      await pauseAdbLock(300)
      await legacy.run(["shell", "a-press"])
    })
    // Asked for while A holds the lock: B runs in A's sleep, not after A's whole operation.
    const waiting = legacy.run(["shell", "b-press"])
    await Promise.all([guarded, waiting])
    expect(log()).toEqual([
      "start a-guard",
      "end a-guard",
      "start b-press",
      "end b-press",
      "start a-press",
      "end a-press",
    ])
  })

  test("a command whose operation was replaced while it queued is never sent", async () => {
    const holder = withAdbLock(async () => {
      await legacy.run(["shell", "slow-holder"])
    })
    // A new operation in its own device scope, replaced before the holder lets it run.
    const replaced = withDevice(
      null,
      () => legacy.run(["shell", "replaced-press"]),
      true,
    )
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100)
    })
    invalidateDeviceOperations()
    expect(await replaced).toBeNull()
    await holder
    expect(log()).toEqual([
      "start slow-holder",
      "end slow-holder",
    ])
  })
})
