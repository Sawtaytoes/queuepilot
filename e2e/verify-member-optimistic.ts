// OPTIMISTIC add/remove on a rule-based queue's member grid: the tile must land (and vanish)
// before the save finishes, it must STAY that way, and the server must end up agreeing.
//
// The defect this gates is a race. A member's tile carries its index in the stored array, and
// the grid re-reads the members whenever their count changes. A remove changes the count before
// its save has landed, so that re-read answered from the OLD file: the removed tile came back,
// every index moved back with it, and the next remove addressed the wrong slot. The check that
// saw it, "second remove kept the other member", failed 2 of 2 from 2026-08-02 on and nobody
// was told, because this suite needed a live Plex and ran in no workflow.
//
// So it now runs against a stub Plex, and it HOLDS every save for `SAVE_HOLD_MS`. The race is
// then lost on every run instead of on most of them.
//
// Every title on screen is fixture data (`stubs/plex-pool-members.mjs`).
//
// Run (after `pnpm --filter queuepilot-web run build`):
//   server/node_modules/.bin/tsx e2e/verify-member-optimistic.ts
import { promises as fs } from "node:fs"
import { chromium } from "./playwright.js"
import {
  ADDED_RK,
  SETS_YAML,
  startStubPlex,
} from "./stubs/plex-pool-members.mjs"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"

const PORT = parseInt(
  process.env.WEB_PORT_MEMBERS || "18785",
  10,
)
const PLEX_PORT = parseInt(
  process.env.STUB_PLEX_PORT_MEMBERS || "18786",
  10,
)
const BASE = `http://localhost:${PORT}`
const TMP = `/tmp/qp-member-optimistic-${process.pid}`
/** How long each save is held before it reaches the server. */
const SAVE_HOLD_MS = 1200
/** Long enough for the held save, the registry read and the members read behind it. */
const SETTLE_MS = SAVE_HOLD_MS * 2 + 1500

const FAILS: string[] = []
function ok(
  name: string,
  isPassing: boolean,
  detail: unknown = "",
): void {
  console.log(
    `${isPassing ? "PASS" : "FAIL"} ${name}${
      isPassing ? "" : `  -- ${JSON.stringify(detail)}`
    }`,
  )
  if (!isPassing) FAILS.push(name)
}

async function waitReady(
  url: string,
  ms = 30000,
): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline)
      throw new Error(`server not ready: ${url}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

/** The stored members' ratingKeys, in file order, read back off the server. */
const storedKeys = async (): Promise<string[]> => {
  const reg = (await (
    await fetch(`${BASE}/api/sets`)
  ).json()) as {
    sets: {
      id: string
      members?: (string | { ratingKey?: string })[]
    }[]
  }

  return (
    reg.sets.find((set) => set.id === "pool")?.members ?? []
  ).map((member) =>
    typeof member === "object"
      ? String(member.ratingKey)
      : String(member),
  )
}

const storeMembers = async (keys: string[]) => {
  const response = await fetch(`${BASE}/api/sets/pool`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ members: keys }),
  })
  if (!response.ok)
    throw new Error(`seeding failed: ${response.status}`)
}

await fs.mkdir(TMP, { recursive: true })
await fs.writeFile(`${TMP}/queues.yaml`, "{}\n")
await fs.writeFile(`${TMP}/sets.yaml`, SETS_YAML)

const plex = startStubPlex(PLEX_PORT)
await plex.ready

const srv = spawnServer({
  env: {
    ...process.env,
    ADB_ENABLED: "false",
    CACHE_PATH: `${TMP}/cache.sqlite`,
    HISTORY_PATH: `${TMP}/.history.json`,
    MQTT_HOST: "",
    PLEX_API_SERVER_URL: `http://127.0.0.1:${PLEX_PORT}`,
    PLEX_TOKEN: "stub",
    QUEUES_PATH: `${TMP}/queues.yaml`,
    SETS_PATH: `${TMP}/sets.yaml`,
    STORE_PATH: `${TMP}/store.sqlite`,
    WEB_PORT: String(PORT),
  },
  stdio: ["ignore", "inherit", "inherit"],
})

try {
  await waitReady(`${BASE}/api/sets`)
  await storeMembers(["701", "702"])

  const browser = await chromium.launch()
  const page = await browser.newPage({
    viewport: { width: 1400, height: 1200 },
  })
  const pageErrors: string[] = []
  page.on("pageerror", (error) =>
    pageErrors.push(String(error)),
  )
  await page.route("**/api/thumb/**", (route) =>
    route.fulfill({ body: "", status: 404 }),
  )

  let isSaveRefused = false
  let saveCount = 0
  await page.route("**/api/sets/pool", async (route) => {
    if (route.request().method() !== "PATCH")
      return route.continue()
    saveCount += 1
    await new Promise((resolve) =>
      setTimeout(resolve, SAVE_HOLD_MS),
    )
    if (isSaveRefused)
      return route.fulfill({
        contentType: "application/json",
        json: { error: "refused by the gate" },
        status: 500,
      })

    return route.continue()
  })

  /** The painted tiles' ratingKeys, in screen order. */
  const tiles = () =>
    page.$$eval("#chmembers li.tile", (nodes) =>
      nodes.map(
        (node) => node.getAttribute("data-key") ?? "",
      ),
    )
  const waitForTiles = (count: number) =>
    page.waitForFunction(
      (want) =>
        document.querySelectorAll("#chmembers li.tile")
          .length === want,
      count,
      { timeout: 15000 },
    )
  /**
   * Press the first tile's ✕ and answer the tiles painted right after. Programmatic on purpose: a real click waits for the hover lift to settle, which
   * would let the save this suite is racing finish first.
   */
  const removeFirst = async () => {
    await page.evaluate(() => {
      const button = document.querySelector<HTMLElement>(
        "#chmembers li.tile .remove",
      )
      if (!button)
        throw new Error("no remove control on a tile")
      button.click()
    })

    return tiles()
  }

  const open = async (count: number) => {
    await page.goto(`${BASE}/channels/pool`, {
      waitUntil: "domcontentloaded",
    })
    await waitForTiles(count)
    // The first paint and the load behind the live-update stream are both done.
    await page.waitForTimeout(1000)
  }

  await open(2)

  // --- ADD ---------------------------------------------------------------------- //
  await page.fill("#chmsearch", "amber")
  await page.waitForSelector("#chmresults.open li", {
    timeout: 15000,
  })
  await page.click("#chmresults li")
  await page.waitForTimeout(SAVE_HOLD_MS / 3)
  ok(
    "the added tile lands before its save, in title order",
    (await tiles()).join() === `${ADDED_RK},701,702`,
    await tiles(),
  )
  ok(
    "nothing has reached the server yet",
    (await storedKeys()).join() === "701,702",
    await storedKeys(),
  )
  await page.waitForTimeout(SETTLE_MS)
  ok(
    "add reached the server",
    (await storedKeys()).join() === `701,702,${ADDED_RK}`,
    await storedKeys(),
  )
  ok(
    "no duplicate tile after the grid re-reads",
    (await tiles()).join() === `${ADDED_RK},701,702`,
    await tiles(),
  )
  ok(
    "the added tile gets its next episode, which only the server knows",
    /E\d+/.test(
      await page
        .locator("#chmembers li.tile .next")
        .first()
        .innerText(),
    ),
  )

  // --- REMOVE ------------------------------------------------------------------- //
  // The first tile is the LAST stored slot, so the screen order and the file order disagree.
  ok(
    "the removed tile is gone before its save",
    (await removeFirst()).join() === "701,702",
    await tiles(),
  )
  await page.waitForTimeout(SAVE_HOLD_MS / 2)
  ok(
    "the removed tile stays gone while its save is on its way",
    (await tiles()).join() === "701,702",
    await tiles(),
  )
  await page.waitForTimeout(SETTLE_MS)
  ok(
    "the RIGHT member was removed on the server",
    (await storedKeys()).join() === "701,702",
    await storedKeys(),
  )
  ok(
    "the removed tile stays gone after its save",
    (await tiles()).join() === "701,702",
    await tiles(),
  )

  await removeFirst()
  await page.waitForTimeout(SETTLE_MS)
  ok(
    "second remove kept the other member",
    (await storedKeys()).join() === "702",
    await storedKeys(),
  )
  ok(
    "the survivor is the one still on screen",
    (await tiles()).join() === "702",
    await tiles(),
  )

  // --- TWO REMOVES INSIDE ONE SAVE ------------------------------------------------ //
  await storeMembers(["704", "702", "701"])
  await open(3)
  await removeFirst()
  await page.waitForTimeout(SAVE_HOLD_MS / 2)
  await removeFirst()
  // Past the first save and its read-back, while the second is still held.
  await page.waitForTimeout(SAVE_HOLD_MS)
  ok(
    "the first save's answer does not bring back the second removed tile",
    (await tiles()).join() === "704",
    await tiles(),
  )
  await page.waitForTimeout(SETTLE_MS)
  ok(
    "two quick removes delete those two members",
    (await storedKeys()).join() === "704",
    await storedKeys(),
  )
  ok(
    "and the screen agrees",
    (await tiles()).join() === "704",
    await tiles(),
  )

  // --- A REFUSED SAVE ------------------------------------------------------------- //
  await storeMembers(["701", "702"])
  await open(2)
  isSaveRefused = true
  await removeFirst()
  await page.waitForTimeout(SETTLE_MS)
  ok(
    "a refused remove puts the tile back",
    (await tiles()).join() === "701,702",
    await tiles(),
  )
  ok(
    "and says so",
    (await page.locator("body").innerText()).includes(
      "Save failed: refused by the gate",
    ),
  )

  ok(
    "every write was held by this suite",
    saveCount === 6,
    saveCount,
  )
  ok("no page errors", pageErrors.length === 0, pageErrors)
  await browser.close()
} finally {
  killServer(srv)
  await plex.close()
  await fs.rm(TMP, { recursive: true, force: true })
}

console.log(
  FAILS.length
    ? `\n${FAILS.length} FAILED: ${FAILS.join(", ")}`
    : "\nverify-member-optimistic: ALL PASS",
)
process.exit(FAILS.length ? 1 : 0)
