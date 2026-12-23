// The Queues page and the Rules page over fixtures: a real server, a stub Plex, and one browser page.
//
// The scripts that import this replaced five that needed the household's Plex. CI had no token for
// it, so it skipped them, and three had failed for months before anybody noticed.
import { rm } from "node:fs/promises"

import {
  startFixtureServer,
  type FixtureServer,
} from "./fixture-server.js"
import {
  chromium,
  type Page,
  type Request,
} from "./playwright.js"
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
  /**
   * Waits until live updates are connected and the page has every answer it asked for, and then
   * asks for nothing more for `quietMs`.
   */
  settled: (quietMs?: number) => Promise<void>
}

const watchRequests = (page: Page) => {
  const open = new Set<Request>()
  let lastChange = Date.now()
  /** The page's live-update stream, and whether it is connected. */
  let stream: Request | null = null
  let isLive = false
  const end = (request: Request) => {
    open.delete(request)
    lastChange = Date.now()
    if (request === stream) isLive = false
  }
  page.on("request", (request) => {
    // The live-update stream never ends. When it connects, the page asks for everything again.
    if (request.url().endsWith("/api/events")) {
      stream = request
      isLive = false
      return
    }
    open.add(request)
    lastChange = Date.now()
  })
  page.on("response", (response) => {
    // A new document drops what the last one asked for, and does not always say so.
    if (response.request().resourceType() === "document") {
      open.clear()
      stream = null
      isLive = false
    }
    if (response.request() === stream) {
      isLive = response.ok()
      lastChange = Date.now()
    }
  })
  page.on("requestfinished", end)
  page.on("requestfailed", end)

  return async (quietMs = 750) => {
    const deadline = Date.now() + 30000
    while (
      !isLive ||
      open.size > 0 ||
      Date.now() - lastChange < quietMs
    ) {
      if (Date.now() > deadline)
        throw new Error(
          `the page did not settle. Live updates: ${isLive}. Still asking: ${[...open].map((request) => request.url()).join(", ")}`,
        )
      await new Promise((resolve) =>
        setTimeout(resolve, 50),
      )
    }
  }
}

/** Runs `test` over a fresh server. The Plex stub listens on the port after it. */
export const withPages = async (
  port: number,
  test: (pages: Pages) => Promise<void>,
) => {
  const plex = startTitleLibrary(port + 1)
  try {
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
    try {
      const browser = await chromium.launch()
      try {
        const page = await browser.newPage(testWindow.page)
        page.on("pageerror", (error) =>
          ok("no page error", false, error.message),
        )
        const settled = watchRequests(page)
        await test({ ...server, page, settled })
      } finally {
        await browser.close()
      }
    } finally {
      killServer(server.child)
      await rm(server.dir, { force: true, recursive: true })
    }
  } finally {
    await plex.close()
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
