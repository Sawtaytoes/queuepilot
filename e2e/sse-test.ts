// A change made outside the app reaches an open page by itself.
//
// The queue file is edited by hand, as over a network share. It brings a stub Plex, and runs once in
// each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/sse-test.ts
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import {
  eventually,
  ok,
  withPages,
} from "./pages-harness.js"

const PORT = Number(process.env.WEB_PORT || 18828)

await withPages(PORT, async (pages) => {
  const { base, dir, page, settled } = pages
  const count = page.locator('.shelf[data-set="bob"] .sec')
  await page.goto(`${base}/queues`, {
    waitUntil: "domcontentloaded",
  })
  await count.waitFor({ timeout: 30000 })
  const before = Number(await count.innerText())
  ok(
    "the queue has its fixture titles",
    before === 5,
    before,
  )

  // The page load asks for the queues more than once. An answer to one of those would show the change
  // too, and then this would pass with the live updates switched off. Longer than two seconds,
  // because that is when the page repeats a refresh that it had to put off.
  await settled(2500)
  let reconnects = 0
  page.on("request", (request) => {
    if (request.url().endsWith("/api/events"))
      reconnects += 1
  })
  const file = path.join(dir, "queues.yaml")
  const yaml = await readFile(file, "utf8")
  await writeFile(
    file,
    yaml.replace(
      /^bob:\n/m,
      'bob:\n- {ratingKey: "823", title: "Quiet Ferry (2020)"}\n',
    ),
  )
  await eventually(
    "a title added to the file shows on the open page, without a reload",
    async () => Number(await count.innerText()) === 6,
    30000,
  )
  // A page that connects again asks for everything again, and would find the title that way.
  ok(
    "the live update brought it, and not a new connection",
    reconnects === 0,
    reconnects,
  )
})
