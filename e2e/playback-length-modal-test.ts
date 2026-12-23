// PLAYBACK LENGTH IN THE SET & RULES MODALS — browser regression test (no Plex needed).
//
// Two interlocking bugs caused seasonal and random Picks queues to persist `length: 1`:
//
//   1. `SetModal` initialized Playback length to `1` and held `defaultValue={editing?.length_default ?? 1}`,
//      so creating a new Picks queue (starts as `priority`) and switching Type to `random`
//      — or editing a `priority` queue and switching Type to `random` — kept `playbackLength`
//      at `1` and posted `length: 1` on Save, which the server stored as an override against
//      random's default of 12. `DynModal` had the symmetric gap when switching `rewatch` <-> `progress`.
//   2. `sets.updateSet()` omitted `add_as` from `defaultFor(...)`, so any unrelated save on a
//      `kind: picks, add_as: priority` queue compared `1` against `12` and stamped `length: 1`
//      onto disk.
//
// This harness drives the real modals in Chromium against synthetic fixtures and verifies both
// the API readback and the mirrored YAML on disk.
//
// Usage: `PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers server/node_modules/.bin/tsx
//         e2e/playback-length-modal-test.ts`
import { promises as fs } from "node:fs"

import { currentValue, pickValue } from "./pick.js"
import { chromium } from "./playwright.js"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"
import { testWindow } from "./testWindow.js"

const PORT = parseInt(process.env.WEB_PORT || "19341", 10)
const BASE = `http://localhost:${PORT}`

const QUEUES = "/tmp/qp-length-modal.queues.yaml"
const SETS = "/tmp/qp-length-modal.sets.yaml"
const STORE = "/tmp/qp-length-modal.sqlite"
const HISTORY = "/tmp/qp-length-modal.history.json"

const FIXTURE_SETS = `global:
  excluded_sections: []

sets:
  - id: priority_q
    label: Priority Queue
    kind: picks
    add_as: priority
    source: queue
    sections: [1]
  - id: infinite_q
    label: Infinite Pool
    kind: picks
    add_as: random
    source: queue
    sections: [1]
    length: infinite
  - id: rewatch_pool
    label: Rewatch Pool
    kind: rules
    source: rotation
    behavior: rewatch
    sections: [1]
    item_sections: [1]
    allowed_ratings: [G]
    movie_ratings: [G]
    blocklist: []
    plex_user: Bob
    account_id: 11111111
    user_uuid: "1111111111111111"
    watch_count_accounts: [11111111]
`

const waitReady = async (url: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      /* server starting */
    }
    if (Date.now() > end)
      throw new Error(`not ready: ${url}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

interface RegistryEntry {
  id: string
  label: string
  add_as?: string
  behavior?: string
  length: number | "infinite" | null
  length_default: number
}

const fetchSets = async (): Promise<RegistryEntry[]> => {
  const res = await fetch(`${BASE}/api/sets`)
  if (!res.ok)
    throw new Error(`GET /api/sets -> ${res.status}`)
  const body = (await res.json()) as {
    sets: RegistryEntry[]
  }
  return body.sets
}

const yamlBlockFor = async (
  id: string,
): Promise<string> => {
  const text = await fs.readFile(SETS, "utf8")
  const after = text.split(`\n- id: ${id}\n`)[1]
  if (after === undefined)
    throw new Error(`set ${id} not found in ${SETS}`)
  return after.split("\n- id:")[0] ?? ""
}

for (const file of [
  QUEUES,
  SETS,
  STORE,
  `${STORE}-shm`,
  `${STORE}-wal`,
  HISTORY,
  `${QUEUES}.lock`,
  `${SETS}.lock`,
]) {
  await fs.rm(file, { recursive: true, force: true })
}
await fs.writeFile(QUEUES, "{}\n")
await fs.writeFile(SETS, FIXTURE_SETS)

const srv = spawnServer({
  env: {
    ...process.env,
    HISTORY_PATH: HISTORY,
    MQTT_HOST: "",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    QUEUES_PATH: QUEUES,
    ROTATION_LENGTH: "12",
    SETS_PATH: SETS,
    STORE_PATH: STORE,
    WEB_PORT: String(PORT),
  },
  stdio: ["ignore", "ignore", "inherit"],
})

let failed = 0
const check = (
  name: string,
  isOk: boolean,
  detail = "",
) => {
  console.log(
    `  ${isOk ? "ok  " : "FAIL"} ${name}${isOk ? "" : ` — ${detail}`}`,
  )
  if (!isOk) failed += 1
}

try {
  await waitReady(`${BASE}/api/sets`)

  const browser = await chromium.launch()
  const page = await browser.newPage(testWindow.page)

  try {
    // 1. Create a new Picks queue, switch Type to random, verify Playback length moves to 12
    //    and saving does not persist `length: 1`.
    await page.goto(`${BASE}/overview`, {
      waitUntil: "networkidle",
    })
    await page.waitForSelector("#playnewqueue")
    await page.click("#playnewqueue")
    await page.waitForSelector("#setmodal[data-open]")

    check(
      "new picks queue starts at priority default length 1",
      (await currentValue(
        page,
        '[data-testid="set-length"]',
      )) === "1",
    )

    await page.fill("#set-label", "Autumn Specials")
    await pickValue(
      page,
      '[data-testid="set-kind"]',
      "random",
    )

    const newRandomSelected = await currentValue(
      page,
      '[data-testid="set-length"]',
    )
    check(
      "switching new picks queue to random moves Playback length to 12",
      newRandomSelected === "12",
      `got ${String(newRandomSelected)}`,
    )

    await page.click("#set-save")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })

    const afterCreate = await fetchSets()
    const created = afterCreate.find(
      (set) => set.id === "autumn_specials",
    )
    check(
      "created random picks queue stores no explicit length override",
      created?.add_as === "random" &&
        created.length === null &&
        created.length_default === 12,
      JSON.stringify(created),
    )
    const createdYaml = await yamlBlockFor(
      "autumn_specials",
    )
    check(
      "created random picks queue writes no length line to YAML",
      !/length:/.test(createdYaml),
      createdYaml,
    )

    // 2. Rename an existing priority picks queue without touching Playback length: must stay sparse.
    await page.goto(`${BASE}/q/priority_q`, {
      waitUntil: "networkidle",
    })
    await page.waitForSelector("#qconfigure")
    await page.click("#qconfigure")
    await page.waitForSelector("#setmodal[data-open]")

    await page.fill("#set-label", "Priority Queue Renamed")
    await page.click("#set-save")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })

    const afterRename = await fetchSets()
    const renamed = afterRename.find(
      (set) => set.id === "priority_q",
    )
    check(
      "renaming priority picks queue keeps length null",
      renamed?.length === null &&
        renamed.length_default === 1,
      JSON.stringify(renamed),
    )
    const renamedYaml = await yamlBlockFor("priority_q")
    check(
      "renaming priority picks queue writes no length: 1 to YAML",
      !/length:/.test(renamedYaml),
      renamedYaml,
    )

    // 3. Edit that priority picks queue and switch Type to random: must move to default 12, not stamp 1.
    await page.click("#qconfigure")
    await page.waitForSelector("#setmodal[data-open]")
    await pickValue(
      page,
      '[data-testid="set-kind"]',
      "random",
    )

    const switchedSelected = await currentValue(
      page,
      '[data-testid="set-length"]',
    )
    check(
      "switching existing priority queue to random moves Playback length to 12",
      switchedSelected === "12",
      `got ${String(switchedSelected)}`,
    )

    await page.click("#set-save")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })

    const afterSwitch = await fetchSets()
    const switched = afterSwitch.find(
      (set) => set.id === "priority_q",
    )
    check(
      "switched queue reads back random with length null and default 12",
      switched?.add_as === "random" &&
        switched.length === null &&
        switched.length_default === 12,
      JSON.stringify(switched),
    )
    const switchedYaml = await yamlBlockFor("priority_q")
    check(
      "switched queue writes no length line to YAML",
      !/length:/.test(switchedYaml),
      switchedYaml,
    )

    // 4. Switching Type on a queue with explicit `length: infinite` preserves `infinite`.
    await page.goto(`${BASE}/q/infinite_q`, {
      waitUntil: "networkidle",
    })
    await page.waitForSelector("#qconfigure")
    await page.click("#qconfigure")
    await page.waitForSelector("#setmodal[data-open]")
    await pickValue(
      page,
      '[data-testid="set-kind"]',
      "priority",
    )

    const infiniteSelected = await currentValue(
      page,
      '[data-testid="set-length"]',
    )
    check(
      "switching Type preserves explicit infinite override",
      infiniteSelected === "infinite",
      `got ${String(infiniteSelected)}`,
    )

    await page.click("#set-save")
    await page.waitForSelector("#setmodal[data-open]", {
      state: "detached",
    })

    const afterInfinite = await fetchSets()
    const infiniteSet = afterInfinite.find(
      (set) => set.id === "infinite_q",
    )
    check(
      "explicit infinite override survives Type switch save",
      infiniteSet?.add_as === "priority" &&
        infiniteSet.length === "infinite",
      JSON.stringify(infiniteSet),
    )

    // 5. Rules modal: switching a rewatch pool to progress moves default length 1 -> 12 without stamping 1.
    await page.goto(`${BASE}/channels/rewatch_pool`, {
      waitUntil: "networkidle",
    })
    await page.waitForSelector("#chconfigure")
    await page.click("#chconfigure")
    await page.waitForSelector("#dynmodal[data-open]")

    check(
      "rewatch rules pool opens with Playback length 1",
      (await currentValue(
        page,
        '[data-testid="dyn-length"]',
      )) === "1",
    )

    await pickValue(
      page,
      '[data-testid="dyn-behavior"]',
      "progress",
    )

    const progressSelected = await currentValue(
      page,
      '[data-testid="dyn-length"]',
    )
    check(
      "switching rewatch pool to progress moves Playback length to 12",
      progressSelected === "12",
      `got ${String(progressSelected)}`,
    )

    await page.click("#dyn-save")
    await page.waitForSelector("#dynmodal[data-open]", {
      state: "detached",
    })

    const afterDyn = await fetchSets()
    const dynSet = afterDyn.find(
      (set) => set.id === "rewatch_pool",
    )
    check(
      "switched rules pool reads back progress with length null and default 12",
      dynSet?.behavior === "progress" &&
        dynSet.length === null &&
        dynSet.length_default === 12,
      JSON.stringify(dynSet),
    )
    const dynYaml = await yamlBlockFor("rewatch_pool")
    check(
      "switched rules pool writes no length: 1 to YAML",
      !/length:/.test(dynYaml),
      dynYaml,
    )
  } finally {
    await browser.close()
  }
} finally {
  await killServer(srv)
  for (const file of [
    QUEUES,
    SETS,
    STORE,
    `${STORE}-shm`,
    `${STORE}-wal`,
    HISTORY,
    `${QUEUES}.lock`,
    `${SETS}.lock`,
  ]) {
    await fs.rm(file, { recursive: true, force: true })
  }
}

console.log(
  failed
    ? `\n${failed} FAILED`
    : "\nplayback-length-modal-test: ok",
)
process.exit(failed ? 1 : 0)
