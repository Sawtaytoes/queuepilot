// The running game's pictures for a PR: the shelf with a game on the table, the question when it
// ends, the logged play, and a game that somebody forgot to end.
//
// Fixture data, never live (decision `2026-08-19-pr-screenshots-are-fixture-data-never-live`).
//
//   PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
//     server/node_modules/.bin/tsx e2e/shot-running-game.ts
import { DatabaseSync } from "node:sqlite"

import {
  startBoardGameServer,
  stopBoardGameServer,
} from "./board-game-play-harness.js"
import { dressShelf } from "./merge-editor-harness.js"
import { chromium } from "./playwright.js"

const PORT = 18864
const server = await startBoardGameServer(PORT)
const browser = await chromium.launch()

/** The fixture's own table, so a shot can show a game that began an hour ago. */
const write = (sql: string, ...values: string[]) => {
  const db = new DatabaseSync(server.storePath)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.prepare(sql).run(...values)
  } finally {
    db.close()
  }
}
const start = (minutesAgo: number) => {
  write("DELETE FROM board_game_running")
  write(
    `INSERT INTO board_game_running (id, game_id, started_at) VALUES ('shot', 'harbour-lantern', ?)`,
    new Date(
      Date.now() - minutesAgo * 60_000,
    ).toISOString(),
  )
  for (const id of ["ada", "grace", "linus"])
    write(
      "INSERT INTO board_game_running_people (running_id, person_id) VALUES ('shot', ?)",
      id,
    )
}

try {
  await dressShelf(server, browser)
  for (const [id, seconds] of [
    ["one", 3_900],
    ["two", 5_100],
  ])
    write(
      `INSERT INTO board_game_plays (id, game_id, played_at, duration_seconds)
       VALUES (?, 'tidewright', '2026-02-01T20:00:00.000Z', ?)`,
      String(id),
      String(seconds),
    )

  for (const [window, viewport] of [
    ["wide", { height: 1080, width: 1920 }],
    ["narrow", { height: 824, width: 384 }],
  ] as const) {
    start(72)
    const context = await browser.newContext({ viewport })
    await context.addInitScript(() => {
      localStorage.setItem("charcuterie-scheme", "dark")
    })
    const page = await context.newPage()
    const shot = async (name: string) => {
      await page.waitForTimeout(600)
      const path = `__screenshots__/running-game-${window}-${name}.png`
      await page.screenshot({ path })
      console.log("wrote", path)
    }
    const open = async () => {
      await page.goto(
        `${server.base}/collection/board-games`,
        { waitUntil: "domcontentloaded" },
      )
      await page.waitForSelector("#collection-grid", {
        timeout: 30000,
      })
      await page.waitForSelector("#running-game")
    }

    await open()
    await page.click("#bg-quarry-duel-start")
    await shot("shelf")
    await page.click("#running-game-end")
    await page.waitForSelector("#endgame-log")
    await shot("end")
    await page.click("#endgame-log")
    await page.waitForSelector("#endgame-result")
    await shot("logged")
    write("DELETE FROM board_game_plays WHERE id = 'shot'")

    start(14 * 60)
    await open()
    await page.click("#running-game-end")
    await page.waitForSelector("#endgame-log")
    await shot("forgotten")
    await context.close()
  }
} finally {
  await browser.close()
  stopBoardGameServer(server)
}
