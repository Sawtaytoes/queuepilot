// Run browser scripts in all four test windows, one after another, and say which window failed.
// CI runs the windows as four parallel jobs instead (`windows` in `.github/workflows/ci.yml`).
//
//   server/node_modules/.bin/tsx e2e/four-windows.ts tile-lane-test shelf-remove-test
//
// A script's full output is printed only when it fails.
import { spawnSync } from "node:child_process"
import path from "node:path"

import {
  REPO_ROOT,
  TSX_BIN,
} from "./stubs/server-process.mjs"
import { windowNames } from "./testWindow.js"

const scripts = process.argv
  .slice(2)
  .map((name) => path.basename(name, ".ts"))

if (!scripts.length) {
  console.error(
    "usage: four-windows.ts <script> [<script> …]",
  )
  process.exit(2)
}

let failed = 0

for (const script of scripts)
  for (const name of windowNames) {
    const startedAt = Date.now()
    const { status, stderr, stdout } = spawnSync(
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
      console.log(stdout + stderr)
    }
  }

process.exit(failed ? 1 : 0)
