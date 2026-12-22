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
// So it now runs against a stub Plex, and it HOLDS every save until the suite lets it go. The
// race is then lost on every run instead of on most of them.
//
// Every title on screen is fixture data (`stubs/plex-pool-members.mjs`).
//
// Run (after `pnpm --filter queuepilot-web run build`):
//   server/node_modules/.bin/tsx e2e/verify-member-optimistic.ts
import { promises as fs } from "node:fs"
import { pickValue } from "./pick.js"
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
/**
 * Long enough for everything a save sets off to reach the screen: the live-update event (sent
 * 300 ms after a write), the registry read, and the members read behind it.
 */
const SETTLE_MS = 1500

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

let browser: Awaited<
  ReturnType<typeof chromium.launch>
> | null = null

try {
  await waitReady(`${BASE}/api/sets`)
  await storeMembers(["701", "702"])

  browser = await chromium.launch()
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
  /** One entry for each save that waits here, oldest first. */
  const held: (() => void)[] = []
  await page.route("**/api/sets/pool", async (route) => {
    if (route.request().method() !== "PATCH")
      return route.continue()
    saveCount += 1
    await new Promise<void>((resolve) => {
      held.push(resolve)
    })
    if (isSaveRefused)
      return route.fulfill({
        contentType: "application/json",
        json: { error: "refused by the gate" },
        status: 500,
      })

    return route.continue()
  })

  /** Wait for a save to arrive here, and for a wrong re-read behind it to reach the screen. */
  const waitForHeldSave = async () => {
    const deadline = Date.now() + 15000
    while (!held.length) {
      if (Date.now() > deadline)
        throw new Error("no save arrived")
      await page.waitForTimeout(20)
    }
    await page.waitForTimeout(500)
  }
  /** Let the oldest held save reach the server, and wait until the screen has followed. */
  const releaseSave = async () => {
    await waitForHeldSave()
    held.shift()?.()
    await page.waitForTimeout(SETTLE_MS)
  }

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
   * Press the first tile's ✕ and answer the tiles painted right after. Programmatic on
   * purpose: a real click waits for the hover lift to settle, and two quick removes must not.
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
  await waitForHeldSave()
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
  await releaseSave()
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
  await waitForHeldSave()
  ok(
    "the removed tile stays gone while its save is on its way",
    (await tiles()).join() === "701,702",
    await tiles(),
  )
  await releaseSave()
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
  await releaseSave()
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
  await waitForHeldSave()
  await removeFirst()
  await releaseSave()
  ok(
    "the first save's answer does not bring back the second removed tile",
    (await tiles()).join() === "704",
    await tiles(),
  )
  await releaseSave()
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

  // --- THE ONLY MEMBER, REPLACED ---------------------------------------------------- //
  // The first save leaves the queue empty, and the live update says so while the second one
  // is still held.
  await storeMembers(["701"])
  await open(1)
  await removeFirst()
  await waitForHeldSave()
  await page.fill("#chmsearch", "amber")
  await page.waitForSelector("#chmresults.open li", {
    timeout: 15000,
  })
  await page.click("#chmresults li")
  await waitForTiles(1)
  await releaseSave()
  ok(
    "an empty answer to the first save does not wipe the tile added after it",
    (await tiles()).join() === ADDED_RK,
    await tiles(),
  )
  await releaseSave()
  ok(
    "the replacement reached the server",
    (await storedKeys()).join() === ADDED_RK &&
      (await tiles()).join() === ADDED_RK,
    [await storedKeys(), await tiles()],
  )

  // --- LEAVE THE PAGE AND COME BACK DURING A SAVE ------------------------------------- //
  const leaveAndReturn = async () => {
    await page.evaluate(() =>
      document
        .querySelector<HTMLElement>('a[href="/queues"]')
        ?.click(),
    )
    await page.waitForSelector("#chmembers", {
      state: "detached",
    })
    await page.goBack()
    await page.waitForSelector("#chmembers", {
      state: "attached",
    })
    await page.waitForTimeout(700)
  }

  await storeMembers(["701", "702"])
  await open(2)
  await removeFirst()
  await waitForHeldSave()
  await leaveAndReturn()
  ok(
    "a view opened during a save shows the edit, not the old list",
    (await tiles()).join() === "702",
    await tiles(),
  )
  await releaseSave()
  ok(
    "and still does after the save",
    (await tiles()).join() === "702",
    await tiles(),
  )

  await storeMembers(["701", "702", "704"])
  await open(3)
  await removeFirst()
  await waitForHeldSave()
  await leaveAndReturn()
  await removeFirst()
  await page.waitForTimeout(500)
  ok(
    "a save from the new view waits behind the old view's save",
    held.length === 1,
    held.length,
  )
  await releaseSave()
  await releaseSave()
  ok(
    "and both edits reached the server",
    (await storedKeys()).join() === "704" &&
      (await tiles()).join() === "704",
    [await storedKeys(), await tiles()],
  )

  // --- STRAIGHT TO ANOTHER QUEUE AND BACK DURING A SAVE --------------------------------- //
  await storeMembers(["701", "702"])
  await open(2)
  await removeFirst()
  await waitForHeldSave()
  await page.evaluate(() => {
    history.pushState(null, "", "/channels/other")
    dispatchEvent(new PopStateEvent("popstate"))
  })
  await page.waitForSelector(
    '#chmembers li.tile[data-key="704"]',
    { timeout: 15000 },
  )
  await page.goBack()
  await page.waitForTimeout(700)
  ok(
    "the queue with the save shows its own tiles, not the other queue's",
    (await tiles()).join() === "702",
    await tiles(),
  )
  await releaseSave()
  ok(
    "and its own edit reached the server",
    (await storedKeys()).join() === "702",
    await storedKeys(),
  )

  // --- A REFUSED SAVE ------------------------------------------------------------- //
  await storeMembers(["701", "702"])
  await open(2)
  isSaveRefused = true
  await removeFirst()
  await releaseSave()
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

  await pickValue(
    page,
    page
      .getByRole("button", {
        name: /^Weight for Copper Kettle Club/,
      })
      .first(),
    "2",
  )
  await releaseSave()
  ok(
    "a refused weight does not end on “Saved”",
    (await page.locator("#status").innerText()).includes(
      "Save failed: refused by the gate",
    ),
    await page.locator("#status").innerText(),
  )

  ok(
    "every write was held by this suite",
    saveCount === 13,
    saveCount,
  )
  ok("no page errors", pageErrors.length === 0, pageErrors)
} finally {
  await browser?.close()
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
