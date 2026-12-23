// THE NIGHTLY JOB, WHEN THE UPSTREAM DOES NOT ANSWER WELL. The rows a good answer writes are
// tested in `store/db/boardgameImportRecords.test.ts`. This asks what a bad one leaves behind.
//
// `STORE_PATH` is set before the modules are imported, because `config.ts` reads it at load.
// Every title is invented. This repo is public.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"

const directory = mkdtempSync(join(tmpdir(), "qp-sync-"))
process.env.STORE_PATH = join(directory, "store.sqlite")
process.env.BOARD_GAME_GEEK_API_TOKEN = "invented"
process.env.BGG_USERNAME = "invented"

const { runSyncBgg } = await import("./syncBgg.js")
const { bookOfRecord, closeBookOfRecord } = await import(
  "../../store/db/open.js"
)
const { logBoardGamePlay } = await import(
  "../../store/db/boardgamePlays.js"
)

const TITLES = ["Quarry Duel", "Harbour Lantern"]
const COLLECTION = `<items totalitems="2">${TITLES.map(
  (title, index) =>
    `<item objectid="${1001 + index}" subtype="boardgame"><name>${title}</name><status own="1" /></item>`,
).join("\n")}</items>`

/** The upstream, with one answer for the collection and one for the details. */
const answer = (
  collection: () => Response,
  details = () => new Response("<items></items>"),
) =>
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve().then(
      url.includes("/collection") ? collection : details,
    ),
  )
const text = (body: string) => () => new Response(body)
const status = (code: number) => () =>
  new Response("", { status: code })

const stored = () =>
  [
    "board_games",
    "board_game_boxes",
    "board_game_plays",
    "board_game_overrides",
    "board_game_grouping_reviews",
  ].map((table) =>
    bookOfRecord().prepare(`SELECT * FROM ${table}`).all(),
  )

beforeEach(async () => {
  answer(text(COLLECTION))
  expect((await runSyncBgg()).isOk).toBe(true)
})
afterEach(() => {
  vi.unstubAllGlobals()
})
afterAll(() => {
  closeBookOfRecord()
  rmSync(directory, { recursive: true })
})

test.each([
  ["an error", status(500), undefined],
  ["a refused token", status(401), undefined],
  ["no items", text("<items></items>"), undefined],
  ["a web page", text("<html>Busy</html>"), undefined],
  [
    "no connection",
    () => {
      throw new Error("offline")
    },
    undefined,
  ],
  [
    "the list but not the details",
    text(COLLECTION),
    status(500),
  ],
])(
  "%s writes nothing",
  async (_name, collection, details) => {
    logBoardGamePlay(
      { gameId: "quarry-duel", personIds: [] },
      bookOfRecord(),
    )
    const before = stored()
    answer(collection, details)
    expect((await runSyncBgg()).isOk).toBe(false)
    expect(stored()).toEqual(before)
  },
)

test("a list that was cut short takes a title off the shelf until the next good one", async () => {
  const plays = () =>
    bookOfRecord()
      .prepare("SELECT * FROM board_game_plays")
      .all()
  logBoardGamePlay(
    { gameId: "harbour-lantern", personIds: [] },
    bookOfRecord(),
  )
  const before = plays()
  answer(
    text(
      COLLECTION.slice(
        0,
        COLLECTION.indexOf("Harbour Lantern"),
      ),
    ),
  )
  expect((await runSyncBgg()).counts?.removed).toBe(1)
  expect(plays()).toEqual(before)
  answer(text(COLLECTION))
  expect((await runSyncBgg()).counts?.restored).toBe(1)
  expect(plays()).toEqual(before)
})
