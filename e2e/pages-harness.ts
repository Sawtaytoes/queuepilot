// The Queues page and the Rules page over fixtures: a real server, a stub Plex, and one browser page.
//
// The scripts that import this replaced five that needed the household's Plex. CI had no token for
// it, so it skipped them, and three had failed for months before anybody noticed.
import { rm } from "node:fs/promises"

import {
  startFixtureServer,
  type FixtureServer,
} from "./fixture-server.js"
import { chromium, type Page } from "./playwright.js"
import { startTitleLibrary } from "./stubs/plex-title-library.mjs"
import { killServer } from "./stubs/server-process.mjs"
import { testWindow } from "./testWindow.js"

let failed = 0

export const ok = (
  name: string,
  isPass: boolean,
  detail: unknown = "",
) => {
  console.log(
    `${isPass ? "PASS" : "FAIL"} ${name}${isPass || detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`,
  )
  if (!isPass) failed += 1
}

/** Waits for a claim to become true, and reports it by name when it never does. */
export const eventually = async (
  name: string,
  read: () => Promise<boolean>,
  ms = 15000,
) => {
  const deadline = Date.now() + ms
  let isTrue = false
  while (!isTrue && Date.now() < deadline) {
    isTrue = await read().catch(() => false)
    if (!isTrue)
      await new Promise((resolve) =>
        setTimeout(resolve, 50),
      )
  }
  ok(name, isTrue)
}

export interface Pages extends FixtureServer {
  page: Page
}

/** Runs `test` over a fresh server. The Plex stub listens on the port after it. */
export const withPages = async (
  port: number,
  test: (pages: Pages) => Promise<void>,
) => {
  const plex = startTitleLibrary(port + 1)
  await plex.ready
  const server = await startFixtureServer(
    port,
    {
      groups: "landing.groups.yaml",
      people: "landing.people-mapping.yaml",
      queues: "pages.queues.yaml",
      sets: "pages.sets.yaml",
    },
    `http://127.0.0.1:${port + 1}`,
  )
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage(testWindow.page)
    page.on("pageerror", (error) =>
      ok("no page error", false, error.message),
    )
    await test({ ...server, page })
  } finally {
    await browser.close()
    killServer(server.child)
    await plex.close()
    await rm(server.dir, { force: true, recursive: true })
  }
  console.log(
    failed ? `${failed} failed` : "all checks passed",
  )
  process.exitCode = failed ? 1 : 0
}

/** The status line, which is where the page says what a change did. */
export const status = (page: Page) =>
  page
    .locator("#status")
    .textContent()
    .then((text) => text ?? "")
