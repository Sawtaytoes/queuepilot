import {
  type ExecFileException,
  execFile,
} from "node:child_process"
import { afterEach, expect, test, vi } from "vitest"

vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  ADB_ENABLED: true,
  ADB_TARGET: "192.0.2.30:5555",
  SHIELD_IP: "192.0.2.30",
}))
vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}))

import { run } from "./adbLegacy.js"

const TICKET = "6f1c2d3e-4b5a-4c6d-8e7f-0123456789ab"

type ExecCallback = (
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
) => void

/** Make the mocked execFile answer every call the way `answer` says, on a later tick. */
function answerWith(
  answer: () => {
    error?: ExecFileException | null
    stdout?: string
    stderr?: string
  },
): void {
  vi.mocked(execFile).mockImplementation(((
    ...args: unknown[]
  ) => {
    const done = args.at(-1) as ExecCallback
    const {
      error = null,
      stdout = "",
      stderr = "",
    } = answer()
    setImmediate(() => {
      done(error, stdout, stderr)
    })
    return undefined as never
  }) as unknown as typeof execFile)
}

const execOptions = (call: unknown[] | undefined) =>
  call?.[2] as { timeout?: number; maxBuffer?: number }

afterEach(() => {
  vi.restoreAllMocks()
})

test("a failed command's log hides a redacted argument in adb's own error output too", async () => {
  // A diagnostic adb wrapper, or the device's shell, echoes the command when it fails.
  answerWith(() => ({
    error: Object.assign(
      new Error(
        `Command failed: adb shell am start --es ticket ${TICKET}`,
      ),
      { code: 1, killed: false },
    ),
    stderr: `Error: am start --es ticket ${TICKET} failed`,
  }))
  const log = vi
    .spyOn(console, "log")
    .mockImplementation(() => {})
  expect(
    await run(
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

test("a fractional timeout reaches execFile as whole milliseconds", async () => {
  answerWith(() => ({}))
  // What the start's poll passes with 4,020 ms left: (deadline - now) / 1000.
  for (const [timeoutSec, timeout] of [
    [4.0199999, 4020],
    [4.02, 4020],
    [0.0001, 1],
  ] as const) {
    await run(["shell", "true"], timeoutSec)
    expect(
      execOptions(vi.mocked(execFile).mock.calls.at(-1)),
    ).toMatchObject({ timeout })
  }
})

test("a thrown error's message is redacted the same way", async () => {
  vi.mocked(execFile).mockImplementation(() => {
    throw new Error(`spawn failed for ${TICKET}`)
  })
  const log = vi
    .spyOn(console, "log")
    .mockImplementation(() => {})
  await run(["shell", TICKET], null, ["shell", "<ticket>"])
  expect(log.mock.calls.flat().join("\n")).not.toContain(
    TICKET,
  )
})

test("a timeout is logged as ETIMEDOUT without the command line execFile quotes", async () => {
  // execFile's own message quotes the whole command, secret included.
  answerWith(() => ({
    error: Object.assign(
      new Error(`Command failed: adb shell ${TICKET}`),
      {
        code: null,
        killed: true,
        signal: "SIGTERM" as const,
      },
    ),
  }))
  const log = vi
    .spyOn(console, "log")
    .mockImplementation(() => {})
  expect(
    await run(["shell", TICKET], 2, ["shell", "<ticket>"]),
  ).toBeNull()
  const written = log.mock.calls.flat().join("\n")
  expect(written).not.toContain(TICKET)
  expect(written).toContain("ETIMEDOUT")
  expect(
    execOptions(vi.mocked(execFile).mock.calls.at(-1)),
  ).toMatchObject({
    timeout: 2000,
    maxBuffer: 8 * 1024 * 1024,
  })
})

test("an exit code of zero resolves to stdout, and overflow or a missing binary to null", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  answerWith(() => ({ stdout: "device-output" }))
  expect(await run(["shell", "true"])).toBe("device-output")
  answerWith(() => ({
    error: Object.assign(
      new Error("stdout maxBuffer length exceeded"),
      {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      },
    ),
    stdout: "partial",
  }))
  expect(await run(["shell", "true"])).toBeNull()
  answerWith(() => ({
    error: Object.assign(new Error("spawn adb ENOENT"), {
      code: "ENOENT",
    }),
  }))
  expect(await run(["shell", "true"])).toBeNull()
})
