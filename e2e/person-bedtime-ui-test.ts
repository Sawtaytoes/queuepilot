// THE BEDTIME FORM GATE — set, change, and clear a person's bedtime in the people editor.
//
// decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time. The route tests
// (`server/src/routes/peopleBedtimeRoutes.test.ts`) pin the HTTP contract; this pins the browser
// half they cannot see:
//
//   1. **Nothing is written until Save.** Moving a picker must not PATCH the person, or every TV
//      would see each step of a half-made choice.
//   2. **The pickers write the 24-hour value the TV reads.** 8:30 PM is stored as `20:30`, and
//      12:05 AM as `00:05`.
//   3. **The row names the bedtime**, so the roster shows who has one without opening a row.
//   4. **"No bedtime" clears it**, and a person with none is offered no such button.
//   5. **The Narrow View never scrolls sideways** with the panel open.
//
// The cast is the landing fixture's invented Ada, Grace and Linus. Plex is unreachable on purpose.
//
// Run:  PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers server/node_modules/.bin/tsx e2e/person-bedtime-ui-test.ts
//       Add `--shots` to write before/after-style PNGs into `__screenshots__/`.
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"

import { startFixtureServer } from "./fixture-server.js"
import { pickValue } from "./pick.js"
import type { Page } from "./playwright.js"
import { chromium } from "./playwright.js"
import {
  killServer,
  REPO_ROOT,
} from "./stubs/server-process.mjs"

const PORT = Number(process.env.BEDTIME_PORT ?? 18803)
const isShooting = process.argv.includes("--shots")
const OUT = path.join(REPO_ROOT, "__screenshots__")

type Roster = {
  people: { id: string; bedtime?: string | null }[]
}

const darkInit = () => {
  try {
    localStorage.setItem("charcuterie-scheme", "dark")
  } catch {
    /* light then */
  }
}

const server = await startFixtureServer(PORT, {
  groups: "landing.groups.yaml",
  people: "landing.people-mapping.yaml",
  queues: "landing.queues.yaml",
  sets: "landing.sets.yaml",
})
const browser = await chromium.launch()

const bedtimeOf = async (id: string) =>
  (
    (await (
      await fetch(`${server.base}/api/people`)
    ).json()) as Roster
  ).people.find((person) => person.id === id)?.bedtime ??
  null

const shoot = async (page: Page, name: string) => {
  if (!isShooting) return
  await fs.mkdir(OUT, { recursive: true })
  await page.screenshot({
    path: path.join(OUT, `bedtime-${name}.png`),
  })
}

const openEditor = async (page: Page) => {
  await page.goto(`${server.base}/people`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#people", { timeout: 60_000 })
  await page
    .getByRole("button", { name: "Edit people" })
    .click()
  await page.waitForSelector("#peoplemodal", {
    timeout: 15_000,
  })
  await page.waitForTimeout(600)
}

let patches = 0

try {
  const context = await browser.newContext({
    viewport: { height: 1000, width: 1420 },
  })
  await context.addInitScript(darkInit)
  const page = await context.newPage()
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      request.url().includes("/api/people/")
    )
      patches += 1
  })
  await openEditor(page)

  // ── 3. nobody has one yet, and the button says so ──────────────────────────────────── //
  const adaButton = page.getByRole("button", {
    name: "Bedtime for Ada: none",
  })
  assert.equal(
    await adaButton.count(),
    1,
    "Ada's row has no Bedtime button",
  )
  await adaButton.click()
  await page.waitForSelector(
    '[data-testid="bedtimepanel-ada"]',
  )
  assert.equal(
    await page
      .locator('[data-testid="bedtimepanel-ada"]')
      .getByRole("button", { name: "No bedtime" })
      .count(),
    0,
    "a person with no bedtime is offered No bedtime",
  )
  console.log(
    "PASS the row offers a bedtime and says there is none",
  )

  // ── 1 and 2. pick 8:30 PM; nothing is written until Save ────────────────────────────── //
  await pickValue(page, "#bedtime-hour-ada", "8")
  await pickValue(page, "#bedtime-minute-ada", "30")
  await pickValue(page, "#bedtime-meridiem-ada", "PM")
  await page.waitForTimeout(300)
  assert.equal(patches, 0, "a picker wrote before Save")
  assert.equal(await bedtimeOf("ada"), null)
  await shoot(page, "picking")
  console.log("PASS moving the pickers writes nothing")

  await page
    .getByRole("button", { name: "Save bedtime" })
    .click()
  await page.waitForSelector(
    '[data-testid="bedtimepanel-ada"]',
    { state: "detached" },
  )
  assert.equal(await bedtimeOf("ada"), "20:30")
  assert.equal(patches, 1)
  await page
    .getByRole("button", {
      name: "Bedtime for Ada: 8:30 PM",
    })
    .waitFor()
  console.log(
    "PASS Save stores 20:30 and the row says 8:30 PM",
  )

  // 12:05 AM is the one a 12-hour picker gets wrong.
  await page
    .getByRole("button", {
      name: "Bedtime for Grace: none",
    })
    .click()
  await pickValue(page, "#bedtime-hour-grace", "12")
  await pickValue(page, "#bedtime-minute-grace", "05")
  await pickValue(page, "#bedtime-meridiem-grace", "AM")
  await page
    .getByRole("button", { name: "Save bedtime" })
    .click()
  await page
    .getByRole("button", {
      name: "Bedtime for Grace: 12:05 AM",
    })
    .waitFor()
  assert.equal(await bedtimeOf("grace"), "00:05")
  console.log("PASS 12:05 AM is stored as 00:05")

  // Re-opening shows the stored time, and offers to clear it.
  await page
    .getByRole("button", {
      name: "Bedtime for Ada: 8:30 PM",
    })
    .click()
  await page.waitForSelector(
    '[data-testid="bedtimepanel-ada"]',
  )
  assert.match(
    (await page.textContent("#bedtime-hour-ada")) ?? "",
    /8/,
  )
  assert.match(
    (await page.textContent("#bedtime-minute-ada")) ?? "",
    /30/,
  )
  assert.equal(
    await page
      .getByRole("button", { name: "Save bedtime" })
      .isDisabled(),
    true,
    "Save is enabled with nothing changed",
  )
  await shoot(page, "editor")

  // ── 4. No bedtime clears it ──────────────────────────────────────────────────────────── //
  await page
    .getByRole("button", { name: "No bedtime" })
    .click()
  await page
    .getByRole("button", { name: "Bedtime for Ada: none" })
    .waitFor()
  assert.equal(await bedtimeOf("ada"), null)
  console.log("PASS No bedtime clears it")
  await context.close()

  // ── 5. the Narrow View ───────────────────────────────────────────────────────────────── //
  await fetch(`${server.base}/api/people/ada`, {
    body: JSON.stringify({ bedtime: "20:30" }),
    headers: { "Content-Type": "application/json" },
    method: "PATCH",
  })
  const narrowContext = await browser.newContext({
    deviceScaleFactor: 3.75,
    hasTouch: true,
    isMobile: true,
    viewport: { height: 824, width: 384 },
  })
  await narrowContext.addInitScript(darkInit)
  const narrow = await narrowContext.newPage()
  await openEditor(narrow)
  await narrow
    .getByRole("button", {
      name: "Bedtime for Ada: 8:30 PM",
    })
    .click()
  await narrow.waitForSelector(
    '[data-testid="bedtimepanel-ada"]',
  )
  await narrow.waitForTimeout(400)
  const overflow = await narrow.evaluate(() => {
    const modal = document.querySelector("#peoplemodal")
    const panel = document.querySelector(
      '[data-testid="bedtimepanel-ada"]',
    )
    const box = panel?.getBoundingClientRect()
    return {
      document:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      modal: modal
        ? modal.scrollWidth - modal.clientWidth
        : 0,
      panelRight: box ? box.right : 0,
      width: window.innerWidth,
    }
  })
  assert.ok(
    overflow.document <= 0 &&
      overflow.modal <= 0 &&
      overflow.panelRight <= overflow.width,
    `the Narrow View scrolls sideways: ${JSON.stringify(overflow)}`,
  )
  await shoot(narrow, "narrow")
  console.log(
    "PASS the Narrow View does not scroll sideways",
  )
  await narrowContext.close()

  console.log("person-bedtime-ui-test: all checks passed")
} finally {
  await browser.close()
  await killServer(server.child)
}
