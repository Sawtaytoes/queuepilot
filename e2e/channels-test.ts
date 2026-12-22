import { chromium } from "./playwright.js"
import { pickValue, readOptions } from "./pick.js"
import { testWindow } from "./testWindow.js"

/** The slice of `GET /api/sets` this suite asserts on. `Response.json()` hands back `any`,
 * so without a shape the `.sets.find(...)` walks below all collapse to implicit-any. */
interface ProfileBinding {
  plex_user: string
  allowed_ratings: string[]
  movie_ratings: string[]
}
interface SetsResponse {
  sets: { id: string; profiles?: ProfileBinding[] }[]
}
const ok = (name: string, isPass: boolean) => {
  console.log(`${isPass ? "PASS" : "FAIL"} ${name}`)
  if (!isPass) process.exitCode = 1
}
const browser = await chromium.launch()
const page = await browser.newPage(testWindow.page)
page.on("pageerror", (error) =>
  console.log("PAGEERROR", error.message),
)
await page.goto("http://localhost:18768/queues", {
  waitUntil: "domcontentloaded",
})
await page.waitForSelector(".shelf")
ok("no Refresh button", !(await page.$("#refresh")))

// Rules navigation: the rules-queue picker + the tier picker.
//
// RULES QUEUES ONLY, since 2026-08-26. This dropdown used to append every random-lane Picks
// queue under a `q:` prefix — the last of the Curated-Pool taxonomy — which put five of the
// fixture's Picks queues on a page headed Rules. `channelSetIds` is gone with it, and a Picks
// queue reaches its editor from the Picks page or from `/q/<id>`.
// (decision `2026-08-26-a-picks-queue-lives-on-the-picks-screen-whichever-lane-it-defaults-to`)
await page.click('a[href="/channels"]')
await page.waitForSelector("#channels:not([hidden])")
const channels = await readOptions(
  page,
  '[data-testid="chchannel"]',
)
ok(
  `rules picker lists rules queues and nothing else (${channels.length}): ${JSON.stringify(channels)}`,
  channels.length === 2 &&
    // `startsWith`, because a row is "<pool><account>" since 2026-08-26 — the account chip is
    // part of the option's text.
    channels[0]?.startsWith("Shows & Shorts") === true &&
    channels[1]?.startsWith("Movies") === true,
)
// The tier picker lists ONLY the selected channel's own bindings — no cross-channel
// duplicates (the split-channels bug: every progress channel folded into one dropdown).
const profiles = await readOptions(
  page,
  '[data-testid="chprofile"]',
)
ok(
  "tier dropdown has both tiers, once each",
  profiles.join(",") === "Younger Kids,Older Kids",
)
await page.waitForFunction(
  () =>
    document
      .querySelector("#status")
      ?.textContent?.includes("Preview failed"),
  undefined,
  { timeout: 15000 },
)
ok("preview fails gracefully without MQTT", true)
const ratings = await page.$$eval<
  string[],
  HTMLInputElement
>("#ch-ratings input", (is) =>
  is
    .filter((input) => input.checked)
    .map((input) => input.value),
)
ok(
  "younger ratings prefilled",
  ratings.includes("G") &&
    ratings.includes("TV-Y") &&
    !ratings.includes("PG"),
)
const showlibs = await page.$$eval<
  string[],
  HTMLInputElement
>("#ch-showlibs input", (is) =>
  is
    .filter((input) => input.checked)
    .map((input) => input.value),
)
ok(
  "show libs prefilled (Shows=5)",
  showlibs.join(",") === "5",
)

// Item libraries split the way Plex styles them: Movie libraries vs Other videos.
// Shorts (15) is a REAL movie library — it must sit in the Movie group, checked.
const movieLabels = await page.$$eval(
  "#ch-movielibs label",
  (ls) =>
    ls.map((element) => (element.textContent ?? "").trim()),
)
const otherLabels = await page.$$eval(
  "#ch-otherlibs label",
  (ls) =>
    ls.map((element) => (element.textContent ?? "").trim()),
)
ok(
  "Shorts under Movie libraries, not Other",
  movieLabels.includes("Shorts") &&
    !otherLabels.includes("Shorts"),
)
ok(
  "Other videos holds the Personal-Media libs",
  otherLabels.includes("Demos") &&
    !movieLabels.includes("Demos"),
)
const isShortsChecked = await page.$eval<
  boolean,
  HTMLInputElement
>(
  '#ch-movielibs input[value="15"]',
  (element) => element.checked,
)
ok("Shorts prefilled in Movie group", isShortsChecked)

// Edit filters: add PG to the Younger binding of Shows & Shorts, save. It must land on
// that channel's Younger profile binding (not a legacy set), and the binding's
// movie_ratings must NOT follow (movie_ratings decoupled from allowed_ratings).
await page.check('#ch-ratings input[value="PG"]')
await page.click("#ch-save")
await page.waitForFunction(
  async () => {
    const setsResponse: SetsResponse = await fetch(
      "/api/sets",
    ).then((response) => response.json())
    const binding = setsResponse.sets
      .find((set) => set.id === "shows_shorts")
      ?.profiles?.find(
        (profile) => profile.plex_user === "Younger Kids",
      )
    return binding?.allowed_ratings.includes("PG")
  },
  undefined,
  { timeout: 15000 },
)
ok(
  "filters saved to the Younger binding (persisted to sets.yaml)",
  true,
)
const movieRatings = await page.evaluate(() =>
  fetch("/api/sets")
    .then((response) => response.json())
    .then(
      (setsResponse: SetsResponse) =>
        setsResponse.sets
          .find((set) => set.id === "shows_shorts")
          ?.profiles?.find(
            (profile) =>
              profile.plex_user === "Younger Kids",
          )?.movie_ratings ?? null,
    ),
)
// `!== null` and not `?? []`: a binding that went MISSING must fail this assertion, not
// sail through it on an empty list.
ok(
  "movie_ratings NOT dragged along by the shows save",
  movieRatings !== null && !movieRatings.includes("PG"),
)

// Movies channel: ratings prefilled from movie_ratings, and the LIBRARY pickers show —
// the rewatch pool follows them now (it used to be hardwired to the Movies section).
await pickValue(page, '[data-testid="chchannel"]', "movies")
await page.waitForFunction(
  () => document.body.classList.contains("movies-channel"),
  undefined,
  { timeout: 15000 },
)
ok(
  "movies channel hides the shows-only blocklist",
  await page.$eval(
    "#chfilters .showsonly",
    (element) =>
      getComputedStyle(element).display === "none",
  ),
)
ok(
  "movies channel shows the library pickers",
  await page.$eval(
    "#ch-movielibs",
    (element) =>
      getComputedStyle(element).display !== "none",
  ),
)
ok(
  "movies channel has a search box for rewatch exclusions",
  await page.$eval(
    "#ch-movieexclude-search",
    (element) =>
      getComputedStyle(element).display !== "none",
  ),
)
ok(
  "movies channel has the same manual Members editor as shows",
  await page.$eval(
    "#chmembers-box",
    (element) =>
      getComputedStyle(element).display !== "none",
  ),
)
ok(
  "movies channel prefills its own library (Movies=1)",
  await page.$eval<boolean, HTMLInputElement>(
    '#ch-movielibs input[value="1"]',
    (element) => element.checked,
  ),
)
const mratings = await page.$$eval<
  string[],
  HTMLInputElement
>("#ch-ratings input", (is) =>
  is
    .filter((input) => input.checked)
    .map((input) => input.value),
)
ok(
  "movies ratings prefilled from movie_ratings (no PG)",
  mratings.includes("G") && !mratings.includes("PG"),
)

// A random-lane Picks queue still opens the grid editor in channel mode: no ordering UI.
// Reached by its own URL now rather than through the rules picker, which no longer lists it.
await page.goto("http://localhost:18768/q/bob_anime", {
  waitUntil: "domcontentloaded",
})
await page.waitForSelector("#queue:not([hidden])")
ok(
  "a random-lane Picks queue opens the grid editor in channel mode",
  await page.evaluate(() =>
    document.body.classList.contains("channel-mode"),
  ),
)
ok(
  "channel mode: queue-search filters stay hidden",
  await page.$eval(
    "#queue .addpos",
    (element) =>
      getComputedStyle(element).display === "none",
  ),
)
ok(
  "channel mode: random-order note shown",
  /random order/.test(
    (await page.textContent("#sub")) ?? "",
  ),
)

// …and it is a SHELF on the Picks page, which is where it lives now.
await page.goto("http://localhost:18768/queues", {
  waitUntil: "domcontentloaded",
})
await page.waitForSelector(".shelf")
ok(
  "the random-lane Picks queue has a shelf on the Picks page",
  Boolean(await page.$('.shelf[data-set="bob_anime"]')),
)
ok(
  "its shelf heading names the lane",
  /pool/.test(
    (await page.textContent(
      '.shelf[data-set="bob_anime"] h2 .lanes-sec',
    )) ?? "",
  ),
)

await page.goto("http://localhost:18768/channels", {
  waitUntil: "domcontentloaded",
})
await page.waitForSelector("#channels:not([hidden])")
ok("the rules page still opens", true)

// Play menu degrades without MQTT
await page.click("#chplay")
await page.waitForFunction(
  () =>
    /MQTT/i.test(
      document.querySelector(".playmenu p")?.textContent ||
        "",
    ),
  undefined,
  { timeout: 15000 },
)
ok("play menu shows MQTT-down message", true)
await page.click("#heading")

// The unlinked compatibility overview still carries the card play controls while their
// interactions move to the focused work pages; queue view has one too.
await page.goto("http://localhost:18768/overview", {
  waitUntil: "domcontentloaded",
})
await page.waitForSelector("#play:not([hidden]) .playcard")
ok("the compatibility overview still opens", true)
ok(
  "landing rows have play buttons",
  (await page.$$(".playcard .playbtn")).length >= 5,
)
await page.click("#goqueues")
await page.waitForSelector("#home:not([hidden]) .shelf")
ok(
  "shelf play button present",
  Boolean(await page.$(".shelf .shelfplay")),
)
await page.click(".shelf .open")
await page.waitForSelector("#queue:not([hidden])")
ok(
  "queue play button present",
  Boolean(await page.$("#qplay:not([hidden])")),
)
await browser.close()
console.log("done")
