// The Queues page: what a shelf says, the toolbar, and a queue's whole life from the page.
//
// It took over the claims of `ui-test`, and those of `channels-test` that are about this page. Both
// needed the household's Plex, so CI never ran them. This one brings a stub Plex, and runs once in
// each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/queues-page-test.ts
import {
  eventually,
  ok,
  status,
  withPages,
} from "./pages-harness.js"
import { testWindow } from "./testWindow.js"

const PORT = Number(process.env.WEB_PORT || 18820)

interface SetsResponse {
  sets: { id: string; label: string }[]
}

await withPages(PORT, async ({ base, page }) => {
  const labelOf = async (id: string) =>
    (
      (await (
        await fetch(`${base}/api/sets`)
      ).json()) as SetsResponse
    ).sets.find((set) => set.id === id)?.label
  const shelf = (id: string) =>
    page.locator(`.shelf[data-set="${id}"]`)
  const isOnScreen = (id: string) => shelf(id).isVisible()
  const search = async (words: string) => {
    await page.fill("#gsearch", words)
    await page.waitForSelector("#gresults.open li", {
      timeout: 15000,
    })
    await page
      .locator('#gresults li [data-testid="results-addto"]')
      .first()
      .click()
    await page.waitForSelector(".addtomenu")
  }

  // ── The overview, which is where a queue is started ──────────────────────────────────── //
  await page.goto(`${base}/overview`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#playgrid li[data-set]", {
    timeout: 30000,
  })
  const kinds = await page.$$eval(
    "#playgrid li[data-set]",
    (cards) =>
      cards.map(
        (card) =>
          `${(card as HTMLElement).dataset.set} ${card.querySelector(".cardkind")?.textContent?.toLowerCase()}`,
      ),
  )
  ok(
    "each overview card is named Picks or Rules, and a random-pool queue is Picks too",
    kinds.join() ===
      "bob picks,bob_alice picks,bob_anime picks,family_anime picks,bob_docs picks,younger rules,movies_rewatch rules",
    kinds,
  )
  ok(
    "each of them can be started there",
    (await page
      .locator("#playgrid li[data-set] .playbtn")
      .count()) === kinds.length,
  )
  ok(
    "the overview draws no posters",
    (await page.locator("#play .tile").count()) === 0,
  )

  // ── What a shelf says ────────────────────────────────────────────────────────────────── //
  await page.click("#goqueues")
  await page.waitForSelector("#shelves .shelf", {
    timeout: 30000,
  })
  const picks = await page.$$eval(
    "#shelves .shelf",
    (shelves) =>
      shelves.map(
        (one) => (one as HTMLElement).dataset.set,
      ),
  )
  ok(
    "every Picks queue has a shelf, whichever lane it uses, and no Rules queue is among them",
    picks.join() ===
      "bob,bob_alice,bob_anime,family_anime,bob_docs",
    picks,
  )
  ok(
    "there is no Refresh button, because the page refreshes itself",
    (await page.locator("#refresh").count()) === 0,
  )
  const laneOf = (id: string) =>
    shelf(id).locator(".lanes-sec").innerText()
  ok(
    "a shelf names its lane",
    (await laneOf("bob")) === "priority queue" &&
      (await laneOf("bob_anime")) === "random pool",
    [await laneOf("bob"), await laneOf("bob_anime")],
  )
  ok(
    "an empty queue is in no lane, and says that it is empty",
    (await laneOf("bob_docs")) === "Empty queue",
    await laneOf("bob_docs"),
  )
  await shelf("bob").locator("[data-person-face]").waitFor()
  ok(
    "a shelf heading shows who it is for, without the provider and without a chevron",
    (await shelf("bob").locator(".qprovider").count()) ===
      0 &&
      (await shelf("bob").locator("h2 .chev").count()) ===
        0,
  )
  ok(
    "a shelf can be started from here",
    await shelf("bob").locator(".shelfplay").isVisible(),
  )

  // ── The toolbar ──────────────────────────────────────────────────────────────────────── //
  ok(
    "the toolbar is part of the page, and not of the header",
    (await page.locator("#home #tools").isVisible()) &&
      (await page.locator("#apphead #tools").count()) === 0,
  )
  ok(
    "it has no link to Rules and no position picker",
    (await page
      .locator("#channelslink, #gaddpos")
      .count()) === 0,
  )

  const isCollapsed = () =>
    page.$$eval(".shelf", (shelves) =>
      shelves.map((one) =>
        one.classList.contains("collapsed"),
      ),
    )
  const collapseAll = page.locator("#collapseall")
  ok(
    "on a first visit every shelf is closed, and the button says Expand all",
    (await isCollapsed()).every(Boolean) &&
      (await collapseAll.innerText()) === "Expand all",
  )
  await collapseAll.click()
  ok(
    "Expand all opens every shelf, and then says Collapse all",
    !(await isCollapsed()).some(Boolean) &&
      (await collapseAll.innerText()) === "Collapse all",
  )
  await collapseAll.click()
  ok(
    "Collapse all closes them again",
    (await isCollapsed()).every(Boolean),
  )

  await page.fill("#qfilter", "anime")
  await eventually(
    "the filter keeps the queues with that name, and only those",
    async () =>
      (await isOnScreen("bob_anime")) &&
      (await isOnScreen("family_anime")) &&
      !(await isOnScreen("bob")) &&
      !(await isOnScreen("younger")),
  )
  const clear = page
    .locator(".queue-filter")
    .getByRole("button", { name: "Clear search" })
  const clearBox = await clear.boundingBox()
  const buttonBox = await page
    .locator("#newqueue")
    .boundingBox()
  ok(
    "the filter's clear button is as easy to hit as the buttons beside it",
    clearBox !== null &&
      buttonBox !== null &&
      Math.min(clearBox.width, clearBox.height) >=
        buttonBox.height,
    { buttonBox, clearBox },
  )
  await clear.click()
  ok(
    "it empties the field and puts the cursor back in it",
    (await page.inputValue("#qfilter")) === "" &&
      (await page.evaluate(
        () => document.activeElement?.id,
      )) === "qfilter",
  )

  // ── A queue's whole life ─────────────────────────────────────────────────────────────── //
  await search("tiny clockwork")
  ok(
    "a title that no queue can hold says so, instead of an empty menu",
    /No queue includes “Shorts”/.test(
      await page.innerText(".addtomenu"),
    ),
  )
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")

  await page.click("#newqueue")
  await page
    .locator("#queue-type-modal button", {
      hasText: "Picks",
    })
    .click()
  await page.fill("#set-label", "Bob — Shorts")
  await page.check('#set-blocks .libs input[value="15"]')
  await page.click("#set-save")
  await shelf("bob_shorts").waitFor({ timeout: 20000 })
  ok("a new queue gets its shelf", true)

  await search("tiny clockwork")
  const offered = page.locator(
    '.addtomenu [role="menuitem"]',
  )
  ok(
    "the menu now offers the new queue, and only that one",
    (await offered.count()) === 1 &&
      (await offered.first().innerText()).startsWith(
        "Bob — Shorts",
      ),
    await offered.allInnerTexts(),
  )
  await offered.first().click()
  await eventually("the title is added", async () =>
    /^Added “Tiny Clockwork”/.test(await status(page)),
  )
  ok(
    "the results stay open for the next title",
    await page.locator("#gresults.open").isVisible(),
  )
  await page.keyboard.press("Escape")
  await eventually(
    "the shelf counts the title",
    async () =>
      (await shelf("bob_shorts")
        .locator(".sec")
        .innerText()) === "1",
  )

  await shelf("bob_shorts").locator(".shelfedit").click()
  ok(
    "the queue form shows the ID that cards and buttons use",
    /id: bob_shorts/.test(
      await page.innerText("#set-idnote"),
    ),
  )
  await page.fill("#set-label", "Bob — Short Films")
  await page.click("#set-save")
  await eventually(
    "a new name keeps the ID",
    async () =>
      (await labelOf("bob_shorts")) ===
        "Bob — Short Films" &&
      (await isOnScreen("bob_shorts")),
  )

  page.on("dialog", (dialog) => void dialog.accept())
  await shelf("bob_shorts").locator(".shelfedit").click()
  await page.click("#set-delete")
  await eventually(
    "Delete removes the queue and its shelf",
    async () =>
      (await shelf("bob_shorts").count()) === 0 &&
      (await labelOf("bob_shorts")) === undefined,
  )

  // ── The queue's own page ─────────────────────────────────────────────────────────────── //
  await shelf("bob").locator("a.open").click()
  await page.waitForSelector("#grid-priority li.tile", {
    timeout: 20000,
  })
  ok(
    "a queue has its own page, without the toolbar",
    await page
      .locator("#tools")
      .isVisible()
      .then((isShown) => !isShown),
  )
  ok(
    "it can be started and configured from there",
    (await page.locator("#qplay").isVisible()) &&
      (await page.locator("#qconfigure").isVisible()),
  )

  // The phone hides the pen, and there the heading itself is the button.
  await page.click(
    testWindow.isNarrow
      ? "#heading .heading-rename"
      : "#editname",
  )
  await page.fill("#heading input", "Renamed by a test")
  await page.keyboard.press("Enter")
  await eventually(
    "a rename is reported",
    async () => (await status(page)) === "Renamed",
  )
  ok(
    "the server and the heading have the new name",
    (await labelOf("bob")) === "Renamed by a test" &&
      (await page.innerText("#heading")).trim() ===
        "Renamed by a test",
  )
  await eventually(
    "the message goes away by itself",
    async () => (await status(page)) === "",
    8000,
  )

  await page.goto(`${base}/q/bob_anime`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#search")
  const isChannelMode = () =>
    page.evaluate(() =>
      document.body.classList.contains("channel-mode"),
    )
  await eventually(
    "a random-pool queue opens without the ordering controls",
    async () =>
      (await isChannelMode()) &&
      (await page.$$eval(
        "#queue .addpos",
        (controls) =>
          controls.length > 0 &&
          controls.every(
            (one) =>
              getComputedStyle(one).display === "none",
          ),
      )),
  )
  ok(
    "it says that its order is random, and calls itself a pool",
    /random order/.test(await page.innerText("#sub")) &&
      /this pool's/.test(
        (await page.getAttribute(
          "#search",
          "placeholder",
        )) ?? "",
      ),
  )
})
