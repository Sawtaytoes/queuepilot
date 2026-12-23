// Run browser scripts in all four test windows, one after another, and say which window failed.
// CI runs the windows as four parallel jobs instead (`windows` in `.github/workflows/ci.yml`).
//
//   server/node_modules/.bin/tsx e2e/four-windows.ts tile-lane-test shelf-remove-test
//
// A script's full output is printed only when it fails.
import { spawnSync } from "node:child_process"
import path from "node:path"

import { createViewportProjects } from "@charcuterie/playwright-config"

import {
  REPO_ROOT,
  TSX_BIN,
} from "./stubs/server-process.mjs"

const scripts = process.argv
  .slice(2)
  .map((name) => path.basename(name, ".ts"))

if (!scripts.length) {
  console.error(
    "usage: four-windows.ts <script> [<script> …]",
  )
  process.exit(2)
}

// From the factory, not from `testWindow.ts`: that file checks `E2E_WINDOW` when it loads, and
// this script sets the name for each run itself.
const windowNames = createViewportProjects().map(
  ({ metadata }) => String(metadata?.viewport),
)

let failed = 0

for (const script of scripts)
  for (const name of windowNames) {
    const startedAt = Date.now()
    const { error, signal, status, stderr, stdout } =
      spawnSync(
        TSX_BIN,
        [path.join(REPO_ROOT, "e2e", `${script}.ts`)],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: { ...process.env, E2E_WINDOW: name },
          maxBuffer: 64 * 1024 * 1024,
        },
      )
    const seconds = Math.round(
      (Date.now() - startedAt) / 1000,
    )

    console.log(
      `${status === 0 ? "PASS" : "FAIL"} ${script} in ${name} (${seconds} s)`,
    )

    if (status !== 0) {
      failed += 1
      console.log(`${stdout ?? ""}${stderr ?? ""}`)
      if (error) console.log(error.message)
      if (signal) console.log(`stopped by ${signal}`)
    }
  }

process.exit(failed ? 1 : 0)
