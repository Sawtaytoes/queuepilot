// The timer's HTTP doors and its live event, through the whole API as the server mounts it.
//
// It runs against a throwaway book of record in a temp directory, never `/config`. Every title and
// every person is invented.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Hono } from "hono"
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "vitest"
import type { RunningGameState } from "../store/db/boardgameRunning.js"

const directory = mkdtempSync(
  join(tmpdir(), "qp-running-routes-"),
)
const RUNNING = "/api/board-games/plays/running"

let api: Hono
let store: typeof import("../store/db/open.js")

beforeAll(async () => {
  // Set BEFORE the first import: `config.ts` reads both at module load.
  process.env.STORE_PATH = join(
    directory,
    "queuepilot.sqlite",
  )
  process.env.QUEUES_PATH = join(directory, "queues.yaml")
  process.env.HISTORY_PATH = join(directory, "history.json")
  process.env.CACHE_PATH = join(directory, "cache.sqlite")
  // The live channel connects to a broker on import when there is one to connect to.
  process.env.MQTT_HOST = ""
  store = await import("../store/db/open.js")
  const { buildServer } = await import("../buildServer.js")
  api = buildServer({ publicDir: directory })
})

afterAll(() => {
  store.closeBookOfRecord()
  rmSync(directory, { recursive: true })
})

beforeEach(() => {
  store.bookOfRecord().exec(
    `DELETE FROM board_games; DELETE FROM people;
     INSERT INTO people (id, position, display_name, created_at)
       VALUES ('ada', 0, 'Ada', '2026'), ('grace', 1, 'Grace', '2026');
     INSERT INTO board_games (id, name, min_players, max_players, created_at, updated_at)
       VALUES ('harbour-lantern', 'Harbour Lantern', 2, 5, '2026', '2026'),
              ('quarry-duel', 'Quarry Duel', 2, 2, '2026', '2026');
     INSERT INTO board_game_boxes (id, game_id, label, created_at)
       VALUES ('one', 'harbour-lantern', 'Harbour Lantern', '2026'),
              ('two', 'quarry-duel', 'Quarry Duel', '2026')`,
  )
})

const send = async <T = RunningGameState>(
  method: string,
  path = "",
  body?: unknown,
): Promise<{ body: T; status: number }> => {
  const answer = await api.request(`${RUNNING}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body) }),
  })
  return {
    body: (await answer.json()) as T,
    status: answer.status,
  }
}

const start = async (gameId = "harbour-lantern") => {
  const { body } = await send("POST", "", {
    gameId,
    personIds: ["ada", "grace"],
  })
  return body.running?.playId ?? "(not started)"
}

test("start, read, pause, resume, and end, with the people from the start", async () => {
  expect(await send("GET")).toMatchObject({
    body: { running: null },
    status: 200,
  })
  const id = await start()
  expect(await send("GET")).toMatchObject({
    body: {
      running: {
        gameId: "harbour-lantern",
        pausedAt: null,
        peopleCount: 2,
        playId: id,
        title: "Harbour Lantern",
      },
    },
  })
  const paused = await send("POST", `/${id}/pause`)
  expect(paused.body.running?.pausedAt).not.toBeNull()
  const resumed = await send("POST", `/${id}/resume`)
  expect(resumed.body.running?.pausedAt).toBeNull()

  expect(
    await send("POST", `/${id}/end`, {}),
  ).toMatchObject({
    body: {
      knownHow: [],
      play: {
        durationSeconds: 0,
        gameId: "harbour-lantern",
        id,
        personIds: ["ada", "grace"],
      },
      running: null,
    },
    status: 200,
  })
  const { games } = (await (
    await api.request("/api/board-games")
  ).json()) as { games: unknown[] }
  expect(games).toMatchObject([
    {
      averagePlaySeconds: 0,
      playCount: 1,
      playedBy: ["ada", "grace"],
      timedPlayCount: 1,
    },
    {
      averagePlaySeconds: null,
      playCount: 0,
      timedPlayCount: 0,
    },
  ])
})

test("never says who is playing, because other apps read it", async () => {
  await start()
  const text = JSON.stringify((await send("GET")).body)
  expect(text).not.toMatch(/ada|grace/i)
})

test.each([
  ["no game", { personIds: [] }, 404],
  [
    "a game nobody owns",
    { gameId: "x", personIds: [] },
    404,
  ],
  ["no answer about who", { gameId: "quarry-duel" }, 400],
  [
    "a stranger",
    { gameId: "quarry-duel", personIds: ["zed"] },
    400,
  ],
])("start with %s is refused", async (_, body, status) => {
  expect((await send("POST", "", body)).status).toBe(status)
  expect((await send("GET")).body.running).toBeNull()
})

test("a second start is refused and says which game runs", async () => {
  const id = await start()
  expect(
    await send<{ error: string }>("POST", "", {
      gameId: "quarry-duel",
      personIds: [],
    }),
  ).toEqual({
    body: {
      error:
        "“Harbour Lantern” is still running. End it or cancel it first.",
    },
    status: 409,
  })
  expect((await send("GET")).body.running?.playId).toBe(id)
})

test("an end time needs its time zone", async () => {
  const id = await start()
  for (const endedAt of ["2026-08-25T20:00", 5, null])
    expect(
      (await send("POST", `/${id}/end`, { endedAt }))
        .status,
    ).toBe(400)
  expect((await send("GET")).body.running?.playId).toBe(id)
})

test("cancel logs nothing, and a second cancel says it is gone", async () => {
  const id = await start()
  expect(await send("DELETE", `/${id}`)).toMatchObject({
    body: { running: null },
    status: 200,
  })
  expect((await send("DELETE", `/${id}`)).status).toBe(409)
  expect(
    store
      .bookOfRecord()
      .prepare("SELECT * FROM board_game_plays")
      .all(),
  ).toEqual([])
})

test("the live channel sends it on connect and on every change", async () => {
  await start()
  const stream = await api.request("/api/events")
  const reader = stream.body?.getReader()
  const decoder = new TextDecoder()
  const titles: (string | null)[] = []
  let text = ""
  const readUntil = async (count: number) => {
    while (reader && titles.length < count) {
      const step = await reader.read()
      if (step.done) return
      text += decoder.decode(step.value, { stream: true })
      const frames = text.split("\n\n")
      text = frames.pop() ?? ""
      for (const frame of frames)
        if (frame.includes("event: board-game")) {
          const { running } = JSON.parse(
            /^data: (.*)$/m.exec(frame)?.[1] ?? "{}",
          ) as RunningGameState
          titles.push(
            running &&
              `${running.title}${running.pausedAt ? " paused" : ""}`,
          )
        }
    }
  }
  await readUntil(1)
  const id = (await send("GET")).body.running?.playId
  await send("POST", `/${id}/pause`)
  await send("POST", `/${id}/resume`)
  // A refused change says nothing.
  await send("POST", "/gone/pause")
  // A merge moves the game that is being played to another title.
  await api.request("/api/board-games/quarry-duel/merge", {
    body: JSON.stringify({
      fromIds: ["harbour-lantern"],
    }),
    method: "POST",
  })
  await send("POST", `/${id}/end`, {})
  await readUntil(5)
  await reader?.cancel()
  expect(titles).toEqual([
    "Harbour Lantern",
    "Harbour Lantern paused",
    "Harbour Lantern",
    "Quarry Duel",
    null,
  ])
})
