import { spawnSync } from "node:child_process"
import { afterEach, expect, test, vi } from "vitest"

vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  SHIELD_IP: "192.0.2.30",
}))
vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(),
}))

import { run } from "./adbLegacy.js"

const TICKET = "6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab"

afterEach(() => {
  vi.restoreAllMocks()
})

test("a failed command's log hides a redacted argument in adb's own error output too", () => {
  // A diagnostic adb wrapper, or the device's shell, echoes the command when it fails.
  vi.mocked(spawnSync).mockReturnValue({
    status: 1,
    stdout: "",
    stderr: `Error: am start --es ticket ${TICKET} failed`,
    pid: 1,
    output: [],
    signal: null,
  })
  const log = vi
    .spyOn(console, "log")
    .mockImplementation(() => {})
  expect(
    run(
      ["shell", "am", "start", "--es", "ticket", TICKET],
      null,
      [
        "shell",
        "am",
        "start",
        "--es",
        "ticket",
        "<ticket>",
      ],
    ),
  ).toBeNull()
  const written = log.mock.calls.flat().join("\n")
  expect(written).not.toContain(TICKET)
  expect(written).toContain("<ticket>")
  expect(written).toContain(
    "rc=1 Error: am start --es ticket <redacted> failed",
  )
})

test("a fractional timeout reaches spawnSync as whole milliseconds", () => {
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: "",
    stderr: "",
    pid: 1,
    output: [],
    signal: null,
  })
  // What the start's poll passes with 4,020 ms left: (deadline - now) / 1000.
  for (const [timeoutSec, timeout] of [
    [4.0199999, 4020],
    [4.02, 4020],
    [0.0001, 1],
  ] as const) {
    run(["shell", "true"], timeoutSec)
    expect(
      vi.mocked(spawnSync).mock.calls.at(-1)?.[2],
    ).toMatchObject({ timeout })
  }
})

test("a thrown error's message is redacted the same way", () => {
  vi.mocked(spawnSync).mockImplementation(() => {
    throw new Error(`spawn failed for ${TICKET}`)
  })
  const log = vi
    .spyOn(console, "log")
    .mockImplementation(() => {})
  run(["shell", TICKET], null, ["shell", "<ticket>"])
  expect(log.mock.calls.flat().join("\n")).not.toContain(
    TICKET,
  )
})
