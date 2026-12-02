// A successful handoff leaves a PENDING lead and spends no window
// (decision 2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched).
//
// `e2e/priority-lane-test.ts` case 10 proves the gate and the settle. This proves the other
// half: that the shipped `session.startSession()` calls them. Plex accepting a playQueue is not
// evidence that anybody watched a frame, so a Rank 1 film told `lead: once` must come out of a
// successful start with a `pending_lead` row naming what it handed off, and with NO
// `lead_cooldown` row. If the session went back to stamping at the handoff, the last check
// here fails while every other gate stays green.
//
// Offline: Plex is the synthetic replay corpus, there is no token and no network.
//
// Run:  server/node_modules/.bin/tsx e2e/pending-lead-session-test.ts   (repo root; non-zero on failure)
process.env.PLAYBACK_FSM = "true"
process.env.RESUME_ON_ADVANCE = "false" // no seek-watcher timer in a unit test
process.env.ADB_ENABLED = "false"

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  resetSession,
  stubSessionDeps,
  useFixtures,
} from "./stubs/session-harness.mjs"

stubSessionDeps()

// This run's own book of record, so no row from another run decides an assertion.
process.env.STORE_PATH = path.join(
  mkdtempSync(path.join(tmpdir(), "pending-lead-")),
  "queuepilot.sqlite",
)

// "Movie A (2001)" is unwatched in the corpus, so it resolves and leads.
useFixtures({
  sets: `sets:
  - id: ranked
    label: Ranked Queue
    source: queue
    kind: picks
    add_as: random
    sections: [1, 5]
`,
  queues: `ranked:
  - {title: "Movie A (2001)", placement: priority, lead: once}
`,
})

const session = await import("../server/src/session.js")
const promote = await import("../server/src/promote.js")
const { bookOfRecord } = await import(
  "../server/src/store/db/open.js"
)

const KEY = "title:Movie A (2001)"
let failed = 0
const ok = (
  name: string,
  isPassing: boolean,
  detail = "",
) => {
  console.log(
    `${isPassing ? "PASS" : "FAIL"} ${name}${!isPassing && detail ? `  -- ${detail}` : ""}`,
  )
  if (!isPassing) failed += 1
}

resetSession()
const before = Math.floor(Date.now() / 1000)
const result = (await session.startSession({
  set: "ranked",
  kind: "movie",
})) as { ok?: unknown }
const after = Math.floor(Date.now() / 1000)
ok(
  "the start succeeds",
  result.ok === true,
  JSON.stringify(result),
)

const pending = bookOfRecord()
  .prepare(
    "SELECT dispatched_at, item_keys FROM pending_lead WHERE set_id = ? AND entry_key = ?",
  )
  .get("ranked", KEY) as
  | { dispatched_at: number; item_keys: string }
  | undefined
ok(
  "the handoff leaves a pending lead for the entry that led",
  pending !== undefined,
)
ok(
  "and it names the item it handed off",
  (JSON.parse(pending?.item_keys ?? "[]") as string[])
    .length === 1,
  pending?.item_keys,
)
ok(
  "and it is dated at the dispatch",
  pending !== undefined &&
    pending.dispatched_at >= before &&
    pending.dispatched_at <= after,
  String(pending?.dispatched_at),
)
ok(
  "and the handoff spent NO window",
  (await promote.lastLedAt("ranked", KEY)) === null,
  String(await promote.lastLedAt("ranked", KEY)),
)

console.log(
  failed ? `\n${failed} FAILURE(S)` : "\nALL PASS",
)
process.exit(failed ? 1 : 0)
