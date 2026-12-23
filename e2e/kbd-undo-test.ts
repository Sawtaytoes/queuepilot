// Keyboard only: add from a queue's own search, add from the page's search, then undo and redo.
//
// It brings a stub Plex, and runs once in each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/kbd-undo-test.ts
import { ok, withPages } from "./pages-harness.js"
import {
  clickRedo,
  clickUndo,
  testWindow,
} from "./testWindow.js"

const PORT = Number(process.env.WEB_PORT || 18826)

await withPages(PORT, async ({ base, page, settled }) => {
  // Hold the provider-backed response after Undo. The store-only `/api/shelves` repaint must make
  // the change visible without waiting for this slower request (several seconds against live Plex).
  let held = Promise.resolve()
  await page.route("**/api/queues*", async (route) => {
    await held
    await route.continue()
  })
  await page.goto(`${base}/queues`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector(".shelf")

  // Keyboard add in queue view: type → ArrowDown x2 → Enter picks the 2nd result.
  await page.click('.shelf[data-set="bob"] .open')
  await page.waitForSelector("#queue:not([hidden])")
  const before = await page.$$eval(
    "#grid li.tile",
    (elements) => elements.length,
  )
  await page.fill("#search", "paper compass")
  await page.waitForSelector("#results.open li", {
    timeout: 15000,
  })
  // The SECOND row, whatever it is. This used to hardcode /2010/, which silently
  // stopped meaning "the second row" the day `collections=1` started returning a
  // "Clash of the Titans Collection" row above the two films — the assertion has been
  // red on main since, testing the search's result ORDER rather than the arrow keys.
  const secondRowTxt = await page.$$eval(
    "#results li",
    (ls) => ls[1]?.textContent ?? "",
  )
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  const activeTxt = await page.textContent(
    "#results li.active",
  )
  await page.keyboard.press("Enter")
  await page.waitForFunction(
    (tileCount) =>
      document.querySelectorAll("#grid li.tile").length ===
      tileCount + 1,
    before,
    { timeout: 30000 },
  )
  ok(
    `keyboard add picked highlighted row (${(activeTxt ?? "").trim().slice(0, 30)}…)`,
    Boolean(secondRowTxt) && activeTxt === secondRowTxt,
  )

  // Header search keyboard: Enter opens Add-to menu, arrows walk it, Enter adds.
  // The phone has no Back button in the header; there it is the browser's own Back.
  if (testWindow.isNarrow) await page.goBack()
  else await page.click("#back")
  await page.waitForSelector("#home:not([hidden]) .shelf")
  await page.fill("#gsearch", "quiet ferry")
  await page.waitForSelector("#gresults.open li", {
    timeout: 15000,
  })
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter") // opens menu, focuses first queue button
  // NOT `#gresults .addtomenu`: the Add-to menu is a Charcuterie `Menu` and its panel is a
  // portal child of <body>, so it is inside the results on screen and outside them in the DOM.
  await page.waitForSelector('.addtomenu [role="menuitem"]')
  const isFocusInMenu = await page.evaluate(
    () =>
      document.activeElement?.closest(".addtomenu") != null,
  )
  ok(
    "Enter opens Add-to menu with focus inside",
    isFocusInMenu,
  )
  await page.keyboard.press("Enter") // native button activation = add to first queue
  await page.waitForFunction(
    () =>
      document
        .querySelector("#status")
        ?.textContent?.includes("Added"),
    undefined,
    { timeout: 20000 },
  )
  ok("menu Enter adds", true)

  // Close the search so the deferred background refresh applies, then read the count.
  await page.keyboard.press("Escape")
  await page.click("#heading")
  await page.waitForFunction(
    () => {
      const undo =
        document.querySelector<HTMLButtonElement>("#undo")
      return undo !== null && !undo.disabled
    },
    undefined,
    { timeout: 15000 },
  )
  // The deferred refresh is what puts both added titles in the count.
  const kcount = String(before + 2)
  await page.waitForFunction(
    (countText) =>
      document.querySelector('.shelf[data-set="bob"] .sec')
        ?.textContent === countText,
    kcount,
    { timeout: 15000 },
  )
  await settled()
  const { promise, resolve: release } =
    Promise.withResolvers<void>()
  held = promise
  await clickUndo(page)
  await page.waitForFunction(
    (countText) =>
      document.querySelector('.shelf[data-set="bob"] .sec')
        ?.textContent === String(Number(countText) - 1),
    kcount,
    { timeout: 15000 },
  )
  ok(
    "undo repaints before provider resolution finishes",
    true,
  )
  release()
  await page.waitForFunction(
    () => {
      const redo =
        document.querySelector<HTMLButtonElement>("#redo")
      return redo !== null && !redo.disabled
    },
    undefined,
    { timeout: 15000 },
  )
  await clickRedo(page)
  await page.waitForFunction(
    (countText) =>
      document.querySelector('.shelf[data-set="bob"] .sec')
        ?.textContent === countText,
    kcount,
    { timeout: 30000 },
  )
  ok("redo restores it", true)
})
