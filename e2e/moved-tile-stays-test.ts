// A moved tile stays where it was put, whatever the page was still reading.
//
// THE DEFECT. The page reads `/api/queues` when it loads and again after every change, and the
// answer can take seconds. An answer describes the queue as it was when the question was ASKED.
// The page put it on screen without checking for that, so a tile moved in the meantime jumped back
// to its old lane, and moved again when the next answer came. The file had kept the move.
//
//   1. **The first read of a page load** is answered before the move and arrives after it.
//   2. **A live refresh** (another device changed something) is, too. The page must also ask again,
//      because the answer it dropped held that other change. That the ETag of a dropped answer does
//      not hide the change is `web/src/state/live.test.ts`: here every move makes a new ETag.
//   3. **The server is not the one that is late.** A read that starts after the write has the move.
//
// Its own server and no Plex, so it runs on every PR, once in each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/moved-tile-stays-test.ts
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { chromium } from "./playwright.js"
import {
  killServer,
  REPO_ROOT,
  spawnServer,
} from "./stubs/server-process.mjs"
import { testWindow } from "./testWindow.js"

const PORT = Number(process.env.WEB_PORT || 18806)
const BASE = `http://127.0.0.1:${PORT}`
const QUEUE = "bob"

let failed = 0
const check = (
  name: string,
  isOk: boolean,
  detail: unknown = "",
) => {
  console.log(
    `  ${isOk ? "ok  " : "FAIL"} ${name}${isOk ? "" : ` — ${JSON.stringify(detail)}`}`,
  )
  if (!isOk) failed += 1
}

const until = async (
  what: string,
  isDone: () => boolean | Promise<boolean>,
  ms = 20000,
) => {
  const deadline = Date.now() + ms
  while (!(await isDone())) {
    if (Date.now() > deadline)
      throw new Error(`timed out: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const scratch = await mkdtemp(
  path.join(tmpdir(), "queuepilot-moved-tile-"),
)
const queuesPath = path.join(scratch, "queues.yaml")
const setsPath = path.join(scratch, "sets.yaml")
await copyFile(
  path.join(REPO_ROOT, "e2e/fixtures/queues.harness.yaml"),
  queuesPath,
)
await copyFile(
  path.join(REPO_ROOT, "e2e/fixtures/sets.fixture.yaml"),
  setsPath,
)

const server = spawnServer({
  env: {
    ...process.env,
    MQTT_HOST: "",
    PLEX_API_SERVER_URL: "https://127.0.0.1:1",
    QUEUES_PATH: queuesPath,
    SETS_PATH: setsPath,
    WEB_PORT: String(PORT),
  },
  stdio: ["ignore", "ignore", "inherit"],
})
const browser = await chromium.launch()

type Queues = {
  sets: Record<
    string,
    {
      items: { key: string; placement?: string | null }[]
    }
  >
}
const readServer = async () => {
  const askedAt = Date.now()
  const answer = (await (
    await fetch(`${BASE}/api/queues`)
  ).json()) as Queues
  return { answer, ms: Date.now() - askedAt }
}
const placementOf = ({ sets }: Queues, key: string) =>
  sets[QUEUE]?.items.find((item) => item.key === key)
    ?.placement ?? null
const place = (key: string, placement: string) =>
  fetch(
    `${BASE}/api/queues/${QUEUE}/items/${encodeURIComponent(key)}/placement`,
    {
      body: JSON.stringify({ placement }),
      headers: { "Content-Type": "application/json" },
      method: "PATCH",
    },
  )

try {
  await until("the server", () =>
    fetch(`${BASE}/api/sets`).then(
      (answer) => answer.ok,
      () => false,
    ),
  )

  const page = await browser.newPage(testWindow.page)
  page.on("pageerror", (error) =>
    check("no page error", false, error.message),
  )

  // While `isHolding`, a read of the queues is ANSWERED by the server at once, and the answer
  // waits here. That is a slow answer to an early question, on every run and every machine.
  let isHolding = false
  let heldAnswers = 0
  let deliver = () => {}
  let delivery = Promise.resolve()
  const hold = () => {
    isHolding = true
    heldAnswers = 0
    delivery = new Promise<void>((resolve) => {
      deliver = () => {
        isHolding = false
        resolve()
      }
    })
  }
  let openReads = 0
  let lastReadAt = 0
  await page.route(
    /\/api\/queues(\?.*)?$/,
    async (route) => {
      openReads += 1
      try {
        if (!isHolding) return await route.continue()
        const answer = await route.fetch()
        const body = await answer.text()
        heldAnswers += 1
        await delivery
        await route.fulfill({
          body,
          contentType: "application/json",
          headers: { ETag: answer.headers().etag ?? "" },
          status: answer.status(),
        })
      } finally {
        openReads -= 1
        lastReadAt = Date.now()
      }
    },
  )
  const writesDone: string[] = []
  page.on("requestfinished", (request) => {
    if (request.method() === "PATCH")
      writesDone.push(request.url())
  })

  const tileKey = async (index: number) =>
    String(
      await page
        .locator("#grid-priority li.tile")
        .nth(index)
        .getAttribute("data-key"),
    )
  /** Write down each lane the tile is seen in, from now on. Read off the page's own redraws. */
  const watchLane = (key: string) =>
    page.evaluate(
      `(() => {
        const seen = (window.seenLanes = [])
        const note = () => {
          const tile = [...document.querySelectorAll("li.tile")]
            .find((one) => one.dataset.key === ${JSON.stringify(key)})
          const lane = tile?.closest("ul.grid")?.dataset.lane ?? "none"
          if (lane !== seen.at(-1)) seen.push(lane)
        }
        note()
        new MutationObserver(note).observe(document.body, { childList: true, subtree: true })
      })()`,
    )
  const seenLanes = () =>
    page.evaluate(
      () =>
        (window as unknown as { seenLanes: string[] })
          .seenLanes,
    )
  const moveToPool = async (key: string) => {
    writesDone.length = 0
    const tile = page
      .locator("#grid-priority li.tile")
      .first()
    await tile
      .locator(".thumb")
      .click({ button: "right", position: { x: 8, y: 8 } })
    await page
      .locator("#tilemenu button", {
        hasText: "Move to the Random pool",
      })
      .click()
    await until(`the move of ${key} is saved`, () =>
      writesDone.some((url) => url.endsWith("/order")),
    )
  }
  const settle = () =>
    until(
      "the page has read everything",
      () =>
        openReads === 0 && Date.now() - lastReadAt > 1000,
    )

  // ── 1. the first read of a page load ─────────────────────────────────────────────────── //
  hold()
  await page.goto(`${BASE}/q/${QUEUE}`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#grid-priority li.tile", {
    timeout: 30000,
  })
  await until(
    "the server answers the first read",
    () => heldAnswers > 0,
  )
  const first = await tileKey(0)
  await watchLane(first)
  await moveToPool(first)

  // ── 3. asked after the write, the server has the move ────────────────────────────────── //
  const { answer } = await readServer()
  check(
    "the server's next answer has the move",
    placementOf(answer, first) === "random",
    placementOf(answer, first),
  )

  deliver()
  await settle()
  check(
    "a tile moved during the page load never leaves its new lane",
    (await seenLanes()).join() === "priority,random",
    await seenLanes(),
  )
  check(
    "and the page has its full answer, not only the first outline",
    (await page.locator("li.tile.pending").count()) === 0,
    await page.locator("li.tile.pending").count(),
  )

  // ── 2. a live refresh ────────────────────────────────────────────────────────────────── //
  // Another device moves the last tile. The page is told, and asks. Then the person moves the
  // first one, before that answer arrives.
  const second = await tileKey(0)
  const others = await page
    .locator("#grid-priority li.tile")
    .count()
  const last = await tileKey(others - 1)
  await watchLane(second)
  hold()
  await place(last, "random")
  await until(
    "the page asks after another device's change",
    () => heldAnswers > 0,
  )
  await moveToPool(second)
  deliver()
  await settle()
  check(
    "a tile moved during a live refresh never leaves its new lane",
    (await seenLanes()).join() === "priority,random",
    await seenLanes(),
  )
  await until(
    "the other device's change",
    async () =>
      (await page.locator("#grid-pool li.tile").count()) ===
      3,
    6000,
  ).catch(() => undefined)
  check(
    "and the other device's change still arrives",
    (await page.locator("#grid-pool li.tile").count()) ===
      3,
    await page.locator("#grid-pool li.tile").count(),
  )
} finally {
  await browser.close()
  killServer(server)
  await rm(scratch, { force: true, recursive: true })
}

console.log(
  failed ? `\n${failed} FAILURE(S)` : "\nALL PASS",
)
process.exit(failed ? 1 : 0)
