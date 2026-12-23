// THE MERGE EDITOR, from the card to the table and back.
//
// `server/src/store/db/boardgameMerge.test.ts` pins what a merge and a split do to the rows, and
// that a sync keeps them. This is the other half: that the screen asks for what the person chose,
// says what a split will do before it is saved, and writes nothing until Save.
//
// Self-contained: its own server, its own invented shelf, and nothing outside this machine.
//
// Run:  PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
//         server/node_modules/.bin/tsx e2e/merge-editor-test.ts   (repo root)
import { DatabaseSync } from "node:sqlite"

import {
  startBoardGameServer,
  stopBoardGameServer,
} from "./board-game-play-harness.js"
import { dressShelf } from "./merge-editor-harness.js"
import { chromium } from "./playwright.js"
import {
  sidewaysOverflow,
  testWindow,
} from "./testWindow.js"

const PORT = 18861
const ok = (
  name: string,
  isPass: boolean,
  extra = "",
): void => {
  console.log(
    `${isPass ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`,
  )
  if (!isPass) process.exitCode = 1
}

const server = await startBoardGameServer(PORT)
const browser = await chromium.launch()

/** The book of record itself. What the screen says is not the evidence here. */
const rows = <T>(sql: string): T[] => {
  const db = new DatabaseSync(server.storePath, {
    readOnly: true,
  })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}
const boxesOf = (gameId: string) =>
  rows<{ label: string }>(
    `SELECT label FROM board_game_boxes WHERE game_id = '${gameId}' ORDER BY label`,
  )
    .map((row) => row.label)
    .join(", ")
const playsOf = (gameId: string) =>
  rows<{ id: string }>(
    `SELECT id FROM board_game_plays WHERE game_id = '${gameId}' ORDER BY id`,
  )
    .map((row) => row.id)
    .join(", ")
const gameRow = (gameId: string) =>
  rows<{
    bgg_id: string
    cover: string | null
    name: string
  }>(
    `SELECT name, bgg_id, COALESCE(o.image_path, g.image_path) AS cover FROM board_games g
       LEFT JOIN board_game_overrides o ON o.game_id = g.id WHERE g.id = '${gameId}'`,
  )[0]

try {
  await dressShelf(server, browser)
  const page = await browser.newPage(testWindow.page)
  page.on("pageerror", (error) => {
    ok("no script error", false, error.message)
  })

  const openEditor = async (gameId: string) => {
    await page.click(`#bg-${gameId}-merge`)
    await page.waitForSelector("#mergemodal[data-open]", {
      timeout: 15000,
    })
    await page.waitForTimeout(400)
  }
  const closed = () =>
    page.waitForSelector("#mergemodal", {
      state: "detached",
      timeout: 15000,
    })
  const save = async () => {
    await page.click("#merge-save")
    await closed()
    await page.waitForTimeout(500)
  }
  const canSave = () =>
    page.$eval(
      "#merge-save",
      (el) =>
        !(el as HTMLButtonElement).disabled &&
        el.getAttribute("aria-disabled") !== "true",
    )
  const choose = (section: string, label: string) =>
    page.click(
      `#merge-${section} [role="radio"]:has-text("${label}")`,
    )

  await page.goto(`${server.base}/board-game-collection`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#collection-grid", {
    timeout: 30000,
  })

  // ── 1. It opens on what the game is now, and Cancel writes nothing ──────────────── //
  await openEditor("harbour-lantern")
  ok(
    "the name is the game's own",
    (await page.inputValue("#merge-name")) ===
      "Harbour Lantern",
  )
  ok("nothing to save yet", !(await canSave()))
  const overflow = await sidewaysOverflow(page)
  ok(
    "the editor fits its window",
    overflow === "",
    overflow,
  )

  await page.fill("#merge-name", "Somewhere Else")
  ok("a new name can be saved", await canSave())
  await page.click(
    '#mergemodal .modalbtns button:has-text("Cancel")',
  )
  await closed()
  ok(
    "Cancel writes nothing",
    gameRow("harbour-lantern")?.name === "Harbour Lantern",
  )

  // ── 2. Add a game and rename the result, in one save ────────────────────────────── //
  await openEditor("harbour-lantern")
  await page.fill("#merge-name", "Night Harbour")
  await page.click("#merge-add-games")
  await page.waitForSelector('[role="option"]', {
    timeout: 10000,
  })
  const offered = await page.$$eval(
    '[role="option"]',
    (list) =>
      list.map((el) =>
        (el.textContent ?? "").replace("✓", "").trim(),
      ),
  )
  ok(
    "it offers every other game, and not this one",
    offered.join(", ") ===
      "Amber Signal, Quarry Duel, Tidewright",
    offered.join(", "),
  )
  await page.click(
    '[role="option"]:has-text("Quarry Duel")',
  )
  await page.keyboard.press("Escape")
  await page.waitForTimeout(300)
  ok(
    "Escape closes the list and not the editor",
    (await page.$("#mergemodal")) !== null,
  )
  await save()

  ok(
    "the boxes are one game",
    boxesOf("harbour-lantern") ===
      "Harbour Lantern, Harbour Lantern: Night Watch, Harbour Lantern: Promo Cards, Quarry Duel",
    boxesOf("harbour-lantern"),
  )
  ok(
    "🐞 THE PLAY CAME WITH IT",
    playsOf("harbour-lantern") === "play-1",
    playsOf("harbour-lantern"),
  )
  ok(
    "and so did who knows the rules",
    rows<{ person_id: string }>(
      "SELECT person_id FROM board_game_known_how WHERE game_id = 'harbour-lantern'",
    )[0]?.person_id === "ada",
  )
  ok(
    "the card it was has gone, without a reload",
    (await page.$("#bg-quarry-duel")) === null,
  )
  await page.fill("#collection-search", "quarry")
  await page.waitForTimeout(300)
  const foundNames = await page.$$eval(
    "#collection-grid > li h3",
    (list) =>
      list.map((el) => el.textContent?.trim() ?? ""),
  )
  ok(
    "and its box still finds the combined game",
    foundNames.join(", ") === "Night Harbour",
    foundNames.join(", "),
  )
  await page.fill("#collection-search", "")

  // ── 3. The listing and the cover ────────────────────────────────────────────────── //
  await openEditor("harbour-lantern")
  const noPicture = await page.$eval(
    '#merge-cover [role="radio"]:has-text("Promo Cards")',
    (el) =>
      `${el.getAttribute("aria-disabled") ?? (el as HTMLButtonElement).disabled} ${el.textContent}`,
  )
  ok(
    "a box with no picture says so and cannot be the cover",
    noPicture.startsWith("true") &&
      noPicture.includes("No picture"),
    noPicture,
  )
  await choose("listing", "Night Watch")
  await choose("cover", "Quarry Duel")
  await save()
  const dressed = gameRow("harbour-lantern")
  ok(
    "the chosen box is the listing",
    dressed?.bgg_id === "100011",
    dressed?.bgg_id,
  )
  ok(
    "and another box is the cover",
    dressed?.cover === "/images/quarry-duel.png",
    String(dressed?.cover),
  )

  await openEditor("harbour-lantern")
  const chosen = await page.$$eval(
    '#mergemodal [role="radio"][aria-checked="true"]',
    (list) =>
      list.map((el) => el.textContent?.trim() ?? ""),
  )
  ok(
    "opened again, it shows both choices",
    chosen.length === 2 &&
      chosen[0]?.includes("Night Watch") === true &&
      chosen[1]?.includes("Quarry Duel") === true,
    chosen.join(" | "),
  )

  // ── 3b. The radios show what will be saved, also when the choice came from the box below ─ //
  const listingShown = async () =>
    (
      await page.$$eval(
        '#merge-listing [role="radio"][aria-checked="true"]',
        (list) =>
          list.map((el) => el.textContent?.trim() ?? ""),
      )
    ).join(" | ")
  const listingLabels = () =>
    page.$$eval('#merge-listing [role="radio"]', (list) =>
      list.map((el) => el.textContent?.trim() ?? ""),
    )
  const paste = async (listing: string) => {
    await page.fill("#merge-listing-search", listing)
    await page.focus("#merge-listing-search")
    await page.keyboard.press("Enter")
    await page.waitForTimeout(300)
  }
  await paste("100001")
  ok(
    "a pasted number that an owned box carries checks that box",
    (await listingShown()) === "Harbour Lantern",
    await listingShown(),
  )
  await page.click(
    '[aria-label="Split out: Harbour Lantern: Night Watch"]',
  )
  await paste("100011")
  ok(
    "and the listing of a box being split out can be kept",
    (await listingShown()) === "Listing 100011",
    await listingShown(),
  )
  await page.click(
    '[aria-label="Keep: Harbour Lantern: Night Watch"]',
  )
  await page.waitForTimeout(300)
  ok(
    "and once the box is kept, the box is the listing and nothing is offered twice",
    (await listingShown()) ===
      "Harbour Lantern: Night Watch" &&
      (await page.$$('#merge-listing [role="radio"]'))
        .length === new Set(await listingLabels()).size &&
      !(await listingLabels()).includes("Listing 100011"),
    (await listingLabels()).join(" | "),
  )
  await page.click(
    '[aria-label="Split out: Harbour Lantern: Night Watch"]',
  )
  await page.waitForTimeout(300)
  ok(
    "split out again, the box takes its listing with it",
    (await listingShown()) === "Harbour Lantern" &&
      !(await listingLabels()).includes("Listing 100011"),
    (await listingLabels()).join(" | "),
  )
  await page.click(
    '[aria-label="Keep: Harbour Lantern: Night Watch"]',
  )
  await page.waitForTimeout(300)

  // ── 4. A pasted link, and Enter in its box does not save the form ───────────────── //
  await paste(
    "https://boardgamegeek.com/boardgame/900001/night-harbour",
  )
  ok(
    "a pasted link becomes the chosen listing, and the editor stays open",
    (await listingShown()) === "Listing 900001",
    await listingShown(),
  )

  // ── 5. Split it back out ────────────────────────────────────────────────────────── //
  await page.click('[aria-label="Split out: Quarry Duel"]')
  await page.waitForTimeout(300)
  const note = await page.$eval(
    "#merge-boxes li[data-split] .subhint",
    (el) => el.textContent?.trim() ?? "",
  )
  ok(
    "it says what will happen before it is saved",
    note === "Comes back as “Quarry Duel” with its play.",
    note,
  )
  ok(
    "a split box is not offered as the cover",
    (await page.$(
      '#merge-cover [role="radio"]:has-text("Quarry Duel")',
    )) === null,
  )
  await save()
  ok(
    "the box is its own game again",
    boxesOf("quarry-duel") === "Quarry Duel",
    boxesOf("quarry-duel"),
  )
  ok(
    "🐞 AND ITS PLAY WENT BACK WITH IT",
    playsOf("quarry-duel") === "play-1" &&
      playsOf("harbour-lantern") === "",
    `${playsOf("quarry-duel")} | ${playsOf("harbour-lantern")}`,
  )
  const left = gameRow("harbour-lantern")
  ok(
    "the game that is left keeps its name and the new listing",
    left?.name === "Night Harbour" &&
      left.bgg_id === "900001",
    JSON.stringify(left),
  )
  ok(
    "and has no cover of its own until that listing has a picture",
    left?.cover === null,
    String(left?.cover),
  )
  ok(
    "its card is back on the shelf",
    (await page.$("#bg-quarry-duel")) !== null,
  )

  // ── 6. The last box stays ───────────────────────────────────────────────────────── //
  await openEditor("quarry-duel")
  ok(
    "a game's only box cannot be split out",
    await page.$eval(
      '[aria-label="Split out: Quarry Duel"]',
      (el) =>
        (el as HTMLButtonElement).disabled ||
        el.getAttribute("aria-disabled") === "true",
    ),
  )
} finally {
  await browser.close()
  stopBoardGameServer(server)
}
