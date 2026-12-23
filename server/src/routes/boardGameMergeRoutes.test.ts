// The merge editor's HTTP doors: save, search for a listing, fetch a box's picture, and the two
// older writes when they are sent the id of a title that has been merged.
//
// It runs against a throwaway book of record in a temp directory, never `/config`, and `fetch` is
// a stub, so nothing leaves this machine. Every title is invented.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Hono } from "hono"
import sharp from "sharp"
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"
import type { Game } from "../boardgames/types.js"
import { defined } from "../defined.js"

const directory = mkdtempSync(
  join(tmpdir(), "qp-merge-routes-"),
)

let api: Hono
let store: typeof import("../store/db/open.js")

const fetched: string[] = []
let isUpstreamDown = false

beforeAll(async () => {
  // Set BEFORE the first import: `config.ts` reads both at module load.
  process.env.STORE_PATH = join(
    directory,
    "queuepilot.sqlite",
  )
  process.env.QUEUES_PATH = join(directory, "queues.yaml")
  // The live channel connects to a broker on import when there is one to connect to.
  process.env.MQTT_HOST = ""
  delete process.env.BOARD_GAME_GEEK_API_TOKEN
  delete process.env.BGG_USERNAME
  delete process.env.BOARD_GAME_CACHE_PATH
  delete process.env.BOARD_GAME_IMAGES_PATH

  const picture = await sharp({
    create: {
      background: "teal",
      channels: 3,
      height: 8,
      width: 8,
    },
  })
    .png()
    .toBuffer()
  vi.stubGlobal("fetch", async (input: string) => {
    fetched.push(input)
    if (isUpstreamDown)
      return new Response("", { status: 503 })
    if (input.includes("/search?"))
      return new Response(
        `<items><item type="boardgame" id="900001"><name type="primary" value="Harbour Lantern"/>
         <yearpublished value="2013"/></item></items>`,
      )
    if (input.endsWith(".png"))
      return new Response(new Uint8Array(picture))
    const id = new URL(input).searchParams.get("objectid")
    return Response.json({
      item: {
        images: {
          original: `https://example.invalid/${id}.png`,
        },
        name: "A listing",
        objectid: Number(id),
      },
    })
  })

  store = await import("../store/db/open.js")
  const { boardGameRoutes } = await import(
    "./boardGameRoutes.js"
  )
  api = boardGameRoutes()
})

afterAll(() => {
  vi.unstubAllGlobals()
  store.closeBookOfRecord()
  rmSync(directory, { recursive: true })
})

beforeEach(async () => {
  fetched.length = 0
  isUpstreamDown = false
  const db = store.bookOfRecord()
  db.exec(
    "DELETE FROM board_games; DELETE FROM board_game_groupings; DELETE FROM people",
  )
  db.exec(
    `INSERT INTO people (id, position, display_name, created_at)
     VALUES ('ada', 0, 'Ada', '2026-01-01')`,
  )
  const { importBoardGameRows } = await import(
    "../store/db/boardgameImport.js"
  )
  importBoardGameRows(
    [
      ["Harbour Lantern", 100001],
      ["Quarry Duel", 100002],
    ].map(([name, bggId]) => ({
      bestWith: [],
      bggId: Number(bggId),
      kind: "standalone",
      maxPlayers: 4,
      maxPlaytime: null,
      minAge: null,
      minPlayers: 2,
      minPlaytime: null,
      name: String(name),
      publishers: [],
      rating: null,
      recommendedWith: [],
      versionLanguages: [],
      versionNickname: null,
      versionYear: null,
      weight: null,
      yearPublished: null,
    })),
  )
})

const post = (path: string, body: unknown = {}) =>
  api.request(path, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
  })

const read = async (id: string) =>
  (await (
    await api.request(`/board-games/${id}`)
  ).json()) as {
    game: Game
    isListingSearchAvailable: boolean
    knownHow: { gameId: string }[]
    mergedTitles: { id: string }[]
  }

test("saves a merge, and the list still knows every box's name", async () => {
  const saved = await post(
    "/board-games/harbour-lantern/merge",
    {
      fromIds: ["quarry-duel"],
      name: "Night Harbour",
    },
  )
  expect(saved.status).toBe(200)
  const detail = await read("harbour-lantern")
  expect(detail.game.name).toBe("Night Harbour")
  expect(detail.isListingSearchAvailable).toBe(false)
  expect(detail.mergedTitles).toMatchObject([
    { id: "quarry-duel" },
  ])
  const { games } = (await (
    await api.request("/board-games")
  ).json()) as { games: { boxLabels: string[] }[] }
  expect(games).toMatchObject([
    { boxLabels: ["Harbour Lantern", "Quarry Duel"] },
  ])
})

test("a play and a claim sent to a merged id land on the combined game", async () => {
  await post("/board-games/harbour-lantern/merge", {
    fromIds: ["quarry-duel"],
  })
  expect(
    (
      await post("/board-games/plays", {
        gameId: "quarry-duel",
        personIds: ["ada"],
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await post("/board-games/quarry-duel/known", {
        isKnown: true,
        personId: "ada",
      })
    ).status,
  ).toBe(200)
  const { game, knownHow } = await read("harbour-lantern")
  expect(game.playCount).toBe(1)
  expect(knownHow).toMatchObject([
    { gameId: "harbour-lantern" },
  ])
})

test("refuses a body that is not a merge, and writes nothing", async () => {
  for (const body of [
    {},
    { name: 4 },
    { fromIds: "quarry-duel" },
    { splitBoxIds: [1] },
    { listingBoxId: 1 },
    { listingBggId: "100001" },
    { listingBggId: -1 },
    { coverBoxId: 1 },
  ]) {
    const refused = await post(
      "/board-games/harbour-lantern/merge",
      body,
    )
    expect(refused.status).toBe(400)
  }
  expect(
    (await post("/board-games/nope/merge", { name: "x" }))
      .status,
  ).toBe(404)
  expect(
    (
      await post("/board-games/harbour-lantern/merge", {
        fromIds: ["nope"],
      })
    ).status,
  ).toBe(409)
})

test("a new listing brings its picture, and a dead upstream does not lose the save", async () => {
  await post("/board-games/harbour-lantern/merge", {
    listingBggId: 900001,
  })
  const { game } = await read("harbour-lantern")
  expect(game.bggId).toBe(900001)
  expect(game.imagePath).toMatch(/^\/images\/.+\.webp$/)

  isUpstreamDown = true
  const saved = await post(
    "/board-games/quarry-duel/merge",
    { listingBggId: 900002 },
  )
  expect(saved.status).toBe(200)
  expect((await read("quarry-duel")).game.bggId).toBe(
    900002,
  )
})

test("fetches a box's picture once and keeps it", async () => {
  const { game } = await read("quarry-duel")
  const path = `/board-games/quarry-duel/boxes/${defined(game.boxes[0]).id}/art`
  const first = (await (await post(path)).json()) as {
    imagePath: string
  }
  expect(first.imagePath).toMatch(/^\/images\//)
  const requests = fetched.length
  expect(requests).toBeGreaterThan(0)
  expect(await (await post(path)).json()).toEqual(first)
  expect(fetched).toHaveLength(requests)
  expect(
    (await post("/board-games/quarry-duel/boxes/nope/art"))
      .status,
  ).toBe(404)
})

test("a new picture of a box reaches the pages that show the game being played", async () => {
  const { startRunningGame } = await import(
    "../store/db/boardgameRunning.js"
  )
  const { sseRoutes } = await import("../sse.js")
  startRunningGame({ gameId: "quarry-duel", personIds: [] })
  const { game } = await read("quarry-duel")
  const reader = (
    await sseRoutes().request("/events")
  ).body?.getReader()
  const decoder = new TextDecoder()
  let text = ""
  const readUntil = async (words: RegExp) => {
    while (reader && !words.test(text)) {
      const step = await reader.read()
      if (step.done) return
      text += decoder.decode(step.value, { stream: true })
    }
  }
  await readUntil(/"coverUrl":null/)
  await post(
    `/board-games/quarry-duel/boxes/${defined(game.boxes[0]).id}/art`,
  )
  await readUntil(/"coverUrl":"/)
  await reader?.cancel()
  expect(text).toMatch(
    /"coverUrl":"\/api\/board-games\/images\/.+\.webp"/,
  )
})

test("searches for a listing only when the server can", async () => {
  expect(
    (await api.request("/board-games/listings?q=harbour"))
      .status,
  ).toBe(503)
  process.env.BOARD_GAME_GEEK_API_TOKEN = "invented"
  process.env.BGG_USERNAME = "ada"
  try {
    const found = await api.request(
      "/board-games/listings?q=harbour",
    )
    expect(await found.json()).toEqual({
      listings: [
        {
          bggId: 900001,
          name: "Harbour Lantern",
          yearPublished: 2013,
        },
      ],
    })
    expect(
      (await api.request("/board-games/listings?q="))
        .status,
    ).toBe(400)
  } finally {
    delete process.env.BOARD_GAME_GEEK_API_TOKEN
    delete process.env.BGG_USERNAME
  }
})
