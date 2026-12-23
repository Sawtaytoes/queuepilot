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
//   5. **Nothing is wider than the window** with the panel open, the modal and the panel included.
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
import {
  sidewaysOverflow,
  testWindow,
} from "./testWindow.js"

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
  const context = await browser.newContext(testWindow.page)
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
      name: "Bedtime 8:30 PM for Ada",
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
      name: "Bedtime 12:05 AM for Grace",
    })
    .waitFor()
  assert.equal(await bedtimeOf("grace"), "00:05")
  console.log("PASS 12:05 AM is stored as 00:05")

  // Re-opening shows the stored time, and offers to clear it.
  await page
    .getByRole("button", {
      name: "Bedtime 8:30 PM for Ada",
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

  // ── 5. it fits the window ────────────────────────────────────────────────────────────── //
  // With a bedtime again: that is the panel at its widest, with "No bedtime" as a third button.
  await fetch(`${server.base}/api/people/ada`, {
    body: JSON.stringify({ bedtime: "20:30" }),
    headers: { "Content-Type": "application/json" },
    method: "PATCH",
  })
  await openEditor(page)
  await page
    .getByRole("button", {
      name: "Bedtime 8:30 PM for Ada",
    })
    .click()
  await page.waitForSelector(
    '[data-testid="bedtimepanel-ada"]',
  )
  await page.waitForTimeout(400)
  assert.equal(await sidewaysOverflow(page), "")
  const overflow = await page.evaluate(() => {
    const modal = document.querySelector("#peoplemodal")
    const panel = document.querySelector(
      '[data-testid="bedtimepanel-ada"]',
    )
    return {
      modal: modal
        ? modal.scrollWidth - modal.clientWidth
        : 0,
      panelRight: panel?.getBoundingClientRect().right ?? 0,
      width: window.innerWidth,
    }
  })
  assert.ok(
    overflow.modal <= 0 &&
      overflow.panelRight <= overflow.width,
    `the open panel is wider than its modal or the window: ${JSON.stringify(overflow)}`,
  )
  await shoot(page, testWindow.name)
  console.log("PASS nothing is wider than the window")
  await context.close()

  console.log("person-bedtime-ui-test: all checks passed")
} finally {
  await browser.close()
  await killServer(server.child)
}
