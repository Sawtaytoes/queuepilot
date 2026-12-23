// The merge editor's pictures for a PR: the shelf, the editor as it opens, and a split before it is
// saved. `--tag=` names the output, so the same script shoots main and the branch. On main there is
// no Merge button, and it stops after the shelf.
//
// Fixture data, never live (decision `2026-08-19-pr-screenshots-are-fixture-data-never-live`).
//
//   PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
//     server/node_modules/.bin/tsx e2e/shot-merge-editor.ts --tag=after
import {
  startBoardGameServer,
  stopBoardGameServer,
} from "./board-game-play-harness.js"
import { dressShelf } from "./merge-editor-harness.js"
import { chromium } from "./playwright.js"

const PORT = 18862
const TAG =
  process.argv
    .find((arg) => arg.startsWith("--tag="))
    ?.slice("--tag=".length) ?? "after"

const server = await startBoardGameServer(PORT)
const browser = await chromium.launch()

try {
  await dressShelf(server, browser)
  const answer = await fetch(
    `${server.base}/api/board-games/harbour-lantern/merge`,
    {
      body: JSON.stringify({ fromIds: ["quarry-duel"] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    },
  )
  console.log("merge before the shot:", answer.status)

  for (const [window, viewport] of [
    ["wide", { height: 1080, width: 1920 }],
    ["narrow", { height: 824, width: 384 }],
  ] as const) {
    const context = await browser.newContext({ viewport })
    await context.addInitScript(() => {
      localStorage.setItem("charcuterie-scheme", "dark")
    })
    const page = await context.newPage()
    const shot = async (name: string) => {
      await page.waitForTimeout(600)
      const path = `__screenshots__/merge-editor-${TAG}-${window}-${name}.png`
      await page.screenshot({ path })
      console.log("wrote", path)
    }

    await page.goto(
      `${server.base}/board-game-collection`,
      { waitUntil: "domcontentloaded" },
    )
    await page.waitForSelector("#collection-grid", {
      timeout: 30000,
    })
    await shot("shelf")

    if (!(await page.$("#bg-harbour-lantern-merge"))) {
      await context.close()
      continue
    }
    await page.click("#bg-harbour-lantern-merge")
    await page.waitForSelector("#mergemodal")
    await shot("editor")
    await page.click(
      '[aria-label="Split out: Quarry Duel"]',
    )
    await shot("split")
    await page.$eval("#mergemodal", (el) =>
      el.scrollTo(0, el.scrollHeight),
    )
    await shot("cover")
    await context.close()
  }
} finally {
  await browser.close()
  stopBoardGameServer(server)
}
