// THE TIMER OF A BOARD GAME, from Start to the row in the play log.
//
// `server/src/store/db/boardgameRunning.test.ts` pins the clock and what each change writes. This
// is the other half: that the page shows the same game after a reload, on a second page, and after
// the SERVER was stopped and started, that a second start and a forgotten game ask instead of
// guessing, and that what lands in the table is the people and the time a person confirmed.
//
// Self-contained: its own server, its own invented shelf, and nothing outside this machine.
//
// Run:  PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
//         server/node_modules/.bin/tsx e2e/running-game-test.ts   (repo root)
import { DatabaseSync } from "node:sqlite"

import {
  restartBoardGameServer,
  startBoardGameServer,
  stopBoardGameServer,
} from "./board-game-play-harness.js"
import { pickValue } from "./pick.js"
import { chromium, type Page } from "./playwright.js"
import {
  sidewaysOverflow,
  testWindow,
} from "./testWindow.js"

const PORT = 18863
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

let server = await startBoardGameServer(PORT)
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
const playsOf = (gameId: string) =>
  rows<{ people: string | null; seconds: number | null }>(
    `SELECT duration_seconds AS seconds,
            (SELECT group_concat(person_id) FROM board_game_play_people WHERE play_id = p.id) AS people
       FROM board_game_plays p WHERE game_id = '${gameId}'`,
  )
const runningId = () =>
  rows<{ id: string }>("SELECT id FROM board_game_running")
    .map((row) => row.id)
    .join(", ")
const claimCount = () =>
  rows("SELECT * FROM board_game_known_how").length

const textOf = (page: Page, selector: string) =>
  page.$eval(selector, (el) =>
    (el.textContent ?? "").replace(/\s+/g, " ").trim(),
  )
/** Wait for words, because the live channel brings them. "" when they never came. */
const waitText = async (
  page: Page,
  selector: string,
  words: string,
) => {
  await page
    .waitForFunction(
      ([where, what]) =>
        document
          .querySelector(where as string)
          ?.textContent?.includes(what as string),
      [selector, words],
      { timeout: 10000 },
    )
    .catch(() => null)
  return (await page.$(selector))
    ? textOf(page, selector)
    : ""
}
const gone = (page: Page, selector: string) =>
  page
    .waitForSelector(selector, {
      state: "detached",
      timeout: 10000,
    })
    .then(
      () => true,
      () => false,
    )

try {
  const page = await browser.newPage(testWindow.page)
  const other = await browser.newPage(testWindow.page)
  for (const one of [page, other])
    one.on("pageerror", (error) => {
      ok("no script error", false, error.message)
    })

  const openShelf = async () => {
    await page.goto(
      `${server.base}/collection/board-games`,
      { waitUntil: "domcontentloaded" },
    )
    await page.waitForSelector("#collection-grid", {
      timeout: 30000,
    })
  }
  const startGame = async (
    gameId: string,
    personIds: string[],
  ) => {
    await page.click(`#bg-${gameId}-start`)
    for (const id of personIds)
      await page.click(
        `#bg-${gameId}-people input[value="${id}"]`,
      )
    const label = await textOf(page, `#bg-${gameId}-begin`)
    await page.click(`#bg-${gameId}-begin`)
    await page.waitForSelector("#running-game", {
      timeout: 10000,
    })
    return label
  }

  // ── 1. Start, with the people ───────────────────────────────────────────────────── //
  await openShelf()
  await other.goto(`${server.base}/people`, {
    waitUntil: "domcontentloaded",
  })
  const claimsBefore = claimCount()
  const label = await startGame("harbour-lantern", [
    "ada",
    "grace",
  ])
  ok(
    "Start asks who is playing and counts them",
    label === "Start · 2 people",
    label,
  )
  const bar = await textOf(page, "#running-game-what")
  ok(
    "the bar names the game and the people",
    bar === "Playing: Harbour Lantern · 2 people",
    bar,
  )
  ok(
    "nothing is logged by a start",
    playsOf("harbour-lantern").length === 0,
  )
  const id = runningId()

  // ── 2. The same game everywhere ─────────────────────────────────────────────────── //
  ok(
    "another page that was open already shows it",
    (
      await waitText(
        other,
        "#running-game-what",
        "Harbour Lantern",
      )
    ).startsWith("Playing: Harbour Lantern"),
  )
  const clock = (where: Page) =>
    textOf(where, "#running-game .rgbar-clock")
  const early = await clock(page)
  await page.waitForTimeout(2200)
  ok(
    "the clock counts",
    (await clock(page)) > early,
    `${early} then ${await clock(page)}`,
  )

  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForSelector("#collection-grid", {
    timeout: 30000,
  })
  ok(
    "it is there after a reload",
    (
      await waitText(page, "#running-game-what", "Harbour")
    ).includes("2 people"),
  )

  server = await restartBoardGameServer(server)
  await openShelf()
  const after = await waitText(
    page,
    "#running-game-what",
    "Harbour",
  )
  ok(
    "and after the server was stopped and started",
    after.includes("2 people") &&
      runningId() === id &&
      (await clock(page)) > early,
    `${after} ${await clock(page)}`,
  )
  await other.reload({ waitUntil: "domcontentloaded" })
  await other.waitForSelector("#running-game", {
    timeout: 15000,
  })

  // ── 3. Its own card, and a second game ──────────────────────────────────────────── //
  ok(
    "the card of the running game cannot log it a second time",
    (await page.$("#bg-harbour-lantern-played")) === null &&
      (await page.$("#bg-harbour-lantern-end")) !== null,
  )
  await page.click("#bg-quarry-duel-start")
  const blocked = await textOf(
    page,
    "#bg-quarry-duel-blocked",
  )
  ok(
    "a second start says which game still runs",
    blocked === "Harbour Lantern is still running.",
    blocked,
  )
  await page.click("#bg-quarry-duel-cancel")
  ok("and starts nothing", runningId() === id)
  const overflow = await sidewaysOverflow(page)
  ok("the bar and the card fit", overflow === "", overflow)

  // ── 4. Pause on one page, seen on the other ─────────────────────────────────────── //
  await other.click("#running-game-pause")
  ok(
    "a pause on one page shows on the other",
    (
      await waitText(page, "#running-game-what", "Paused")
    ).startsWith("Paused: Harbour Lantern"),
  )
  const stopped = await clock(page)
  await page.waitForTimeout(1600)
  ok(
    "and the clock stands still",
    (await clock(page)) === stopped,
    stopped,
  )
  await page.click("#running-game-pause")
  await waitText(page, "#running-game-what", "Playing")

  // ── 5. End ──────────────────────────────────────────────────────────────────────── //
  await page.click("#bg-harbour-lantern-end")
  await page.waitForSelector("#endgamemodal", {
    timeout: 15000,
  })
  ok(
    "a game that just ran asks for nothing",
    (await page.$('[data-testid="endgame-hour"]')) === null,
  )
  await page.click("#endgame-earlier")
  ok(
    "and the time can still be corrected",
    (await page.$('[data-testid="endgame-hour"]')) !== null,
  )
  await page.click("#endgame-keep")
  await gone(page, "#endgamemodal")
  ok(
    "Keep playing ends nothing",
    runningId() === id &&
      playsOf("harbour-lantern").length === 0,
  )
  await page.click("#running-game-end")
  await page.waitForSelector("#endgame-log")
  await page.route("**/running/*/end", (route) =>
    route.fulfill({
      json: { error: "invented" },
      status: 500,
    }),
  )
  await page.click("#endgame-log")
  const refused = await waitText(
    page,
    "#endgame-problem",
    "Could not log",
  )
  ok(
    "an End that fails says so in the dialog, and the game runs on",
    refused.includes("invented") && runningId() === id,
    refused,
  )
  await page.unroute("**/running/*/end")
  await page.click("#endgame-log")
  await page.waitForSelector("#endgame-result", {
    timeout: 15000,
  })
  const result = await textOf(page, "#endgame-result")
  ok(
    "the result names the people and the time",
    result.startsWith("Logged for Ada, Grace. Play time"),
    result,
  )
  const [play, ...more] = playsOf("harbour-lantern")
  ok(
    "ONE play, with the people from the start and the time played",
    more.length === 0 &&
      play?.people === "ada,grace" &&
      (play.seconds ?? 0) >= 4 &&
      (play.seconds ?? 0) < 120,
    JSON.stringify(play),
  )
  ok(
    "the game is off every page",
    (await gone(page, "#running-game")) &&
      (await gone(other, "#running-game")),
  )
  const shelfLine = "#bg-harbour-lantern"
  ok(
    "the card behind it says who knows the rules now",
    (
      await waitText(
        page,
        shelfLine,
        "Knows the rules: Ada, Grace",
      )
    ).includes("Knows the rules: Ada, Grace"),
  )
  await page.click("#endgame-undo")
  await gone(page, "#endgame-undo")
  ok(
    "and stops saying so after Undo",
    await page
      .waitForFunction(
        (selector) =>
          !document
            .querySelector(selector)
            ?.textContent?.includes("Knows the rules"),
        shelfLine,
        { timeout: 10000 },
      )
      .then(
        () => true,
        () => false,
      ),
  )
  ok(
    "Undo takes back who knows the rules, as after We played this",
    claimCount() === claimsBefore,
  )
  await page.click("#endgame-close")
  await gone(page, "#endgamemodal")
  const average = await waitText(
    page,
    "#bg-harbour-lantern-average",
    "timed play",
  )
  ok(
    "the card says the average and how many plays it is from",
    average ===
      "Average play time less than 1 min · 1 timed play",
    average,
  )
  ok(
    "a play that nobody timed makes no average",
    (await page.$("#bg-quarry-duel-average")) === null &&
      playsOf("quarry-duel")[0]?.seconds === null,
  )

  // ── 6. Somebody forgot to press End ─────────────────────────────────────────────── //
  await startGame("tidewright", ["linus"])
  // On the minute, because the pickers are.
  const startedAt = new Date(Date.now() - 14 * 3_600_000)
  startedAt.setSeconds(0, 0)
  const db = new DatabaseSync(server.storePath)
  db.exec("PRAGMA busy_timeout = 5000")
  db.prepare(
    "UPDATE board_game_running SET started_at = ?",
  ).run(startedAt.toISOString())
  db.close()
  await openShelf()
  const asks = await waitText(
    page,
    "#running-game-what",
    "Tidewright",
  )
  ok(
    "a forgotten game is still there, unlogged, and asks when it ended",
    /^Tidewright has been running for 14 h( 1 min)?\. When did it end\?$/.test(
      asks ?? "",
    ) && playsOf("tidewright").length === 0,
    asks,
  )
  const card = await textOf(page, "#bg-tidewright-running")
  ok(
    "its card asks too, and shows no running clock",
    /^Running for 14 h( 1 min)?\. When did it end\?$/.test(
      card,
    ),
    card,
  )
  await other.goto(server.base, {
    waitUntil: "domcontentloaded",
  })
  ok(
    "and so does the front page",
    (
      await waitText(
        other,
        "#mode-landing #running-game-what",
        "When did it end?",
      )
    ).startsWith("Tidewright"),
  )
  const frontOverflow = await sidewaysOverflow(other)
  ok(
    "which still fits",
    frontOverflow === "",
    frontOverflow,
  )
  await page.click("#running-game-end")
  await page.waitForSelector("#endgame-log")
  ok(
    "it cannot be logged before somebody says when",
    await page.$eval(
      "#endgame-log",
      (el) => (el as HTMLButtonElement).disabled,
    ),
  )
  const modalOverflow = await sidewaysOverflow(page)
  ok(
    "the end pickers fit",
    modalOverflow === "",
    modalOverflow,
  )
  const ended = new Date(
    startedAt.getTime() + 2 * 3_600_000,
  )
  const hour = ended.getHours()
  const isSameDay =
    ended.toDateString() === startedAt.toDateString()
  if (!isSameDay)
    await pickValue(
      page,
      '[data-testid="endgame-day"]',
      `${ended.getFullYear()}-${String(ended.getMonth() + 1).padStart(2, "0")}-${String(ended.getDate()).padStart(2, "0")}`,
    )
  await pickValue(
    page,
    '[data-testid="endgame-hour"]',
    String(hour % 12 || 12),
  )
  await pickValue(
    page,
    '[data-testid="endgame-meridiem"]',
    hour < 12 ? "AM" : "PM",
  )
  const said = await textOf(page, "#endgame-time")
  ok(
    "it says the time it is about to save",
    said === "Play time 2 h",
    said,
  )
  await page.click("#endgame-log")
  await page.waitForSelector("#endgame-result", {
    timeout: 15000,
  })
  const [late] = playsOf("tidewright")
  ok(
    "and saves that time, not fourteen hours",
    late?.people === "linus" && late.seconds === 7_200,
    JSON.stringify(late),
  )
  await page.click("#endgame-close")
  await gone(page, "#endgamemodal")

  // ── 7. Cancel, and a dialog that is out of date ─────────────────────────────────── //
  await startGame("amber-signal", [])
  await waitText(other, "#running-game-what", "Amber")
  await other.click("#running-game-end")
  await other.waitForSelector("#endgame-log")
  await page.click("#running-game-cancel")
  await page.waitForSelector("#cancelgame-confirm")
  await page.click("#cancelgame-confirm")
  ok(
    "Cancel removes the game and logs nothing",
    (await gone(page, "#running-game")) &&
      runningId() === "" &&
      playsOf("amber-signal").length === 0,
  )
  ok(
    "an End that is open on the other page says it is gone",
    (
      await waitText(
        other,
        "#endgame-gone",
        "not running anymore",
      )
    ).length > 0 &&
      (await other.$("#endgame-log")) === null,
  )
  await other.click("#endgame-close")

  await startGame("amber-signal", [])
  await waitText(other, "#running-game-what", "Amber")
  await other.route("**/running/*/pause", (route) =>
    route.fulfill({
      json: { error: "invented" },
      status: 500,
    }),
  )
  await other.click("#mode-landing #running-game-pause")
  const unpaused = await waitText(
    other,
    "#running-game-problem",
    "Could not pause",
  )
  ok(
    "the front page, which has no header, says that a pause failed",
    unpaused.includes("invented"),
    unpaused,
  )
  await other.click("#running-game-cancel")
  await other.waitForSelector("#cancelgame-confirm")
  await page.click("#running-game-cancel")
  await page.waitForSelector("#cancelgame-confirm")
  await page.click("#cancelgame-confirm")
  ok(
    "and so does a Cancel",
    (
      await waitText(
        other,
        "#cancelgame-what",
        "not running anymore",
      )
    ).length > 0 &&
      (await other.$("#cancelgame-confirm")) === null,
  )
  await other.click("#cancelgame-keep")

  // ── 8. Somebody left the roster while the game ran ──────────────────────────────── //
  await startGame("amber-signal", ["linus", "ada", "grace"])
  await waitText(other, "#running-game-what", "Amber")
  ok(
    "an error about an older game is not shown for this one",
    (await other.$("#running-game-problem")) === null,
  )
  await other.goto(`${server.base}/result/amber-signal`, {
    waitUntil: "domcontentloaded",
  })
  await other.waitForSelector("#result-running", {
    timeout: 15000,
  })
  const left = new DatabaseSync(server.storePath)
  left.exec("PRAGMA busy_timeout = 5000")
  left.exec("DELETE FROM people WHERE id = 'linus'")
  left.close()
  // And one record that the server does not take.
  await other.route("**/known", (route) =>
    (route.request().postData() ?? "").includes('"grace"')
      ? route.fulfill({
          json: { error: "invented" },
          status: 500,
        })
      : route.continue(),
  )
  await other.click("#running-game-end")
  await other.waitForSelector("#endgame-log")
  await other.click("#endgame-log")
  await other.waitForSelector("#endgame-result", {
    timeout: 15000,
  })
  const known = await textOf(other, "#endgame-known-line")
  ok(
    "the others are still marked, and Undo is there",
    known === "Knows the rules: Ada." &&
      (await other.$("#endgame-undo")) !== null &&
      (
        await waitText(
          other,
          "#endgame-problem",
          "not everybody is marked",
        )
      ).length > 0 &&
      playsOf("amber-signal").length === 1,
    known,
  )
  const picked = await waitText(
    other,
    "#result-card",
    "Knows the rules: Ada",
  )
  ok(
    "the card of a pick has the new play too",
    picked.includes("Played once") &&
      picked.includes("1 timed play"),
    picked,
  )
} finally {
  await browser.close()
  stopBoardGameServer(server)
}
