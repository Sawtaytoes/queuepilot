// Dragging a poster on the Queues page: along its own shelf, and into another queue.
//
// It took over the claims of `homedrag-test`, which needed the household's Plex, so CI never ran it.
// `lane-drag-test` drags on a queue's own page, where the two lanes are the subject.
// This one brings a stub Plex, and runs once in each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/shelf-tile-drag-test.ts
import {
  eventually,
  ok,
  status,
  withPages,
} from "./pages-harness.js"

const PORT = Number(process.env.WEB_PORT || 18824)

interface QueuesResponse {
  sets: Record<string, { items: { key: string }[] }>
}

await withPages(PORT, async ({ base, page }) => {
  const tiles = (id: string) =>
    page.locator(`.shelf[data-set="${id}"] li.tile`)
  const onScreen = (id: string) =>
    page.$$eval(`.shelf[data-set="${id}"] li.tile`, (all) =>
      all.map(
        (one) => (one as HTMLElement).dataset.key ?? "",
      ),
    )
  const onServer = async (id: string) =>
    (
      (await (
        await fetch(`${base}/api/queues`)
      ).json()) as QueuesResponse
    ).sets[id]?.items.map((item) => item.key) ?? []
  const centerOf = async (id: string, index: number) => {
    const box = await tiles(id)
      .nth(index)
      .locator(".thumb")
      .boundingBox()
    if (!box)
      throw new Error(`tile ${index} of ${id} is not drawn`)

    return {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
    }
  }

  await page.goto(`${base}/queues`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#shelves .shelf", {
    timeout: 30000,
  })
  for (const id of ["bob", "bob_alice"])
    await page
      .locator(`.shelf[data-set="${id}"] .collapse-toggle`)
      .click()
  await tiles("bob").first().waitFor()
  await tiles("bob_alice").first().waitFor()
  await page.waitForFunction(
    () =>
      document.querySelectorAll("li.tile.pending")
        .length === 0,
  )

  // ── Along its own shelf ──────────────────────────────────────────────────────────────── //
  const before = await onScreen("bob")
  // The strip at its start, and the shelf in the middle of the window: a tile held at an edge
  // scrolls the page, and a strip that is a little along has its arrow over the first tile.
  const centerShelf = () =>
    page
      .locator('.shelf[data-set="bob"] .strip')
      .evaluate((strip) => {
        strip.scrollIntoView({
          behavior: "instant",
          block: "center",
        })
        strip.scrollTo({ behavior: "instant", left: 0 })
      })
  await centerShelf()
  const from = await centerOf("bob", 0)
  const to = await centerOf("bob", 1)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x + 10, to.y, { steps: 14 })
  await page.mouse.up()
  await eventually(
    "a drag along the shelf is saved",
    async () => /Order saved/.test(await status(page)),
  )
  // How far it goes is the shelf's own scrolling: near an edge the strip moves under the tile, and
  // on the phone every tile is near an edge.
  const [dragged = "", ...others] = before
  await eventually(
    "the tile went along, the others kept their order, and the server agrees",
    async () => {
      const after = await onScreen("bob")
      return (
        after.indexOf(dragged) > 0 &&
        after.filter((key) => key !== dragged).join() ===
          others.join() &&
        after.join() === (await onServer("bob")).join()
      )
    },
  )

  // ── Into another queue ───────────────────────────────────────────────────────────────── //
  const moved = (await onScreen("bob"))[0] ?? ""
  // The first drag may have scrolled the shelf under the tile.
  await centerShelf()
  const source = await centerOf("bob", 0)
  await page.mouse.move(source.x, source.y)
  await page.mouse.down()
  // A few steps first: past the threshold, and still over its own shelf.
  await page.mouse.move(source.x + 20, source.y + 20, {
    steps: 5,
  })
  // On the phone the other queue is below the window. A tile held at the bottom edge scrolls there,
  // one step for each move, as a person's hand is never quite still.
  const height = await page.evaluate(
    () => window.innerHeight,
  )
  for (
    let nudge = 0;
    nudge < 400 &&
    (await centerOf("bob_alice", 0)).y > height - 120;
    nudge += 1
  )
    await page.mouse.move(
      source.x + (nudge % 2),
      height - 40,
    )
  // Out of the edge before the queue is measured: each step inside it scrolls the page further, and
  // the queue is then not where it was.
  await page.mouse.move(source.x, height / 2, { steps: 5 })
  const target = await centerOf("bob_alice", 0)
  await page.mouse.move(target.x, target.y, { steps: 14 })
  await eventually(
    "the queue under the tile is marked as the place it will land",
    () =>
      page
        .locator('.shelf[data-set="bob_alice"].drop-target')
        .isVisible(),
    3000,
  )
  await page.mouse.up()
  await eventually("the move is reported", async () =>
    /Moved to/.test(await status(page)),
  )
  await eventually(
    "the tile is in the other queue, and not in its old one",
    async () =>
      (await onScreen("bob_alice")).includes(moved) &&
      !(await onScreen("bob")).includes(moved),
  )
  ok(
    "no queue stays marked",
    (await page.locator(".shelf.drop-target").count()) ===
      0,
  )

  await page.reload({ waitUntil: "domcontentloaded" })
  await tiles("bob_alice").first().waitFor()
  ok(
    "and it is still there after a reload",
    (await onScreen("bob_alice")).includes(moved) &&
      !(await onScreen("bob")).includes(moved),
    {
      bob: await onScreen("bob"),
      bobAlice: await onScreen("bob_alice"),
      moved,
    },
  )
})
