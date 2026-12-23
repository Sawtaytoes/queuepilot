// The Rules page: the eligibility filters, whom they are for, and what the page says without a
// provider or a broker.
//
// It took over the claims of `channels-test`, which needed the household's Plex, so CI never ran it.
// This one brings a stub Plex, and runs once in each test window:
//   E2E_WINDOW=narrow server/node_modules/.bin/tsx e2e/rules-page-test.ts
//
// What a queue would play is not the subject, so the script writes the preview itself. The engine's
// own tests cover the real one.
import {
  eventually,
  ok,
  status,
  withPages,
} from "./pages-harness.js"
import { pickValue, readOptions } from "./pick.js"

const PORT = Number(process.env.WEB_PORT || 18822)

interface SetsResponse {
  sets: {
    id: string
    item_sections?: number[]
    sections?: number[]
    profiles?: {
      allowed_ratings: string[]
      movie_ratings: string[]
      plex_user: string
    }[]
  }[]
}

await withPages(PORT, async ({ base, page, settled }) => {
  const younger = async () =>
    (
      (await (
        await fetch(`${base}/api/sets`)
      ).json()) as SetsResponse
    ).sets
      .find((set) => set.id === "younger")
      ?.profiles?.find(
        (profile) => profile.plex_user === "Younger Kids",
      )
  const checked = (group: string) =>
    page.$$eval(`${group} input`, (boxes) =>
      (boxes as unknown as HTMLInputElement[])
        .filter((box) => box.checked)
        .map((box) => box.value),
    )
  const labels = async (group: string) =>
    (
      await page.locator(`${group} label`).allInnerTexts()
    ).map((label) => label.trim())
  const isDrawn = (selector: string) =>
    page.locator(selector).first().isVisible()

  await page.route(
    "**/api/generic/younger/preview*",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          error: "the provider is not reachable",
        }),
      }),
  )
  await page.route(
    "**/api/generic/movies_rewatch/preview*",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          movie: null,
          movie_pool: [
            {
              count: 3,
              ratingKey: "801",
              title: "Copper Kettle",
            },
          ],
        }),
      }),
  )

  // ── A shows queue ────────────────────────────────────────────────────────────────────── //
  await page.goto(`${base}/channels/younger`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#ch-ratings input", {
    timeout: 30000,
  })
  // Asked for again once the page has loaded, because its "Ready" replaces an earlier message.
  await settled()
  await page.click("#chresample")
  await eventually(
    "a preview that cannot be made says why",
    async () =>
      /Preview failed: the provider is not reachable/.test(
        await status(page),
      ),
  )
  const profiles = await readOptions(
    page,
    '[data-testid="chprofile"]',
  )
  ok(
    "the profile picker has this queue's profiles, each one once",
    profiles.join() === "Younger Kids,Older Kids",
    profiles,
  )
  const ratings = await checked("#ch-ratings")
  ok(
    "the ratings start from the chosen profile",
    ratings.includes("G") &&
      ratings.includes("TV-Y") &&
      !ratings.includes("PG"),
    ratings,
  )
  await eventually(
    "the libraries start from the queue",
    async () =>
      (await checked("#ch-showlibs")).join() === "5" &&
      (await checked("#ch-movielibs")).join() === "15",
  )
  const movies = await labels("#ch-movielibs")
  const others = await labels("#ch-otherlibs")
  ok(
    "Shorts is a movie library, and a Personal Media library is under Other videos",
    movies.includes("Shorts") &&
      !movies.includes("Demos") &&
      others.join() === "Demos",
    { movies, others },
  )

  await page.check('#ch-ratings input[value="PG"]')
  await page.click("#ch-save")
  await eventually(
    "a saved rating reaches the chosen profile",
    async () =>
      (await younger())?.allowed_ratings.includes("PG") ===
      true,
  )
  ok(
    "and leaves that profile's movie ratings alone",
    (await younger())?.movie_ratings.join() === "G",
    await younger(),
  )

  // ── The same queue, changed somewhere else while this page is open ───────────────────── //
  const changeElsewhere = (body: object) =>
    fetch(`${base}/api/sets/younger`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  const heading = () => page.innerText("#heading")
  await settled()
  await page.check('#ch-ratings input[value="TV-PG"]')
  await changeElsewhere({ label: "Shows, renamed" })
  await eventually(
    "a new name from elsewhere reaches the page",
    async () => (await heading()).includes("renamed"),
  )
  await page.click("#ch-save")
  await eventually(
    "it does not lose a box that was checked and not yet saved",
    async () =>
      (await younger())?.allowed_ratings.includes(
        "TV-PG",
      ) === true,
  )
  await settled()
  await changeElsewhere({ sections: [5, 11] })
  await eventually(
    "libraries changed elsewhere are checked here",
    async () =>
      (await checked("#ch-showlibs")).join() === "5,11",
  )

  await pickValue(
    page,
    '[data-testid="chprofile"]',
    "younger::Older Kids",
  )
  await eventually(
    "the other profile has its own ratings",
    async () => {
      const older = await checked("#ch-ratings")
      return (
        older.includes("TV-PG") && !older.includes("TV-Y")
      )
    },
  )

  // ── Its play menu ────────────────────────────────────────────────────────────────────── //
  await page.click("#chplay")
  await eventually(
    "without a broker the play menu says so",
    async () =>
      /MQTT/i.test(await page.innerText(".playmenu p")),
  )
  await page.click("#sub")

  // ── A movies queue ───────────────────────────────────────────────────────────────────── //
  await settled()
  await page.goto(`${base}/channels/movies_rewatch`, {
    waitUntil: "domcontentloaded",
  })
  await page.waitForSelector("#ch-ratings input", {
    timeout: 30000,
  })
  await eventually(
    "a movies queue has no Blocked list for shows, and has the library choices",
    async () =>
      !(await isDrawn("#chfilters .showsonly")) &&
      (await isDrawn("#ch-movielibs")),
  )
  ok(
    "its own library is checked",
    (await checked("#ch-movielibs")).join() === "1",
    await checked("#ch-movielibs"),
  )
  ok(
    "its ratings are the profile's movie ratings, and not the ones for shows",
    (await checked("#ch-ratings")).join() === "G",
    await checked("#ch-ratings"),
  )
  // The queue keeps this library in the older of the two lists, as real ones do.
  const savedLibraries = async () => {
    const queue = (
      (await (
        await fetch(`${base}/api/sets`)
      ).json()) as SetsResponse
    ).sets.find((set) => set.id === "movies_rewatch")
    return [
      ...(queue?.sections ?? []),
      ...(queue?.item_sections ?? []),
    ].join()
  }
  await settled()
  await page.check('#ch-movielibs input[value="14"]')
  await page.uncheck('#ch-movielibs input[value="1"]')
  await page.click("#ch-save")
  await eventually(
    "a library that was unchecked is gone from the queue",
    async () => (await savedLibraries()) === "14",
  )
  await settled()
  await page.reload({ waitUntil: "domcontentloaded" })
  await eventually(
    "and it stays unchecked after a reload",
    async () =>
      (await checked("#ch-movielibs")).join() === "14",
  )
  const pool = page.locator("#chpool .tile")
  await pool.first().waitFor()
  ok(
    "how often a movie was seen is an eye and a number, never a sign that reads as delete",
    (await pool.locator(".badge.watches svg").count()) ===
      1 &&
      /3/.test(
        await pool.locator(".badge.watches").innerText(),
      ) &&
      !/[×✕]\s*$|Seen/.test(
        await pool.locator(".badge.watches").innerText(),
      ),
    await pool.first().innerText(),
  )

  await settled()
  // Last, because its Save goes to the Queues page.
  await page.click("#chconfigure")
  await page.waitForSelector("#dyn-movielibs input")
  await eventually(
    "the queue's own form has the same boxes checked",
    async () =>
      (await checked("#dyn-movielibs")).join() === "14",
    3000,
  )
  await page.check('#dyn-movielibs input[value="1"]')
  await page.uncheck('#dyn-movielibs input[value="14"]')
  await page.uncheck('#dyn-movielibs input[value="1"]')
  ok(
    "with no box checked, the form says that it draws from every library",
    /^Every video library/.test(
      await page.innerText("#dyn-alllibs"),
    ),
    await page.innerText("#dyn-alllibs"),
  )
  await page.check('#dyn-movielibs input[value="1"]')
  await page.click("#dyn-save")
  await eventually(
    "and a library that is unchecked there is gone too",
    async () => (await savedLibraries()) === "1",
  )
})
