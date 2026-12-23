// A RUNNING GAME: the server holds the clock, and only a person ends it.
//
// decision 2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so.
// What a merge, a split, and an import do with it is in `boardgameMerge.test.ts` and
// `boardgameImportRecords.test.ts`.
//
// The cast is Ada, Grace and Linus, and every title is invented.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { defined } from "../../defined.js"
import {
  openSqlite,
  type SqliteDatabase,
} from "../sqlite.js"
import {
  knownHowForGame,
  logBoardGamePlay,
  setBoardGameKnownHow,
} from "./boardgamePlays.js"
import {
  cancelRunningGame,
  endRunningGame,
  RunningGameRefusal,
  readRunningGame,
  setRunningGamePaused,
  startRunningGame,
} from "./boardgameRunning.js"
import {
  getBoardGame,
  listBoardGameKnownHow,
  listBoardGamePlays,
  rekeyBoardGamePerson,
  unresolvedPersonIds,
} from "./boardgames.js"
import { migrate } from "./open.js"

const directory = mkdtempSync(join(tmpdir(), "qp-running-"))
afterAll(() => rmSync(directory, { recursive: true }))

const LANTERN = "harbour-lantern"
const EPIC = "amber-signal"
const START = Date.parse("2026-08-25T20:00:00.000Z")
/** So many minutes after the start. */
const at = (minutes: number) =>
  new Date(START + minutes * 60_000)

const seed = (db: SqliteDatabase): SqliteDatabase => {
  const game = db.prepare(
    `INSERT INTO board_games (id, name, min_players, max_players, max_playtime, image_path, created_at, updated_at)
     VALUES (?, ?, 2, 5, ?, ?, '2026', '2026')`,
  )
  game.run(
    LANTERN,
    "Harbour Lantern",
    60,
    "/images/100001-600.webp",
  )
  game.run(EPIC, "Amber Signal", 300, null)
  for (const [position, id] of [
    "ada",
    "grace",
    "linus",
  ].entries())
    db.prepare(
      "INSERT INTO people (id, position, display_name, created_at) VALUES (?, ?, ?, '2026')",
    ).run(id, position, id)
  return db
}

const fresh = (): SqliteDatabase => {
  const db = openSqlite(":memory:")
  migrate(db)
  return seed(db)
}

const start = (
  db: SqliteDatabase,
  gameId = LANTERN,
  personIds = ["ada", "grace"],
): string => {
  startRunningGame({ gameId, personIds }, db, at(0))
  return running(db).playId
}

const running = (db: SqliteDatabase, minutes = 0) =>
  defined(readRunningGame(db, at(minutes)).running)

const refusal = (work: () => unknown) => {
  try {
    work()
  } catch (error) {
    if (error instanceof RunningGameRefusal)
      return `${error.status} ${error.message}`
    throw error
  }
  return "allowed"
}

describe("start", () => {
  test("the state is the documented shape, and nothing is logged", () => {
    const db = fresh()
    const playId = start(db)
    expect(readRunningGame(db, at(12))).toEqual({
      running: {
        coverUrl: "/api/board-games/images/100001-600.webp",
        forgottenAfterSeconds: 4 * 3_600,
        gameId: LANTERN,
        pausedAt: null,
        pauses: [],
        peopleCount: 2,
        playedSeconds: 12 * 60,
        playId,
        startedAt: at(0).toISOString(),
        title: "Harbour Lantern",
      },
      serverTime: at(12).toISOString(),
    })
    expect(listBoardGamePlays(db)).toEqual([])
  })

  test("nothing running is an answer too", () => {
    expect(readRunningGame(fresh(), at(0))).toEqual({
      running: null,
      serverTime: at(0).toISOString(),
    })
  })

  test("a second game is refused by name, and the first one runs on", () => {
    const db = fresh()
    const playId = start(db)
    expect(
      refusal(() =>
        startRunningGame(
          { gameId: EPIC, personIds: [] },
          db,
          at(30),
        ),
      ),
    ).toBe(
      "409 “Harbour Lantern” is still running. End it or cancel it first.",
    )
    expect(running(db, 30)).toMatchObject({
      playedSeconds: 1_800,
      playId,
    })
  })

  test("the table itself holds one game, whatever asks", () => {
    const db = fresh()
    start(db)
    expect(() =>
      db.exec(
        `INSERT INTO board_game_running (id, game_id, started_at) VALUES ('two', '${EPIC}', '2026')`,
      ),
    ).toThrow(/UNIQUE/)
  })

  test("a server that restarts finds the same game and the same start", () => {
    const file = join(directory, "restart.sqlite")
    const before = openSqlite(file)
    migrate(before)
    seed(before)
    const playId = start(before)
    setRunningGamePaused(playId, true, before, at(10))
    before.close()

    const after = openSqlite(file)
    migrate(after)
    expect(running(after, 90)).toMatchObject({
      pausedAt: at(10).toISOString(),
      peopleCount: 2,
      playedSeconds: 600,
      playId,
      startedAt: at(0).toISOString(),
    })
    after.close()
  })
})

describe("end", () => {
  test("logs one play with the people from the start and the time it took", () => {
    const db = fresh()
    const playId = start(db)
    const play = endRunningGame({ id: playId }, db, at(72))
    expect(play).toEqual({
      durationSeconds: 72 * 60,
      gameId: LANTERN,
      id: playId,
      notes: null,
      playedAt: at(72).toISOString(),
      playerIds: ["ada", "grace"],
    })
    expect(listBoardGamePlays(db)).toEqual([play])
    expect(readRunningGame(db).running).toBeNull()
  })

  test("renews a claim, and never makes one", () => {
    const db = fresh()
    setBoardGameKnownHow(
      {
        confirmedAt: "2026-01-01T00:00:00.000Z",
        gameId: LANTERN,
        isKnown: true,
        personId: "ada",
      },
      db,
    )
    endRunningGame({ id: start(db) }, db, at(60))
    expect(listBoardGameKnownHow(db)).toEqual([
      {
        confirmedAt: at(60).toISOString(),
        gameId: LANTERN,
        playerId: "ada",
      },
    ])
  })

  test("sent twice, it is one play and the same answer", () => {
    const db = fresh()
    const id = start(db)
    const first = endRunningGame({ id }, db, at(60))
    expect(endRunningGame({ id }, db, at(75))).toEqual(
      first,
    )
    expect(listBoardGamePlays(db)).toHaveLength(1)
  })

  test("from a page that still shows an older game, it leaves the new one alone", () => {
    const db = fresh()
    const old = start(db)
    cancelRunningGame(old, db)
    const playId = start(db, EPIC)
    for (const work of [
      () => endRunningGame({ id: old }, db, at(5)),
      () => setRunningGamePaused(old, true, db, at(5)),
      () => cancelRunningGame(old, db),
    ])
      expect(refusal(work)).toBe(
        "409 That game is not running any more.",
      )
    expect(running(db, 5)).toMatchObject({
      pausedAt: null,
      playId,
    })
    expect(listBoardGamePlays(db)).toEqual([])
  })

  test("a corrected end gives the time and the date it really ended", () => {
    const db = fresh()
    const play = endRunningGame(
      {
        endedAt: at(50).toISOString(),
        id: start(db),
      },
      db,
      at(200),
    )
    expect(play.durationSeconds).toBe(50 * 60)
    expect(play.playedAt).toBe(at(50).toISOString())
  })

  test.each([
    [-1, "400 That end time is before the start."],
    [70, "400 That end time is in the future."],
  ])(
    "an end %i minutes after the start is refused, and the game runs on",
    (minutes, message) => {
      const db = fresh()
      const id = start(db)
      expect(
        refusal(() =>
          endRunningGame(
            { endedAt: at(minutes).toISOString(), id },
            db,
            at(60),
          ),
        ),
      ).toBe(message)
      expect(running(db, 60).playId).toBe(id)
      expect(listBoardGamePlays(db)).toEqual([])
    },
  )

  test("a phone whose clock is a minute ahead can still say now", () => {
    const db = fresh()
    const play = endRunningGame(
      { endedAt: at(61).toISOString(), id: start(db) },
      db,
      at(60),
    )
    expect(play.durationSeconds).toBe(3_600)
  })

  test("words that are no time are refused", () => {
    const db = fresh()
    expect(
      refusal(() =>
        endRunningGame(
          { endedAt: "2026-99-99T00:00Z", id: start(db) },
          db,
          at(60),
        ),
      ),
    ).toBe("400 That is not an end time.")
  })

  test("cancel logs nothing", () => {
    const db = fresh()
    cancelRunningGame(start(db), db)
    expect(readRunningGame(db).running).toBeNull()
    expect(listBoardGamePlays(db)).toEqual([])
    expect(
      db
        .prepare("SELECT * FROM board_game_running_people")
        .all(),
    ).toEqual([])
  })
})

describe("a forgotten game", () => {
  test("stays, is never logged by itself, and asks when it ended", () => {
    const db = fresh()
    const id = start(db)
    const morning = at(14 * 60)
    expect(running(db, 14 * 60).playedSeconds).toBe(
      14 * 3_600,
    )
    expect(listBoardGamePlays(db)).toEqual([])
    expect(
      refusal(() => endRunningGame({ id }, db, morning)),
    ).toBe(
      "400 “Harbour Lantern” has been running for a long time. Say when it ended.",
    )
    expect(running(db, 14 * 60).playId).toBe(id)
    expect(
      endRunningGame(
        { endedAt: at(80).toISOString(), id },
        db,
        morning,
      ).durationSeconds,
    ).toBe(80 * 60)
  })

  test("four hours, or twice the time on a long box", () => {
    const short = fresh()
    const long = fresh()
    const shortId = start(short)
    const longId = start(long, EPIC)
    expect(
      endRunningGame({ id: shortId }, short, at(240))
        .durationSeconds,
    ).toBe(240 * 60)
    expect(running(long).forgottenAfterSeconds).toBe(
      600 * 60,
    )
    expect(
      endRunningGame({ id: longId }, long, at(599))
        .durationSeconds,
    ).toBe(599 * 60)
  })
})

describe("pause", () => {
  test("the time in a pause does not count, however many there are", () => {
    const db = fresh()
    const id = start(db)
    setRunningGamePaused(id, true, db, at(10))
    expect(running(db, 25)).toMatchObject({
      pausedAt: at(10).toISOString(),
      playedSeconds: 600,
    })
    setRunningGamePaused(id, false, db, at(30))
    setRunningGamePaused(id, true, db, at(40))
    setRunningGamePaused(id, false, db, at(45))
    expect(running(db, 60)).toMatchObject({
      pausedAt: null,
      playedSeconds: 35 * 60,
    })
    expect(
      endRunningGame({ id }, db, at(60)).durationSeconds,
    ).toBe(35 * 60)
  })

  test("two phones that both press it make one pause", () => {
    const db = fresh()
    const id = start(db)
    setRunningGamePaused(id, true, db, at(10))
    setRunningGamePaused(id, true, db, at(12))
    setRunningGamePaused(id, false, db, at(20))
    setRunningGamePaused(id, false, db, at(22))
    expect(running(db, 30).pauses).toEqual([
      {
        endedAt: at(20).toISOString(),
        startedAt: at(10).toISOString(),
      },
    ])
  })

  test("ended while paused, it ended when it was paused", () => {
    const db = fresh()
    const id = start(db)
    setRunningGamePaused(id, true, db, at(45))
    // A night later. The clock stood still, so this is not a forgotten game.
    const play = endRunningGame({ id }, db, at(900))
    expect(play.durationSeconds).toBe(45 * 60)
    expect(play.playedAt).toBe(at(45).toISOString())
  })

  test("a corrected end before or inside a pause counts only what came before", () => {
    for (const [endMinutes, played] of [
      [15, 15],
      [25, 20],
      [40, 30],
    ] as const) {
      const db = fresh()
      const id = start(db)
      setRunningGamePaused(id, true, db, at(20))
      setRunningGamePaused(id, false, db, at(30))
      expect(
        endRunningGame(
          { endedAt: at(endMinutes).toISOString(), id },
          db,
          at(60),
        ).durationSeconds,
      ).toBe(played * 60)
    }
  })
})

describe("the average", () => {
  test("counts timed plays only, and a play without a time is not zero", () => {
    const db = fresh()
    const times = () => {
      const game = defined(getBoardGame(LANTERN, db))
      return [
        game.playCount,
        game.timedPlayCount,
        game.averagePlaySeconds,
      ]
    }
    expect(times()).toEqual([0, 0, null])
    const log = (durationSeconds?: number) =>
      logBoardGamePlay(
        {
          gameId: LANTERN,
          personIds: [],
          ...(durationSeconds === undefined
            ? {}
            : { durationSeconds }),
        },
        db,
      )
    log()
    expect(times()).toEqual([1, 0, null])
    log(3_600)
    log(1_801)
    log()
    expect(times()).toEqual([4, 2, 2_701])
  })
})

describe("the people of a running game", () => {
  test("follow an id that changed, also when both ids sit at the table", () => {
    const db = fresh()
    const id = start(db, LANTERN, [
      "ada",
      "player-ada",
      "player-grace",
    ])
    expect(unresolvedPersonIds(db)).toEqual([
      "player-ada",
      "player-grace",
    ])
    rekeyBoardGamePerson("player-ada", "ada", db)
    rekeyBoardGamePerson("player-grace", "grace", db)
    expect(running(db).peopleCount).toBe(2)
    expect(
      endRunningGame({ id }, db, at(5)).playerIds,
    ).toEqual(["ada", "grace"])
  })
})

test("a file from before the timer gains it, and its old plays have no duration", () => {
  const file = join(directory, "older.sqlite")
  const older = openSqlite(file)
  migrate(older)
  seed(older)
  older.exec(
    `DROP TABLE board_game_running_people;
     DROP TABLE board_game_running;
     ALTER TABLE board_game_plays DROP COLUMN duration_seconds;
     INSERT INTO board_game_plays (id, game_id, played_at, notes)
       VALUES ('old', '${LANTERN}', '2026-02-01T20:00:00.000Z', 'Close one');
     INSERT INTO board_game_play_people (play_id, person_id) VALUES ('old', 'ada')`,
  )
  setBoardGameKnownHow(
    {
      confirmedAt: "2026-02-01T20:00:00.000Z",
      gameId: LANTERN,
      isKnown: true,
      personId: "ada",
    },
    older,
  )
  older.close()

  const db = openSqlite(file)
  migrate(db)
  migrate(db)
  const old = {
    durationSeconds: null,
    gameId: LANTERN,
    id: "old",
    notes: "Close one",
    playedAt: "2026-02-01T20:00:00.000Z",
    playerIds: ["ada"],
  }
  expect(listBoardGamePlays(db)).toEqual([old])
  expect(knownHowForGame(LANTERN, db)).toHaveLength(1)
  expect(getBoardGame(LANTERN, db)).toMatchObject({
    averagePlaySeconds: null,
    playCount: 1,
    timedPlayCount: 0,
  })

  endRunningGame({ id: start(db) }, db, at(30))
  migrate(db)
  expect(getBoardGame(LANTERN, db)).toMatchObject({
    averagePlaySeconds: 1_800,
    playCount: 2,
    timedPlayCount: 1,
  })
  expect(listBoardGamePlays(db)).toContainEqual(old)
  db.close()
})
