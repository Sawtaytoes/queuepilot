// A legacy picker walk that a newer scan cancels while a dump runs sends no press after it.
//
// A dump used to stop the whole server, so nothing could cancel the walk in the middle of one.
// Now that adb is asynchronous, a newer scan's cancel can land during any dump, and the walk
// must check it before the next D-pad or CENTER press.
import { execFile } from "node:child_process"
import { beforeEach, expect, test, vi } from "vitest"

vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  SHIELD_IP: "192.0.2.30",
  ADB_PROFILE_ORDER: [["Alice"], ["Bob"]],
  ADB_PICKER_WAIT_SECONDS: 5,
}))
vi.mock("node:child_process", () => ({ execFile: vi.fn() }))

import {
  ensurePlexOpen,
  switchTo,
  TITLE_ID,
} from "./adbLegacy.js"
import { withCancellation } from "./deviceScope.js"

const PICKER =
  "  mCurrentFocus=Window{a1 u0 com.plexapp.android/.PickUserActivity}"
const HOME =
  "  mCurrentFocus=Window{a1 u0 com.plexapp.android/.HomeActivityTV}"
const tile = (name: string): string =>
  `<hierarchy><node resource-id="${TITLE_ID}" selected="true" text="${name}"/></hierarchy>`

let dumps = 0
let keys: string[] = []
let isCancelled = false
const cancel = { isSet: () => isCancelled }

/** Answer like a Shield on the picker: RIGHT moves to Bob, and CENTER closes the picker. */
function shield(cancelOnDump: number): void {
  let selected = "Alice"
  let focus = PICKER
  vi.mocked(execFile).mockImplementation(((
    ...args: unknown[]
  ) => {
    const argv = args[1] as string[]
    const done = args.at(-1) as (
      error: null,
      stdout: string,
      stderr: string,
    ) => void
    const line = argv.join(" ")
    let out = ""
    if (argv[0] === "connect") out = "connected"
    else if (line.endsWith("get-state")) out = "device"
    else if (line.includes("mCurrentFocus")) out = focus
    else if (line.includes("uiautomator dump")) {
      dumps += 1
      // The newer scan arrives while this dump runs.
      if (dumps === cancelOnDump) isCancelled = true
      out = tile(selected)
    } else if (line.includes("input keyevent")) {
      keys.push(argv.slice(5).join(" "))
      if (line.includes("DPAD_RIGHT")) selected = "Bob"
      if (line.includes("DPAD_CENTER")) focus = HOME
    }
    setImmediate(() => {
      done(null, out, "")
    })
    return undefined as never
  }) as unknown as typeof execFile)
}

beforeEach(() => {
  dumps = 0
  keys = []
  isCancelled = false
  vi.spyOn(console, "log").mockImplementation(() => {})
})

test("an uncancelled walk presses RIGHT, then commits", async () => {
  shield(0)
  expect(await switchTo("Bob", cancel)).toEqual([
    true,
    "selected 'Bob' on the picker",
  ])
  expect(keys).toEqual([
    "KEYCODE_DPAD_RIGHT",
    "KEYCODE_DPAD_CENTER",
  ])
})

test.each([
  // The dump that finds the picker: nothing is pressed.
  [1, []],
  // The re-guard dump just before the D-pad press: nothing is pressed.
  [2, []],
  // The read-back after the press, which shows the target: CENTER is not pressed.
  [3, ["KEYCODE_DPAD_RIGHT"]],
])(
  "a cancel during dump %i sends no later press",
  async (cancelOnDump, sent) => {
    shield(cancelOnDump)
    expect(await switchTo("Bob", cancel)).toEqual([
      false,
      "cancelled by a newer scan",
    ])
    expect(keys).toEqual(sent)
  },
)

test("the wait for Plex to open ends when the start is cancelled", async () => {
  let isLaunched = false
  vi.mocked(execFile).mockImplementation(((
    ...args: unknown[]
  ) => {
    const line = (args[1] as string[]).join(" ")
    const done = args.at(-1) as (
      error: null,
      stdout: string,
      stderr: string,
    ) => void
    let out = ""
    if (line.startsWith("connect")) out = "connected"
    else if (line.endsWith("get-state")) out = "device"
    else if (line.includes("mCurrentFocus"))
      out =
        "  mCurrentFocus=Window{a1 u0 com.example.launcher/.Home}"
    else if (line.includes("mWakefulness"))
      out = "mWakefulness=Awake"
    if (line.includes("plex://")) {
      isLaunched = true
      isCancelled = true
    }
    setImmediate(() => {
      done(null, out, "")
    })
    return undefined as never
  }) as unknown as typeof execFile)
  const startedAt = Date.now()
  expect(
    await withCancellation(
      () => isCancelled,
      () => ensurePlexOpen(10),
    ),
  ).toBe(false)
  expect(isLaunched).toBe(true)
  expect(Date.now() - startedAt).toBeLessThan(4_000)
})
