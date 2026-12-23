// The invented shelf of `board-game-play-harness.ts`, with what the merge editor needs on top: a
// listing number and a cover on each box, and a second box in one game.
//
// Shared by `merge-editor-test.ts` and `shot-merge-editor.ts`, so the pictures and the assertions
// are of the same data. One box has no listing number, so it has no picture to ask for, and no
// box needs one from the network.
import { promises as fs } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import type { BoardGameServer } from "./board-game-play-harness.js"
import type { Browser } from "./playwright.js"

const COVERS = [
  ["harbour-lantern", "Harbour Lantern", 100001, "#1d4e6b"],
  ["quarry-duel", "Quarry Duel", 100002, "#7a4a21"],
  ["tidewright", "Tidewright", 100003, "#1f6b57"],
  ["amber-signal", "Amber Signal", 100004, "#9a6a00"],
  [
    "night-watch",
    "Harbour Lantern: Night Watch",
    100011,
    "#3a2a63",
  ],
] as const

export async function dressShelf(
  server: BoardGameServer,
  browser: Browser,
): Promise<void> {
  const images = path.join(server.dir, "board-game-images")
  await fs.mkdir(images, { recursive: true })
  // The listing the script pastes, already read and without a picture, so the server does not go
  // out to ask for it.
  const listings = path.join(
    server.dir,
    "board-game-cache",
    "geekdo",
  )
  await fs.mkdir(listings, { recursive: true })
  await fs.writeFile(
    path.join(listings, "900001.json"),
    '{"item":{"name":"Night Harbour"}}',
  )
  const page = await browser.newPage({
    viewport: { height: 300, width: 300 },
  })
  const db = new DatabaseSync(server.storePath)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec(
      `INSERT INTO board_game_boxes (id, game_id, label, kind, created_at) VALUES
         ('box-night-watch', 'harbour-lantern', 'Harbour Lantern: Night Watch', 'expansion', '2026-01-01'),
         ('box-promo', 'harbour-lantern', 'Harbour Lantern: Promo Cards', 'expansion', '2026-01-01')`,
    )
    for (const [file, label, bggId, color] of COVERS) {
      await page.goto(
        `data:text/html,${encodeURIComponent(
          `<body style="margin:0;display:grid;place-items:center;height:300px;background:${color};
             color:white;font:700 34px sans-serif;text-align:center">${label}</body>`,
        )}`,
      )
      await page.screenshot({
        path: path.join(images, `${file}.png`),
      })
      db.prepare(
        "UPDATE board_game_boxes SET bgg_id = ?, image_path = ? WHERE label = ?",
      ).run(String(bggId), `/images/${file}.png`, label)
      db.prepare(
        "UPDATE board_games SET image_path = ? WHERE bgg_id = ?",
      ).run(`/images/${file}.png`, String(bggId))
    }
  } finally {
    db.close()
    await page.close()
  }
}
