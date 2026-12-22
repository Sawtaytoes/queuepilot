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
import { chromium, type Route } from "./playwright.js"
import {
  ADDED_RK,
  SETS_YAML,
  startStubPlex,
} from "./stubs/plex-pool-members.mjs"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"
import { testWindow } from "./testWindow.js"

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
 * How long the page must ask for nothing before it counts as settled. A live-update event goes
 * out 300 ms after a write, so a read it starts is still inside this.
 */
const QUIET_MS = 900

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

/** Wait for something that must happen, and say what it was when it does not. */
async function waitUntil(
  what: string,
  isTrue: () => boolean,
  ms = 20000,
): Promise<void> {
  const deadline = Date.now() + ms
  while (!isTrue()) {
    if (Date.now() > deadline)
      throw new Error(`timed out: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The stored members' ratingKeys, in file order, read back off the server. */
const storedKeys = async (
  setId = "pool",
): Promise<string[]> => {
  const reg = (await (
    await fetch(`${BASE}/api/sets`)
  ).json()) as {
    sets: {
      id: string
      members?: (string | { ratingKey?: string })[]
    }[]
  }

  return (
    reg.sets.find((set) => set.id === setId)?.members ?? []
  ).map((member) =>
    typeof member === "object"
      ? String(member.ratingKey)
      : String(member),
  )
}

const storeMembers = async (
  keys: string[],
  setId = "pool",
) => {
  const response = await fetch(
    `${BASE}/api/sets/${setId}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ members: keys }),
    },
  )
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
  const page = await browser.newPage(testWindow.page)
  const pageErrors: string[] = []
  page.on("pageerror", (error) =>
    pageErrors.push(String(error)),
  )
  await page.route("**/api/thumb/**", (route) =>
    route.fulfill({ body: "", status: 404 }),
  )

  let isSaveRefused = false
  let isOffline = false
  let saveCount = 0
  /** What the page is still waiting to hear about the queues, and when that last changed. */
  let reading = 0
  let answeredSaves = 0
  let membersReads = 0
  let changedAt = Date.now()
  const isRead = (request: {
    method: () => string
    url: () => string
  }) =>
    request.method() === "GET" &&
    request.url().includes("/api/sets")
  page.on("request", (request) => {
    changedAt = Date.now()
    if (isRead(request)) reading += 1
  })
  for (const done of [
    "requestfinished",
    "requestfailed",
  ] as const)
    page.on(done, (request) => {
      changedAt = Date.now()
      if (isRead(request)) reading -= 1
      if (request.method() === "PATCH") answeredSaves += 1
      if (request.url().includes("/members"))
        membersReads += 1
    })
  /** Wait until every read has been answered and no new one starts, however slow they are. */
  const waitForQuiet = () =>
    waitUntil(
      "the page stops reading",
      () =>
        reading === 0 && Date.now() - changedAt >= QUIET_MS,
      30000,
    )

  /** When set, the members read of the first queue goes through this. */
  let onMembersRead:
    | ((route: Route) => Promise<void>)
    | null = null
  await page.route(
    "**/api/sets/pool/members*",
    async (route) =>
      onMembersRead
        ? onMembersRead(route)
        : route.continue(),
  )
  /** One entry for each save that waits here, oldest first. */
  const held: (() => void)[] = []
  await page.route("**/api/sets/pool", async (route) => {
    if (route.request().method() !== "PATCH")
      return route.continue()
    saveCount += 1
    await new Promise<void>((resolve) => {
      held.push(resolve)
    })
    if (isOffline) return route.abort()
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
    await waitUntil("a save arrives", () => held.length > 0)
    await page.waitForTimeout(500)
  }
  /**
   * Let the oldest held save reach the server, and wait until the screen has followed. The last
   * save of a queue is always followed by a read of its members.
   */
  const releaseSave = async ({ isLast = true } = {}) => {
    await waitForHeldSave()
    const saves = answeredSaves
    // Counted before the release: a quick answer can bring the read with it.
    const reads = membersReads
    held.shift()?.()
    await waitUntil(
      "the released save is answered",
      () => answeredSaves > saves,
    )
    if (isLast)
      await waitUntil(
        "the members are read after the save",
        () => membersReads > reads,
      )
    await waitForQuiet()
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

  const addAmber = async () => {
    await page.fill("#chmsearch", "amber")
    await page.waitForSelector("#chmresults.open li", {
      timeout: 15000,
    })
    await page.click("#chmresults li")
  }
  const pickWeight = (title: string) =>
    pickValue(
      page,
      page
        .getByRole("button", {
          name: new RegExp(`^Weight for ${title}`),
        })
        .first(),
      "2",
    )
  const status = () => page.locator("#status").innerText()

  const open = async (count: number) => {
    await page.goto(`${BASE}/channels/pool`, {
      waitUntil: "domcontentloaded",
    })
    await waitForTiles(count)
    await waitForQuiet()
  }

  await open(2)

  // --- ADD ---------------------------------------------------------------------- //
  await addAmber()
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
  await releaseSave({ isLast: false })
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
  await addAmber()
  await waitForTiles(1)
  await releaseSave({ isLast: false })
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
    await waitForQuiet()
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
  await releaseSave({ isLast: false })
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
  await page.waitForFunction(
    () => location.pathname === "/channels/pool",
  )
  await waitForQuiet()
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

  await pickWeight("Copper Kettle Club")
  await releaseSave()
  ok(
    "a refused weight does not end on “Saved”",
    (await status()).includes(
      "Save failed: refused by the gate",
    ),
    await status(),
  )

  // --- A START POINT ----------------------------------------------------------------- //
  isSaveRefused = false
  await storeMembers(["701", "702"])
  await open(2)
  const kettle = page.locator(
    '#chmembers li.tile[data-key="701"]',
  )
  await kettle.locator(".next").click()
  await page.waitForSelector("#startmodal[data-open]", {
    timeout: 15000,
  })
  await page.waitForSelector(
    '[data-testid="start-episode"]:visible',
    { timeout: 15000 },
  )
  await pickValue(
    page,
    '[data-testid="start-episode"]',
    "3",
  )
  await page.click("#start-save")
  await releaseSave()
  await open(2)
  ok(
    "a start picked on a member is still there after a reload",
    (await kettle.locator(".startbadge").count()) === 1 &&
      (await kettle.locator(".next").innerText()).includes(
        "E3",
      ),
    await kettle.innerText(),
  )

  // --- AN EDIT AFTER A REFUSED SAVE, BEFORE THE GRID IS READ AGAIN ---------------------- //
  // The server has the old list, and the grid still shows the refused edit. What the
  // next edit sends must be what the screen shows, not a mix of the two.
  /** Refuse the save that is held, and stop at the members read behind it. */
  const refuseAndHoldRead = async () => {
    const read = Promise.withResolvers<void>()
    let isAsked = false
    onMembersRead = async (route) => {
      isAsked = true
      await read.promise
      await route.continue()
    }
    await waitForHeldSave()
    held.shift()?.()
    await waitUntil(
      "the members are read after the refusal",
      () => isAsked,
    )
    isSaveRefused = false
    onMembersRead = null

    return read.resolve
  }

  await storeMembers(["701", "702"])
  await open(2)
  isSaveRefused = true
  await removeFirst()
  let letRead = await refuseAndHoldRead()
  await removeFirst()
  letRead()
  await waitForQuiet()
  await releaseSave()
  ok(
    "a remove after a refused one does not keep its member and delete another",
    (await storedKeys()).join() === "" &&
      (await tiles()).join() === "",
    [await storedKeys(), await tiles()],
  )

  await storeMembers(["701", "702"])
  await open(2)
  isSaveRefused = true
  await addAmber()
  letRead = await refuseAndHoldRead()
  await pickWeight("Amber Lane")
  letRead()
  await waitForQuiet()
  await releaseSave()
  ok(
    "a weight on a refused add saves that member, not an entry with no name",
    (await storedKeys()).join() === `701,702,${ADDED_RK}`,
    await storedKeys(),
  )

  // --- OFFLINE, THEN BACK ----------------------------------------------------------------- //
  await storeMembers(["701", "702"])
  await open(2)
  await page.route("**/api/sets", (route) =>
    isOffline ? route.abort() : route.continue(),
  )
  onMembersRead = (route) => route.abort()
  isOffline = true
  await removeFirst()
  await releaseSave()
  isOffline = false
  onMembersRead = null
  await addAmber()
  await releaseSave()
  ok(
    "an edit after a remove that failed offline does not send that remove",
    (await storedKeys()).join() === `701,702,${ADDED_RK}` &&
      (await tiles()).join() === `${ADDED_RK},701,702`,
    [await storedKeys(), await tiles()],
  )

  // --- ANOTHER PAGE'S EDIT ------------------------------------------------------------------ //
  await storeMembers(["701", "702"])
  await open(2)
  await storeMembers(["704", "702"])
  await page
    .waitForSelector('#chmembers li.tile[data-key="704"]', {
      timeout: 15000,
    })
    .catch(() => null)
  ok(
    "a member swapped by another page is swapped here, though the count is the same",
    (await tiles()).join() === "702,704",
    await tiles(),
  )

  // --- A READ THAT FAILS AFTER THE PAGE HAS MOVED ON ----------------------------------------- //
  const moved = Promise.withResolvers<void>()
  let lateReads = 0
  onMembersRead = async (route) => {
    lateReads += 1
    await moved.promise
    await route.fulfill({
      contentType: "application/json",
      json: { error: "too late" },
      status: 500,
    })
  }
  await page.goto(`${BASE}/channels/pool`, {
    waitUntil: "domcontentloaded",
  })
  await waitUntil(
    "the first queue's members are read",
    () => lateReads > 0,
  )
  await page.evaluate(() => {
    history.pushState(null, "", "/channels/other")
    dispatchEvent(new PopStateEvent("popstate"))
  })
  await page.waitForSelector(
    '#chmembers li.tile[data-key="704"]',
    { timeout: 15000 },
  )
  moved.resolve()
  await waitForQuiet()
  ok(
    "a queue's failed read is not reported on another queue's page",
    !(await status()).includes("Members failed"),
    await status(),
  )

  onMembersRead = null

  // --- AN ADD BEFORE THE MEMBERS HAVE BEEN READ ------------------------------------------------ //
  // The save replaces the whole list, so it has to wait for the members it would drop.
  await storeMembers(["701", "702"])
  const first = Promise.withResolvers<void>()
  onMembersRead = async (route) => {
    await first.promise
    await route.continue()
  }
  await page.goto(`${BASE}/channels/pool`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#chmsearch", {
    timeout: 15000,
  })
  await addAmber()
  await page.waitForTimeout(300)
  first.resolve()
  onMembersRead = null
  await releaseSave()
  ok(
    "an add before the first read keeps the members already there",
    (await storedKeys()).join() === `701,702,${ADDED_RK}` &&
      (await tiles()).join() === `${ADDED_RK},701,702`,
    [await storedKeys(), await tiles()],
  )

  // --- AN ADD BEFORE THE FIRST READ, ON A PAGE THAT IS LEFT -------------------------------------- //
  // What that read answers can be old by the time it arrives, so the add is dropped, and said so.
  await storeMembers(["701", "702"])
  const late = Promise.withResolvers<void>()
  onMembersRead = async (route) => {
    await late.promise
    await route.continue()
  }
  await page.goto(`${BASE}/channels/pool`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#chmsearch", {
    timeout: 15000,
  })
  await addAmber()
  await page.evaluate(() => {
    history.pushState(null, "", "/channels/other")
    dispatchEvent(new PopStateEvent("popstate"))
  })
  await page.waitForSelector(
    '#chmembers li.tile[data-key="704"]',
    { timeout: 15000 },
  )
  const leftStatus = await status()
  late.resolve()
  onMembersRead = null
  await waitForQuiet()
  ok(
    "an add on a page that was left is dropped, and the status line says so",
    leftStatus.includes("Not added: “Amber Lane”") &&
      held.length === 0 &&
      (await storedKeys()).join() === "701,702",
    [leftStatus, held.length, await storedKeys()],
  )

  // --- AN UNDO BEFORE THE PAGE HEARD OF THE SAVE ------------------------------------------------- //
  // The registry then says the same before the save and after the undo. Only the tiles changed.
  await storeMembers(["701", "702"])
  await open(2)
  const undone = Promise.withResolvers<void>()
  let isUndone = false
  await page.route("**/api/sets", async (route) => {
    await undone.promise
    await route.continue()
  })
  page.on("requestfinished", (request) => {
    if (!request.url().includes("/api/undo")) return
    isUndone = true
    undone.resolve()
  })
  await removeFirst()
  await waitForHeldSave()
  const readsBefore = membersReads
  held.shift()?.()
  await waitUntil(
    "the members are read after the save",
    () => membersReads > readsBefore,
  )
  // Pressed in the page, not with the mouse: the undo must follow the save at once, and on the
  // phone the button is behind the actions menu.
  await page.waitForSelector("#undo:not([disabled])", {
    state: "attached",
    timeout: 15000,
  })
  await page.evaluate(() =>
    document.querySelector<HTMLElement>("#undo")?.click(),
  )
  await waitUntil("the undo is answered", () => isUndone)
  await waitForQuiet()
  ok(
    "an undo right after a save brings its member back on screen",
    (await tiles()).join() === "701,702" &&
      (await storedKeys()).join() === "701,702",
    [await tiles(), await storedKeys()],
  )

  // --- TWO QUEUES SAVING AT ONCE ----------------------------------------------------------------- //
  // A registry answer from before the second queue's save arrives after that queue is done. It
  // says the queue is empty, which it was.
  await storeMembers(["701", "702"])
  await storeMembers([], "other")
  await open(2)
  await removeFirst()
  await waitForHeldSave()
  await page.evaluate(() => {
    history.pushState(null, "", "/channels/other")
    dispatchEvent(new PopStateEvent("popstate"))
  })
  await waitForTiles(0)
  await waitForQuiet()
  await addAmber()
  await waitForTiles(1)
  const oldRegistry = await (
    await fetch(`${BASE}/api/sets`)
  ).json()
  let isOldAnswerDue = true
  let isOldAnswerSent = false
  await page.route("**/api/sets", async (route) => {
    if (!isOldAnswerDue) return route.continue()
    isOldAnswerDue = false
    await waitUntil(
      "both saves are answered",
      () => answeredSaves >= bothSaves,
    )
    await page.waitForTimeout(1500)
    await route.fulfill({
      contentType: "application/json",
      json: oldRegistry,
      status: 200,
    })
    isOldAnswerSent = true
  })
  const bothSaves = answeredSaves + 2
  await releaseSave()
  await waitUntil(
    "the old registry answer is sent",
    () => isOldAnswerSent,
  )
  await waitForQuiet()
  ok(
    "an old registry answer does not empty the queue saved after it",
    (await tiles()).join() === ADDED_RK &&
      (await storedKeys("other")).join() === ADDED_RK,
    [await tiles(), await storedKeys("other")],
  )

  ok(
    "every write was held by this suite",
    saveCount === 23,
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
