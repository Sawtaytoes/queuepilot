// D2 parity gate: prove server/src/engine/routing.js reads a pool's BINDING and its sections
// exactly like the retired queue_builder/config.py did. The expectations are the RECORDED
// output of that Python oracle, frozen in e2e/fixtures/golden/routing.json when Python was
// deleted (2026-08-12) — the same two commands it used to shell out to per run:
//   * `python -m queue_builder.cli route <kind> <title>`  → binding_for (and the set it chose)
//   * `python -m queue_builder.cli sections`              → set_sections + rewatch_sections
// over e2e/fixtures/routing.sets.yaml. Exit non-zero on any mismatch.
//
// The golden's `route` lines also record which set a `set: auto` start chose. That choice is
// retired (decision 2026-12-22-a-start-names-its-queue-and-set-auto-is-refused), so the set is
// an INPUT here: given that set and that profile, the binding must still be the recorded one.
//
// The golden is a CONTRACT, not a snapshot to refresh: if this gate fails, Node changed
// behaviour — fix Node, don't re-record. Run locally: server/node_modules/.bin/tsx e2e/binding-parity.ts
import "./scratchConfig.js"

import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { defined } from "../server/src/defined.js"

const REPO = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
)
const FIXTURE = path.join(
  REPO,
  "e2e",
  "fixtures",
  "routing.sets.yaml",
)
const GOLDEN = JSON.parse(
  readFileSync(
    path.join(
      REPO,
      "e2e",
      "fixtures",
      "golden",
      "routing.json",
    ),
    "utf8",
  ),
)

// env.js reads process.env at module-eval, so set this BEFORE importing the port (dynamic
// import evaluates after this assignment; a static import would hoist above it).
process.env.SETS_PATH = FIXTURE
const routing = await import(
  "../server/src/engine/routing.js"
)

// Nullable only for a MISSING/unparseable sets.yaml, and `sets[sid]` only for an id that
// `reg.order` does not carry — neither is reachable for a committed fixture iterated by its
// own order list, so each `!` fails exactly where the original did.
const reg = defined(routing.loadSets(FIXTURE))

let failures = 0
const fail = (msg: string): void => {
  failures += 1
  console.log(`  ✗ ${msg}`)
}

// --- the binding a set resolves to under a profile (binding_for) ----------------------------
//   route[cartoons × 'Younger Kids'] -> set 'shows' (via channel_for), binding plex_user='Younger Kids' account_id=11110001
//   route[cartoons × 'Guest'] -> NO MAPPING (would error, as today)
console.log(
  "=== binding parity (Node engine vs the recorded queue_builder.cli route oracle) ===",
)
let compared = 0
for (const [input, line] of Object.entries(
  GOLDEN.routes as Record<string, string>,
)) {
  if (/-> NO MAPPING/.test(line)) continue
  const match = line.match(
    /-> set '([^']*)' \(via \w+\), binding plex_user=(.+) account_id=(.+)$/,
  )
  if (!match)
    throw new Error(`unparseable route line: ${line}`)
  const sid = defined(match[1])
  const title = defined(input.split("|")[1])
  const want = `plex_user=${match[2]} account_id=${match[3]}`
  const binding = routing.bindingFor(
    defined(reg.sets[sid]),
    title,
  )
  // Spelled like Python's f-string: `None`, or a quoted name.
  const got = `plex_user=${
    binding.plex_user == null
      ? "None"
      : `'${binding.plex_user}'`
  } account_id=${binding.account_id ?? "None"}`
  compared += 1
  if (got === want)
    console.log(`  ✓ ${sid} × ${title} → ${got}`)
  else
    fail(
      `${sid} × ${title}\n      golden: ${want}\n      node:   ${got}`,
    )
}
// A golden this loop cannot read would otherwise pass by comparing nothing.
if (compared === 0) fail("the golden holds no binding")

// --- section pools (set_sections + rewatch_sections) for EVERY set --------------------------
console.log(
  "=== section parity (Node engine vs the recorded queue_builder.cli sections oracle) ===",
)
const pySections = GOLDEN.sections
for (const sid of reg.order) {
  const cfg = defined(reg.sets[sid])
  const wantSet = pySections[sid].set_sections
  const wantRe = pySections[sid].rewatch_sections
  const gotSet = routing.setSections(cfg)
  const gotRe = routing.rewatchSections(cfg)
  const isSetMatch =
    JSON.stringify(wantSet) === JSON.stringify(gotSet)
  const isRewatchMatch =
    JSON.stringify(wantRe) === JSON.stringify(gotRe)
  if (isSetMatch && isRewatchMatch) {
    console.log(
      `  ✓ ${sid}: set=${JSON.stringify(gotSet)} rewatch=${JSON.stringify(gotRe)}`,
    )
  } else {
    if (!isSetMatch)
      fail(
        `${sid} set_sections — golden ${JSON.stringify(wantSet)} vs node ${JSON.stringify(gotSet)}`,
      )
    if (!isRewatchMatch)
      fail(
        `${sid} rewatch_sections — golden ${JSON.stringify(wantRe)} vs node ${JSON.stringify(gotRe)}`,
      )
  }
}
// Guard: the two engines must even see the SAME set of ids (a parse divergence would else hide).
const pyIds = Object.keys(pySections)
if (JSON.stringify(pyIds) !== JSON.stringify(reg.order)) {
  fail(
    `set id/order mismatch — golden ${JSON.stringify(pyIds)} vs node ${JSON.stringify(reg.order)}`,
  )
}

// --- the flags the fixture's decoys carry ---------------------------------------------------- //
// The oracle's choice of a set used to prove these were read. It is retired, so they are named.
const flags = (sid: string) => {
  const cfg = defined(reg.sets[sid])

  if (cfg.source !== "rotation") return "not a rotation"

  return JSON.stringify([
    cfg.enabled !== false,
    cfg.has_explicit_profiles,
    cfg.superseded_by ?? null,
  ])
}
for (const [sid, want] of Object.entries({
  disabled_ch: [false, true, null],
  old_shows: [true, true, "shows"],
  shows: [true, true, null],
  unmigrated: [true, false, null],
  younger: [true, false, "shows"],
}))
  if (flags(sid) !== JSON.stringify(want))
    fail(
      `${sid} flags — want ${JSON.stringify(want)}, node ${flags(sid)}`,
    )

console.log(
  failures
    ? `\nFAILED: ${failures} mismatch(es)`
    : "\nOK: Node routing matches the recorded Python oracle",
)
process.exit(failures ? 1 : 0)
