// Import this FIRST in a script that loads the server's modules in its own process.
//
// The server reads its file paths from the environment as it loads, and each one it is not given
// falls back to `/config`. On a development machine that folder can be real, and the YAML import
// leaves a copy of what it read in `store-imports/` beside `QUEUES_PATH`. A script that named only
// `SETS_PATH` therefore wrote test fixtures into a real `/config`. This gives every path a folder
// that is gone when the script ends. A script still sets the paths it cares about itself.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const scratch = mkdtempSync(
  path.join(tmpdir(), "queuepilot-e2e-"),
)

const files = {
  CACHE_PATH: "cache.sqlite",
  CONFIG_PATH: "config.yaml",
  GROUPS_PATH: "groups.yaml",
  HISTORY_PATH: "history.json",
  PENDING_PATH: "pending.yaml",
  PROVIDERS_PATH: "providers.yaml",
  PROVIDERS_SECRETS_PATH: "providers-secrets.yaml",
  QUEUES_PATH: "queues.yaml",
  SETS_PATH: "sets.yaml",
  STORE_PATH: "queuepilot.sqlite",
}

for (const [name, file] of Object.entries(files))
  process.env[name] ||= path.join(scratch, file)

process.on("exit", () =>
  rmSync(scratch, { force: true, recursive: true }),
)
