// Dragging a card on the Play landing reorders it, and the order STICKS.
//
// The landing had no reorder at all — drag existed only on the Queues configurator, for whole
// shelves, and Curated and Filtered Pools had none anywhere in the app (owner, 2026-08-17:
// "I also have no way to reorder these items").
//
// Since 2026-08-19 the landing is ONE wrapped grid rather than three per-kind shelves, so the
// gesture moves in two axes and the four test windows drive both: a SIDEWAYS drag wherever cards
// share a grid row (the case the old midpoint-on-Y test could not tell apart — every card in a
// row has the same Y midpoint), and a vertical one on the phone, where the grid collapses to a
// single column.
//
// Self-contained and NO PLEX: its own server, its own temp files, an unroutable Plex. The
// landing renders from sets.yaml + a queues payload that degrades gracefully, and the claim
// under test is "the dragged order is what `sets.yaml` ends up holding".
import { chromium } from "./playwright.js"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"
import { promises as fs } from "node:fs"
import type { ChildProcess } from "node:child_process"
import { defined } from "../server/src/defined.js"
import { testWindow } from "./testWindow.js"

const PORT = 18787
const SETS = "/tmp/sets-playreorder.yaml"
const env = {
  ...process.env,
  WEB_PORT: String(PORT),
  QUEUES_PATH: "/tmp/queues-playreorder.yaml",
  SETS_PATH: SETS,
  GROUPS_PATH: "/tmp/groups-playreorder.yaml",
  HISTORY_PATH: "/tmp/history-playreorder.json",
  CACHE_PATH: "/tmp/cache-playreorder.sqlite",
  PLEX_API_SERVER_URL: "https://127.0.0.1:1",
  PLEX_TOKEN: "",
  MQTT_HOST: "",
  NODE_TLS_REJECT_UNAUTHORIZED: "0",
}

const ok = (name: string, isPass: boolean) => {
  console.log(`${isPass ? "PASS" : "FAIL"} ${name}`)
  if (!isPass) process.exitCode = 1
}

// Three ordered queues with a FILTERED POOL sitting between two of them in file order. The
// interleaving is still the point, though what it proves has changed shape: the grid holds all
// four in ONE list now, so the pool moves with everything else — what must not happen is
// `reorderSets` sweeping any set it was not told about to the end of the file, which is what a
// partial PATCH does and what `spliceOrder` sending the FULL order prevents.
const SETS_SEED = `sets:
- id: q_alpha
  label: Alpha
  kind: movies
  source: queue
  sections: [ 1 ]
- id: pool_mid
  label: Middle Pool
  kind: cartoons
  source: rotation
  behavior: progress
  sections: [ 5 ]
  item_sections: []
  profiles:
  - plex_user: Older Kids
    account_id: 22222222
    allowed_ratings: [ TV-PG ]
- id: q_beta
  label: Beta
  kind: movies
  source: queue
  sections: [ 1 ]
- id: q_gamma
  label: Gamma
  kind: movies
  source: queue
  sections: [ 1 ]
`

const fileOrder = async (): Promise<string[]> =>
  [
    ...(await fs.readFile(SETS, "utf8")).matchAll(
      /^- id: (\S+)$/gm,
    ),
  ].map((match) => match[1] as string)

let server: ChildProcess | undefined
const browser = await chromium.launch()

try {
  await fs.writeFile(
    env.QUEUES_PATH,
    'q_alpha:\n- {ratingKey: "1"}\nq_beta:\n- {ratingKey: "2"}\nq_gamma:\n- {ratingKey: "3"}\n',
  )
  await fs.writeFile(SETS, SETS_SEED)
  await fs.rm(`${SETS}.lock`, {
    force: true,
    recursive: true,
  })
  server = spawnServer({ env, stdio: "ignore" })
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await fetch(`http://localhost:${PORT}/api/sets`).then(
        (response) => response.json(),
      )
      break
    } catch {
      await new Promise((resolve) =>
        setTimeout(resolve, 200),
      )
    }
  }

  ok(
    "seed: the pool sits between Alpha and Beta on disk",
    (await fileOrder()).join(",") ===
      "q_alpha,pool_mid,q_beta,q_gamma",
  )

  const page = await browser.newPage(testWindow.page)
  page.on("pageerror", (error) =>
    console.log("PAGEERROR", error.message),
  )
  await page.goto(`http://localhost:${PORT}/overview`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#playgrid li[data-set]", {
    timeout: 20000,
  })

  const gridOrder = () =>
    page.$$eval("#playgrid li[data-set]", (els) =>
      els.map(
        (el) => (el as HTMLElement).dataset.set as string,
      ),
    )

  ok(
    "the grid renders every kind in file order",
    (await gridOrder()).join(",") ===
      "q_alpha,pool_mid,q_beta,q_gamma",
  )
  // The handle is `display: none` on a fine pointer as of 2026-08-19 — the whole card is the
  // handle there, and an always-reserved gutter for a hover-only control is what this replaced.
  // It is still in the DOM (CSS decides, not React), so assert the COMPUTED style, which is
  // the thing that actually stopped indenting every name.
  //
  // A coarse pointer KEEPS it. Whole-card touch dragging would need `touch-action: none` on the
  // card, which is the surface the page scrolls by, so there the glyph is the handle.
  const handleDisplays = await page.$$eval(
    "#playgrid .rowdrag",
    (els) => els.map((el) => getComputedStyle(el).display),
  )
  ok(
    testWindow.isNarrow
      ? "a coarse pointer gets a handle to grab"
      : "no drag gutter on a fine pointer",
    handleDisplays.length > 0 &&
      handleDisplays.every(
        (display) =>
          (display === "none") !== testWindow.isNarrow,
      ),
  )
  ok(
    "every card says which kind it is",
    (
      await page.$$eval("#playgrid li[data-set]", (els) =>
        els.map((el) => (el as HTMLElement).dataset.kind),
      )
    ).join(",") === "picks,rules,picks,picks",
  )

  // Past the phone the first two cards share one grid row — so this is the SIDEWAYS drag, and
  // the one a Y-midpoint test cannot resolve: cards in a row have the same Y midpoint, so the
  // old hook would have swapped with whichever came first in the DOM. The phone has one column,
  // so there the same gesture is the vertical one.
  const rowTops = await page.$$eval(
    "#playgrid li[data-set]",
    (els) =>
      els.map((el) =>
        Math.round(el.getBoundingClientRect().top),
      ),
  )
  ok(
    testWindow.isNarrow
      ? "the phone really is one column (else this tests nothing)"
      : "the first two cards really share one grid row (else this tests nothing)",
    testWindow.isNarrow
      ? new Set(rowTops).size === 4
      : rowTops[0] === rowTops[1],
  )

  const drag = async (setId: string, ontoId: string) => {
    const card = page.locator(
      `#playgrid li[data-set="${setId}"]`,
    )
    const onto = page.locator(
      `#playgrid li[data-set="${ontoId}"]`,
    )
    await card.hover()
    const from = defined(await card.boundingBox())
    const to = defined(await onto.boundingBox())
    const target = {
      x: to.x + to.width / 2,
      y: to.y + to.height / 2,
    }

    // The card's BOTTOM-LEFT — its meta line's dead space. Not the centre: that can be the
    // name (a link) or the Play button, and a press on either is deliberately not a drag.
    const startX = from.x + 12
    const startY = from.y + from.height - 10
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    // Several small steps, not one jump: the hook re-tests containment on every move, and a
    // single leap would prove nothing about the crossing.
    for (let attempt = 1; attempt <= 12; attempt++) {
      await page.mouse.move(
        startX + ((target.x - startX) * attempt) / 12,
        startY + ((target.y - startY) * attempt) / 12,
      )
      await page.waitForTimeout(20)
    }
    await page.mouse.up()
    await page.waitForTimeout(1200)
  }

  await drag("pool_mid", "q_alpha")

  ok(
    "the dragged card moved to the head of the grid",
    (await gridOrder())[0] === "pool_mid",
  )

  const after = await fileOrder()
  ok(
    "sets.yaml holds the new order",
    after[0] === "pool_mid",
  )
  // The regression a partial PATCH would cause: reorderSets appends anything it was not told
  // about, so sending a subset would push every other set to the END of the file.
  ok(
    "nothing got swept to the end of the file",
    after.length === 4 &&
      after.includes("pool_mid") &&
      after.includes("q_beta"),
  )

  // And it survives a reload — the write, not just the optimistic DOM.
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForSelector("#playgrid li[data-set]", {
    timeout: 20000,
  })
  ok(
    "the order survives a reload",
    (await gridOrder())[0] === "pool_mid",
  )

  // ---- and the whole length of the grid, last card to first ----
  const beforeLong = await gridOrder()
  await drag(
    beforeLong[3] as string,
    beforeLong[0] as string,
  )
  ok(
    "a drag from the last card to the first reorders too",
    (await gridOrder())[0] === beforeLong[3],
  )

  // ---- what a whole-card drag must NOT eat ----
  //
  // The card holds a link and a button, and making the card grabbable is exactly the change
  // that could swallow them. A press on either is deliberately not a drag, so both still
  // behave — this is the assertion that keeps "the whole card is the handle" honest.
  await page.goto(`http://localhost:${PORT}/overview`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#playgrid li[data-set]", {
    timeout: 20000,
  })

  await page
    .locator('#playgrid li[data-set="q_alpha"] .rowname')
    .click()
  await page.waitForTimeout(600)
  ok(
    "the name still navigates",
    page.url().endsWith("/q/q_alpha"),
  )

  await page.goto(`http://localhost:${PORT}/overview`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#playgrid li[data-set]", {
    timeout: 20000,
  })
  await page
    .locator('#playgrid li[data-set="q_alpha"] .playbtn')
    .click()
  await page.waitForTimeout(600)
  // `.playmenu` ALONE, and the two selectors that used to sit beside it were both wrong.
  // `#playmenu` is an id that exists nowhere in the app, and `[role="menu"]` matches the
  // header's `.hmenu-left` / `.hmenu-right`, which Header.tsx mounts in BOTH states so they
  // can transition — so the assertion passed on a page where nothing had been clicked, and
  // would have passed with the start button completely broken. `PlayMenu` returns null when
  // closed, so its own class is the honest handle; the row count is what proves it opened
  // rather than merely mounted.
  await page.waitForSelector(".playmenu", {
    timeout: 10000,
  })
  ok(
    "the start button still opens its menu",
    Boolean(await page.$(".playmenu")),
  )
  ok(
    "…and the menu has content, not just a box",
    (await page.$$eval(
      ".playmenu button, .playmenu p",
      (els) => els.length,
    )) > 0,
  )
} finally {
  await browser.close()
  if (server) killServer(server)
}
