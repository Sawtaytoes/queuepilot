// THE TILE MENU CARRIES WHAT THE CARD CANNOT — AND TOUCH HOLD MEANS DRAG.
//
// Two decisions, one screen, and every assertion here started as something the owner saw on a
// tablet (decisions `2026-08-26-the-tile-menu-carries-what-the-card-cannot`,
// `2026-08-29-a-touch-hold-is-the-drag-and-it-scrolls`).
//
// What it pins, and what each one cost before it existed:
//
//   1. THE MENU HOLDS THE LANE MOVES, and no Remove. On a queue tile the menu used to open
//      with one row — "Remove from this queue" — which the ✕ on the same card already did.
//   2. A TOUCH HOLD ALWAYS ARMS THE DRAG. A later browser `contextmenu` cannot reinterpret
//      the same hold as the tile menu. The old split created the "hold just right" interval.
//   3. …AND A STATIONARY HOLD SAVES NOTHING. The tile lifts at 200 ms, but without movement
//      the release writes no order and opens no second action.
//   4. A RIGHT-CLICK ON THE POSTER OPENS THE MENU, NOT THE ENTRY SHEET. `pointerdown` fires
//      for the right button too, so the press its own `pointerup` settled as a TAP — which
//      opens the sheet, on top of the menu the same click had just opened.
//   5. THE LANE ROWS WRITE. `placement` first, then the order, the same two calls and the
//      same order the drag across the divider makes.
//
// Touch is dispatched as real `PointerEvent`s from inside the page rather than through CDP:
// the hook listens on `pointerdown`/`pointermove`/`pointerup` and nothing else, so a
// synthetic pointer exercises the whole gesture, and the harness keeps no CDP dependency.
//
// Browser, but NO PLEX — like `lane-drag-test`, so it runs on every PR.
//
// Usage: `server/node_modules/.bin/tsx e2e/tile-menu-test.ts`  (spawns its own server)
import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { chromium } from "./playwright.js"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"
import { testWindow } from "./testWindow.js"

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
)
const PORT = parseInt(process.env.WEB_PORT || "18983", 10)
const BASE = `http://localhost:${PORT}`
// `bob` is priority-by-default: every entry starts in the Priority queue, so the menu's lane
// row is the DEMOTE and the pool is the empty lane.
const ORDERED_QUEUE = "bob"
// `bob_anime` is random-by-default: everything starts in the pool, which is where the bulk
// Lane picker has something to promote.
const POOL_QUEUE = "bob_anime"

const waitReady = async (url: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      /* not up yet */
    }
    if (Date.now() > end)
      throw new Error(`not ready: ${url}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

await fs.copyFile(
  `${ROOT}/e2e/fixtures/queues.harness.yaml`,
  "/tmp/queues-tilemenu.yaml",
)
await fs.copyFile(
  `${ROOT}/e2e/fixtures/sets.fixture.yaml`,
  "/tmp/sets-tilemenu.yaml",
)
for (const lock of [
  "/tmp/queues-tilemenu.yaml.lock",
  "/tmp/sets-tilemenu.yaml.lock",
]) {
  await fs.rm(lock, { force: true })
}

const srv = spawnServer({
  env: {
    ...process.env,
    HISTORY_PATH: "/tmp/.history-tilemenu.json",
    MQTT_HOST: "",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    QUEUES_PATH: "/tmp/queues-tilemenu.yaml",
    SETS_PATH: "/tmp/sets-tilemenu.yaml",
    STORE_PATH: "/tmp/queuepilot-tilemenu.sqlite",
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
  await waitReady(`${BASE}/api/queues`)

  const browser = await chromium.launch()
  // `hasTouch`, because the gesture under test is a touch long-press. The narrow
  // window is where the bug was met, and where the menu has least room.
  const page = await browser.newPage({
    ...testWindow.page,
    hasTouch: true,
  })
  page.on("pageerror", (error) =>
    console.log("PAGEERROR", error.message),
  )

  /** Every write this page makes, in order, so a menu row can be asserted on its EFFECT. */
  const writes: {
    body: string
    method: string
    url: string
  }[] = []
  // The page's own reads of the queues that have no answer yet.
  const openReads = new Set<unknown>()
  let lastReadAt = 0
  page.on("request", (request) => {
    // A page load drops the reads of the page before it, and not each of them reports its end.
    if (request.url().startsWith(`${BASE}/q/`))
      openReads.clear()
    if (
      request.method() === "GET" &&
      /\/api\/queues(\?|$)/.test(request.url())
    )
      openReads.add(request)
  })
  const onReadEnd = (request: unknown) => {
    if (openReads.delete(request)) lastReadAt = Date.now()
  }
  page.on("requestfinished", onReadEnd)
  page.on("requestfailed", onReadEnd)
  /**
   * Wait until the page has read the queues after `since` and has started no other read for a
   * second. After a load and after a write it reads twice: a kept answer first, then a fresh one.
   */
  const waitForReads = async (since = 0) => {
    const deadline = Date.now() + 30000
    while (
      openReads.size > 0 ||
      lastReadAt <= since ||
      Date.now() - lastReadAt < 1000
    ) {
      if (Date.now() > deadline)
        throw new Error(
          `the page is still reading the queues (${openReads.size} open)`,
        )
      await page.waitForTimeout(100)
    }
  }

  /** Holds back every write until it resolves. */
  let writeGate: Promise<void> = Promise.resolve()
  await page.route(
    "**/api/queues/**",
    async (route, request) => {
      if (request.method() === "PATCH") {
        writes.push({
          body: request.postData() || "",
          method: request.method(),
          url: request.url(),
        })
        await writeGate
      }
      await route.continue()
    },
  )

  /**
   * One synthetic touch step. A string, not a function: tsx compiles a serialised callback
   * with `keepNames`, and the `__name` it emits does not exist in the page (see
   * `playwright.ts`).
   */
  const pointer = (
    type: string,
    clientX: number,
    clientY: number,
    selector = "",
  ) =>
    page.evaluate(
      `(() => {` +
        ` const target = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "window"};` +
        ` if (!target) return false;` +
        ` target.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, {` +
        `   bubbles: true, cancelable: true, clientX: ${clientX}, clientY: ${clientY},` +
        `   button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: 'touch' }));` +
        ` return true; })()`,
    )

  const dispatchContextMenu = (
    clientX: number,
    clientY: number,
    selector: string,
  ) =>
    page.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});` +
        ` if (!el) return false;` +
        ` el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,` +
        `   clientX: ${clientX}, clientY: ${clientY} })); return true; })()`,
    )

  const state = async () =>
    JSON.parse(
      String(
        await page.evaluate(
          `JSON.stringify({` +
            ` dragging: document.querySelectorAll('li.tile[data-dragging]').length,` +
            ` gdrag: document.body.classList.contains('gdrag'),` +
            ` menu: !!document.querySelector('#tilemenu'),` +
            ` rows: [...document.querySelectorAll('#tilemenu button')].map((b) => b.textContent.trim()),` +
            ` sheet: !!document.querySelector('#entrymodal'),` +
            `})`,
        ),
      ),
    ) as {
      dragging: number
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a key of the object built in the page.evaluate source string
      gdrag: boolean
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a key of the object built in the page.evaluate source string
      menu: boolean
      rows: string[]
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a key of the object built in the page.evaluate source string
      sheet: boolean
    }

  const thumbBox = async () =>
    JSON.parse(
      String(
        await page.evaluate(
          `(() => { const el = document.querySelector('#grid-priority li.tile .thumb');` +
            ` if (!el) return 'null'; const r = el.getBoundingClientRect();` +
            ` return JSON.stringify([r.x + 8, r.y + 8]); })()`,
        ),
      ),
    ) as [number, number] | null

  // ── THE LIST ARRIVES DURING A HOLD ──────────────────────────────────────────────────────
  // The tiles paint before the full list is read, and React rewrites each tile's class when it
  // arrives. The answer is held back here, so it lands under the held tile on every run.
  const tileClass = () =>
    page
      .locator("#grid-priority li.tile")
      .first()
      .getAttribute("class")
  let sendList = () => {}
  const isListWanted = new Promise<void>((resolve) => {
    sendList = resolve
  })
  await page.route(/\/api\/queues$/, async (route) => {
    await isListWanted
    await route.continue()
  })
  await page.goto(`${BASE}/q/${ORDERED_QUEUE}`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#grid-priority li.tile", {
    timeout: 30000,
  })
  await page.waitForTimeout(500)
  const early = await thumbBox()
  if (!early) throw new Error("no tile to press early")
  await pointer(
    "pointerdown",
    early[0],
    early[1],
    "#grid-priority li.tile .thumb",
  )
  await page.waitForTimeout(350)
  const firstClass = await tileClass()
  sendList()
  for (
    let attempt = 0;
    attempt < 300 && (await tileClass()) === firstClass;
    attempt += 1
  ) {
    await page.waitForTimeout(100)
  }
  const heldThrough = await state()
  check(
    "the full list redraws the held tile (else this tests nothing)",
    (await tileClass()) !== firstClass,
    `the class stayed ${firstClass}`,
  )
  check(
    "a held tile stays held when the full list arrives",
    heldThrough.dragging === 1 && heldThrough.gdrag,
    `dragging=${heldThrough.dragging} gdrag=${heldThrough.gdrag}`,
  )
  await pointer("pointerup", early[0], early[1])
  await page.waitForTimeout(500)

  // ── THE REGISTRY CHANGES THE QUEUE DURING A HOLD ────────────────────────────────────────
  // The registry can answer late and end the drag: the queue is a filtered view, which cannot be
  // reordered, or its tiles belong in the other lane. The mark must come off, and a tile that the
  // page drew in the other lane must not stay in the first one as well.
  let registryEdit: Record<string, unknown> | null = null
  let isRegistryWanted: Promise<void> = Promise.resolve()
  await page.route(/\/api\/sets$/, async (route) => {
    if (!registryEdit) return route.continue()
    await isRegistryWanted
    const registry = (await (
      await fetch(`${BASE}/api/sets`)
    ).json()) as { sets: Record<string, unknown>[] }
    await route.fulfill({
      body: JSON.stringify({
        ...registry,
        sets: registry.sets.map((set) =>
          set.id === ORDERED_QUEUE
            ? { ...set, ...registryEdit }
            : set,
        ),
      }),
      contentType: "application/json",
    })
  })
  const tileKeys = async () =>
    JSON.parse(
      String(
        await page.evaluate(
          `JSON.stringify([...document.querySelectorAll("#grid-priority li.tile, #grid-pool li.tile")].map((tile) => tile.dataset.key))`,
        ),
      ),
    ) as string[]
  for (const { edit, isMoved, name, sign } of [
    {
      edit: { filtered_from: POOL_QUEUE },
      isMoved: true,
      name: "becomes a filtered view during a drag",
      sign: "text=Set the order in",
    },
    {
      edit: { add_as: "random" },
      isMoved: false,
      name: "changes its lane during a hold",
      sign: "#grid-pool li.tile",
    },
    {
      edit: { add_as: "random" },
      isMoved: true,
      name: "changes its lane during a drag",
      sign: "#grid-pool li.tile",
    },
  ]) {
    let sendRegistry = () => {}
    isRegistryWanted = new Promise<void>((resolve) => {
      sendRegistry = resolve
    })
    registryEdit = edit
    await page.goto(`${BASE}/q/${ORDERED_QUEUE}`, {
      waitUntil: "domcontentloaded",
    })
    await page.waitForSelector("#grid-priority li.tile", {
      timeout: 30000,
    })
    await page.waitForTimeout(2500)
    const at = await thumbBox()
    if (!at)
      throw new Error(
        "no tile to press before the registry",
      )
    const keysBefore = await tileKeys()
    await pointer(
      "pointerdown",
      at[0],
      at[1],
      "#grid-priority li.tile .thumb",
    )
    await page.waitForTimeout(350)
    if (isMoved) {
      // Onto the far side of the third tile, in steps, as a finger moves.
      const over = JSON.parse(
        String(
          await page.evaluate(
            `(() => { const box = document.querySelectorAll("#grid-priority li.tile")[2].getBoundingClientRect();` +
              ` return JSON.stringify([box.left + box.width * 0.8, box.top + box.height * 0.8]) })()`,
          ),
        ),
      ) as [number, number]
      for (let step = 1; step <= 10; step += 1) {
        await pointer(
          "pointermove",
          at[0] + ((over[0] - at[0]) * step) / 10,
          at[1] + ((over[1] - at[1]) * step) / 10,
        )
        await page.waitForTimeout(30)
      }
      check(
        `the drag moves the tile first (${name})`,
        (await tileKeys()).join() !== keysBefore.join(),
        "the order did not change, so this tests nothing",
      )
    }
    const held = await state()
    sendRegistry()
    await page.waitForSelector(sign, { timeout: 15000 })
    await page.waitForTimeout(200)
    const after = await state()
    const keysAfter = await tileKeys()
    check(
      `a held tile loses its mark when the queue ${name}`,
      held.dragging === 1 &&
        after.dragging === 0 &&
        !after.gdrag,
      `dragging ${held.dragging} -> ${after.dragging}, gdrag=${after.gdrag}`,
    )
    check(
      `and every tile is on the page once, in its order, when the queue ${name}`,
      // The other lane has an order of its own, so only the filtered view keeps the first one.
      "filtered_from" in edit
        ? keysBefore.join() === keysAfter.join()
        : [...keysBefore].sort().join() ===
            [...keysAfter].sort().join(),
      `before ${keysBefore.join()}, after ${keysAfter.join()}`,
    )
    await pointer("pointerup", at[0], at[1])
  }
  registryEdit = null

  // ── 2 + 3: a touch hold is the DRAG, never the later context menu ───────────────────────
  await page.goto(`${BASE}/q/${ORDERED_QUEUE}`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#grid-priority li.tile", {
    timeout: 30000,
  })
  // Let the page settle before the gesture. The first tile is already in view.
  await page.waitForTimeout(2500)

  const grab = await thumbBox()
  if (!grab) throw new Error("no tile to press")

  await pointer(
    "pointerdown",
    grab[0],
    grab[1],
    "#grid-priority li.tile .thumb",
  )
  // Past the 200 ms hold that picks the tile up, and short of the ~500 ms at which a real
  // browser can fire its long-press `contextmenu`.
  await page.waitForTimeout(350)

  const held = await state()
  check(
    "a touch hold picks the tile up at the stable arm point",
    held.dragging === 1 && held.gdrag,
    "the drag still waited for a just-right movement interval",
  )

  await dispatchContextMenu(
    grab[0],
    grab[1],
    "#grid-priority li.tile .thumb",
  )
  await page.waitForTimeout(600)

  const heldAfterMenuEvent = await state()
  check(
    "the later contextmenu cannot replace the touch drag",
    !heldAfterMenuEvent.menu &&
      heldAfterMenuEvent.dragging === 1 &&
      heldAfterMenuEvent.gdrag,
    `menu=${heldAfterMenuEvent.menu} dragging=${heldAfterMenuEvent.dragging}`,
  )

  await pointer("pointerup", grab[0], grab[1])
  await page.waitForTimeout(500)

  const released = await state()
  check(
    "a stationary held release saves nothing and opens no second action",
    !released.menu &&
      !released.sheet &&
      writes.length === 0,
    `menu=${released.menu} sheet=${released.sheet} writes=${writes.length}`,
  )

  // The page is still reading the queue after its load, and that answer would land on top of the
  // move below.
  await waitForReads()
  // The menu remains available to a mouse right-click. Open it before the lane-row checks.
  await page.mouse.move(grab[0], grab[1])
  await page.mouse.down({ button: "right" })
  await page.mouse.up({ button: "right" })
  await page.waitForTimeout(600)

  const open = await state()
  check(
    "a right-click opens the tile menu",
    open.menu,
    `rows: ${JSON.stringify(open.rows)}`,
  )
  check(
    "the menu offers the lane moves",
    open.rows.includes("Move to the Random pool"),
    `rows: ${JSON.stringify(open.rows)}`,
  )
  check(
    "and NOT Remove — the ✕ on the card is the remove",
    !open.rows.some((row) =>
      row.toLowerCase().includes("remove"),
    ),
    `rows: ${JSON.stringify(open.rows)}`,
  )

  // ── 5: the lane row writes placement, then the order ────────────────────────────────────
  const demotedKey = String(
    await page.evaluate(
      `document.querySelector('#grid-priority li.tile').dataset.key`,
    ),
  )

  writes.length = 0
  // The write is held back, so that "at once" cannot mean "after the answer".
  let sendWrites = () => {}
  writeGate = new Promise<void>((resolve) => {
    sendWrites = resolve
  })
  const clickedAt = Date.now()
  await page
    .locator("#tilemenu button", {
      hasText: "Move to the Random pool",
    })
    .click()
  const isInPool = async () =>
    Boolean(
      await page.evaluate(
        `[...document.querySelectorAll("#grid-pool li.tile")].some((tile) => tile.dataset.key === ${JSON.stringify(demotedKey)})`,
      ),
    )
  await page.waitForTimeout(300)
  const hasMovedAtOnce = await isInPool()
  sendWrites()
  // Then the page reads the queue again. It can get an older answer first, with the tile back in
  // its old lane, and the new one some seconds later. So the check below waits until those reads
  // are over, however long they take on this machine.
  await waitForReads(clickedAt)

  const placementWrite = writes.find((write) =>
    write.url.includes("/placement"),
  )
  const orderWrite = writes.find((write) =>
    write.url.endsWith("/order"),
  )
  check(
    '"Move to the Random pool" PATCHes placement: random',
    Boolean(
      placementWrite &&
        JSON.parse(placementWrite.body).placement ===
          "random",
    ),
    `writes: ${JSON.stringify(writes.map((write) => `${write.url.split("/api")[1]} ${write.body}`))}`,
  )
  check(
    "placement is written BEFORE the order, as the drag does",
    placementWrite !== undefined &&
      orderWrite !== undefined &&
      writes.indexOf(placementWrite) <
        writes.indexOf(orderWrite),
    "a scan landing between the two would read a half-written file",
  )

  check(
    "the tile is in the pool at once, before any answer",
    hasMovedAtOnce,
    "it waited for the server",
  )
  check(
    "and the tile is in the pool on screen",
    await isInPool(),
    "it stayed put",
  )

  // ── "Play this next" puts it at the HEAD of the Priority queue ──────────────────────────
  writes.length = 0
  const poolBox = JSON.parse(
    String(
      await page.evaluate(
        `(() => { const el = document.querySelector('#grid-pool li.tile');` +
          ` if (!el) return 'null'; const r = el.getBoundingClientRect();` +
          ` return JSON.stringify([r.x + r.width / 2, r.y + 10]); })()`,
      ),
    ),
  ) as [number, number] | null
  if (!poolBox)
    throw new Error("nothing in the pool to promote")

  await dispatchContextMenu(
    poolBox[0],
    poolBox[1],
    "#grid-pool li.tile",
  )
  await page.waitForTimeout(600)
  await page
    .locator("#tilemenu button", {
      hasText: "Play this next",
    })
    .click()
  await page.waitForTimeout(1200)

  const headOrder = writes.find((write) =>
    write.url.endsWith("/order"),
  )
  check(
    '"Play this next" writes an order that LEADS with the entry',
    Boolean(
      headOrder &&
        JSON.parse(headOrder.body).keys?.[0] === demotedKey,
    ),
    `order was ${headOrder ? JSON.stringify(JSON.parse(headOrder.body).keys?.slice(0, 3)) : "not written"}`,
  )

  // ── Hold, then MOVE, and the armed drag reorders ────────────────────────────────────────
  await page.goto(`${BASE}/q/${ORDERED_QUEUE}`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#grid-priority li.tile", {
    timeout: 30000,
  })
  await page.waitForTimeout(2500)

  const grab2 = await thumbBox()
  if (!grab2) throw new Error("no tile to drag")

  await pointer(
    "pointerdown",
    grab2[0],
    grab2[1],
    "#grid-priority li.tile .thumb",
  )
  await page.waitForTimeout(350)
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await pointer(
      "pointermove",
      grab2[0],
      grab2[1] + attempt * 25,
    )
    await page.waitForTimeout(30)
  }

  const dragging = await state()
  check(
    "a hold followed by a move keeps the reorder drag active",
    dragging.dragging === 1 && dragging.gdrag,
    "the touch move cancelled the armed drag",
  )

  await pointer("pointerup", grab2[0], grab2[1] + 150)
  await page.waitForTimeout(900)

  // ── 4: a right-click on the poster is the MENU, not the entry sheet ─────────────────────
  await page.waitForTimeout(1200)
  const rc = await thumbBox()
  if (!rc) throw new Error("no tile to right-click")

  await page.mouse.move(rc[0], rc[1])
  await page.mouse.down({ button: "right" })
  await page.mouse.up({ button: "right" })
  await page.waitForTimeout(800)

  const clicked = await state()
  check(
    "a right-click on the poster opens the menu and not the entry sheet",
    clicked.menu && !clicked.sheet,
    `menu=${clicked.menu} sheet=${clicked.sheet} — the press settled as a tap and opened the sheet over it`,
  )

  // ── The direct BULK lane action: a selection is promoted together ───────────────────────
  await page.goto(`${BASE}/q/${POOL_QUEUE}`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#grid-pool li.tile", {
    timeout: 30000,
  })
  await page.waitForTimeout(1500)

  await page
    .locator("#grid-pool li.tile .check")
    .nth(0)
    .click()
  await page
    .locator("#grid-pool li.tile .check")
    .nth(1)
    .click()
  await page.waitForTimeout(400)

  check(
    "the selection bar offers a direct group Priority action on a Picks queue",
    (await page.locator("#bulkpriority").count()) === 1,
    "a selection could be re-weighted and moved and removed, but not promoted",
  )

  writes.length = 0
  await page.locator("#bulkpriority").click()
  // The apply RE-READS the queue before it settles the order, and this harness has no Plex —
  // so that read waits on a resolve that has to time out. Poll for the promote landing rather
  // than guessing a duration.
  // Wait for the ORDER write, not just for the tiles. The tiles are the earlier signal — the
  // promote paints from the bulk apply's own `load()`, and `settleLanes` PATCHes the order
  // after that — so breaking on the tile count alone reads the writes list one turn early and
  // reports a missing settle that is still in flight. Same fix `lane-drag-test` took.
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const tileCount = Number(
      await page.evaluate(
        `document.querySelectorAll('#grid-priority li.tile').length`,
      ),
    )
    if (
      tileCount === 2 &&
      writes.some((write) => write.url.endsWith("/order"))
    )
      break
    await page.waitForTimeout(500)
  }

  const bulk = writes.find((write) =>
    write.url.endsWith("/bulk"),
  )
  check(
    "the direct action sends placement: priority for the whole selection",
    Boolean(
      bulk &&
        JSON.parse(bulk.body).placement === "priority" &&
        JSON.parse(bulk.body).items?.length === 2,
    ),
    `bulk body was ${bulk?.body ?? "(not sent)"}`,
  )
  check(
    "and settles the ORDER behind it, so a promote is not left at its old file position",
    Boolean(
      writes.find((write) => write.url.endsWith("/order")),
    ),
    "the entries would join the Priority queue wherever they happened to sit in the file",
  )

  const promoted = Number(
    await page.evaluate(
      `document.querySelectorAll('#grid-priority li.tile').length`,
    ),
  )
  check(
    "both entries are in the Priority queue on screen",
    promoted === 2,
    `got ${promoted}`,
  )

  const positions = await page.$$eval<
    string[],
    HTMLInputElement
  >("#grid-priority .priority-position", (inputs) =>
    inputs.map((input) => input.value),
  )
  check(
    "Priority tiles show their one-based positions",
    JSON.stringify(positions) ===
      JSON.stringify(["1", "2"]),
    `positions were ${JSON.stringify(positions)}`,
  )

  const beforePositionMove = await page.$$eval<
    (string | undefined)[],
    HTMLElement
  >("#grid-priority li.tile", (tiles) =>
    tiles.map((tile) => tile.dataset.key),
  )
  writes.length = 0
  const secondPosition = page
    .locator("#grid-priority .priority-position")
    .nth(1)
  await secondPosition.fill("1")
  await page.keyboard.press("Enter")
  for (
    let attempt = 0;
    attempt < 30 &&
    !writes.some((write) => write.url.endsWith("/order"));
    attempt += 1
  ) {
    await page.waitForTimeout(200)
  }
  const afterPositionMove = await page.$$eval<
    (string | undefined)[],
    HTMLElement
  >("#grid-priority li.tile", (tiles) =>
    tiles.map((tile) => tile.dataset.key),
  )
  check(
    "editing a Priority position moves that entry",
    afterPositionMove[0] === beforePositionMove[1] &&
      afterPositionMove[1] === beforePositionMove[0],
    `before=${JSON.stringify(beforePositionMove)} after=${JSON.stringify(afterPositionMove)}`,
  )
  check(
    "the position edit persists the new queue order",
    Boolean(
      writes.find((write) => write.url.endsWith("/order")),
    ),
    "no order PATCH followed the edited position",
  )

  await browser.close()
} finally {
  killServer(srv)
}

console.log(
  failed ? `\n${failed} FAILURE(S)` : "\nALL PASS",
)
process.exit(failed ? 1 : 0)
