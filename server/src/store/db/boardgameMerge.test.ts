// THE MERGE EDITOR'S RULES. Three promises, and each block below holds one of them:
//
//   1. Nothing that belongs to a game is lost by a merge, a split, or a rename: plays and who was
//      at them, "knows the rules" claims, tags, links, ways to play, and the owner's settings.
//   2. The next sync or CSV import keeps the edit. These run the REAL import, not a stand-in.
//   3. Starting the server again, with a seed file that says otherwise, neither reverses nor
//      doubles a rule the owner made.
//
// EVERY TITLE HERE IS INVENTED. This repo is public. The cast is Ada, Grace and Linus.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import {
  parseCsvRecords,
  readCsvRow,
} from "../../boardgames/import/csv.js"
import { defined } from "../../defined.js"
import { boardGamesRepositoryClient } from "../../providers/board-game-picker-client.js"
import {
  openSqlite,
  type SqliteDatabase,
} from "../sqlite.js"
import {
  importBoardGameRows,
  type SourceRow,
} from "./boardgameImport.js"
import {
  type BoardGameMergeChange,
  listMergedTitles,
  MergeRefusal,
  rekeyMergedTitlePerson,
  saveBoardGameMerge,
} from "./boardgameMerge.js"
import {
  knownHowForGame,
  logBoardGamePlay,
  setBoardGameKnownHow,
} from "./boardgamePlays.js"
import { loadGroupingRules } from "./boardgameRules.js"
import {
  endRunningGame,
  readRunningGame,
  startRunningGame,
} from "./boardgameRunning.js"
import { applyBoardGameSync } from "./boardgameSync.js"
import {
  getBoardGame,
  listBoardGamePlays,
  listBoardGames,
  rekeyBoardGamePerson,
} from "./boardgames.js"
import { migrate, prepareChecked } from "./open.js"

const directory = mkdtempSync(join(tmpdir(), "qp-merge-"))
afterAll(() => rmSync(directory, { recursive: true }))

const LANTERN = "harbour-lantern"
const DUEL = "quarry-duel"
const WRIGHT = "tidewright"
const NOW = "2026-08-25T20:00:00.000Z"

const row = (
  name: string,
  bggId: number | null,
  over: Partial<SourceRow> = {},
): SourceRow => ({
  bestWith: [],
  bggId,
  kind: "standalone",
  maxPlayers: 4,
  maxPlaytime: null,
  minAge: null,
  minPlayers: 2,
  minPlaytime: null,
  name,
  publishers: [],
  rating: null,
  recommendedWith: [],
  versionLanguages: [],
  versionNickname: null,
  versionYear: null,
  weight: null,
  yearPublished: null,
  ...over,
})

const SHELF = [
  row("Harbour Lantern", 100001, { maxPlayers: 5 }),
  row("Harbour Lantern: Night Watch", 100011, {
    kind: "expansion",
  }),
  row("Quarry Duel", 100002, { maxPlayers: 2 }),
  row("Tidewright", 100003),
  row("Amber Signal", 100004),
]

/** The shelf as the real sync writes it, with the same three people on the roster. */
const shelf = (rows = SHELF): SqliteDatabase => {
  const db = openSqlite(":memory:")
  migrate(db)
  for (const [position, name] of [
    "Ada",
    "Grace",
    "Linus",
  ].entries())
    db.prepare(
      "INSERT INTO people (id, position, display_name, created_at) VALUES (?, ?, ?, ?)",
    ).run(name.toLowerCase(), position, name, NOW)
  applyBoardGameSync(rows, db)
  for (const { boxes } of listBoardGames(db))
    for (const box of boxes)
      db.prepare(
        "UPDATE board_game_boxes SET image_path = ? WHERE id = ?",
      ).run(`/images/${box.bggId}-600.webp`, box.id)
  db.exec(
    "UPDATE board_games SET image_path = '/images/' || bgg_id || '-600.webp'",
  )
  return db
}

const merge = (
  db: SqliteDatabase,
  gameId: string,
  change: BoardGameMergeChange,
) => saveBoardGameMerge(gameId, change, db).game

const game = (db: SqliteDatabase, id: string) =>
  defined(getBoardGame(id, db))

const boxId = (
  db: SqliteDatabase,
  gameId: string,
  label: string,
) =>
  defined(
    game(db, gameId).boxes.find(
      (box) => box.label === label,
    ),
  ).id

const labels = (db: SqliteDatabase, id: string) =>
  game(db, id).boxes.map((box) => box.label)

/** Title -> its boxes, which is the whole of what a sync could get wrong. */
const layout = (db: SqliteDatabase) =>
  Object.fromEntries(
    listBoardGames(db).map((one) => [
      `${one.id} | ${one.name} | ${one.bggId}`,
      one.boxes.map((box) => box.label),
    ]),
  )

const play = (
  db: SqliteDatabase,
  gameId: string,
  personIds: string[],
) =>
  // Timed, and each one another time, so a duration that is lost or swapped shows.
  logBoardGamePlay(
    {
      durationSeconds: 600 + listBoardGamePlays(db).length,
      gameId,
      personIds,
      playedAt: NOW,
    },
    db,
  ).id

const playsOf = (db: SqliteDatabase, gameId: string) =>
  listBoardGamePlays(db)
    .filter((one) => one.gameId === gameId)
    .map((one) => [one.id, [...one.playerIds].sort()])
    .sort()

/** Each play of a game, and how long it took. */
const secondsOf = (db: SqliteDatabase, gameId: string) =>
  Object.fromEntries(
    listBoardGamePlays(db)
      .filter((one) => one.gameId === gameId)
      .map((one) => [one.id, one.durationSeconds]),
  )

/** Start a game, and answer the id its play will have. */
const start = (
  db: SqliteDatabase,
  gameId: string,
  personIds: string[],
): string => {
  startRunningGame({ gameId, personIds }, db, new Date(NOW))
  return defined(running(db)).playId
}

const running = (db: SqliteDatabase) =>
  readRunningGame(db, new Date(NOW)).running

/** Half an hour after it started. */
const end = (db: SqliteDatabase, id: string) =>
  endRunningGame(
    { id },
    db,
    new Date(Date.parse(NOW) + 30 * 60_000),
  )

const knows = (
  db: SqliteDatabase,
  gameId: string,
  personId: string,
  confirmedAt = NOW,
) =>
  db
    .prepare(
      `INSERT INTO board_game_known_how (person_id, game_id, confirmed_at) VALUES (?, ?, ?)
       ON CONFLICT DO UPDATE SET confirmed_at = excluded.confirmed_at`,
    )
    .run(personId, gameId, confirmedAt)

/** Who, and since when: a date that moved is a claim that changed. */
const claims = (db: SqliteDatabase, gameId: string) =>
  knownHowForGame(gameId, db)
    .map(
      (claim) => `${claim.playerId} ${claim.confirmedAt}`,
    )
    .sort()

const JAN = "2026-01-01T00:00:00.000Z"
const FEB = "2026-02-01T00:00:00.000Z"
const MAR = "2026-03-01T00:00:00.000Z"

/** Another box of the same game arrives, and the family rule makes the merged title again. */
const buyQuarryAgain = (db: SqliteDatabase) => {
  db.exec(
    `INSERT INTO board_game_groupings (prefix, game_id, game_name, source, created_at)
     VALUES ('quarry duel', '${DUEL}', 'Quarry Duel', 'migration', '${NOW}')`,
  )
  applyBoardGameSync(
    [...SHELF, row("Quarry Duel: Second Edition", 100022)],
    db,
  )
  expect(labels(db, DUEL)).toEqual([
    "Quarry Duel: Second Edition",
  ])
}

const knownBy = (db: SqliteDatabase, gameId: string) =>
  knownHowForGame(gameId, db)
    .map((claim) => claim.playerId)
    .sort()

const tag = (
  db: SqliteDatabase,
  gameId: string,
  name: string,
) => {
  db.prepare(
    "INSERT OR IGNORE INTO board_game_categories (name, created_at) VALUES (?, ?)",
  ).run(name, NOW)
  db.prepare(
    "INSERT INTO board_game_category_members (game_id, name) VALUES (?, ?)",
  ).run(gameId, name)
}

const count = (db: SqliteDatabase, table: string) =>
  db
    .prepare<{ c: number }>(
      `SELECT COUNT(*) AS c FROM ${table}`,
    )
    .get()?.c

const refusal = (work: () => unknown): number => {
  try {
    work()
  } catch (error) {
    if (error instanceof MergeRefusal) return error.status
    throw error
  }
  throw new Error("nothing was refused")
}

describe("adding a game", () => {
  test("moves its boxes, plays, players, and claims", () => {
    const db = shelf()
    const own = play(db, LANTERN, ["ada"])
    const brought = play(db, DUEL, ["ada", "grace"])
    knows(db, LANTERN, "ada", "2026-01-01T00:00:00.000Z")
    knows(db, DUEL, "ada", "2026-03-01T00:00:00.000Z")
    knows(db, DUEL, "linus")

    const saved = merge(db, LANTERN, { fromIds: [DUEL] })

    expect(saved.boxes.map((box) => box.label)).toEqual([
      "Harbour Lantern",
      "Harbour Lantern: Night Watch",
      "Quarry Duel",
    ])
    expect(playsOf(db, LANTERN)).toEqual(
      [
        [own, ["ada"]],
        [brought, ["ada", "grace"]],
      ].sort(),
    )
    expect(secondsOf(db, LANTERN)).toEqual({
      [brought]: 601,
      [own]: 600,
    })
    expect(knownBy(db, LANTERN)).toEqual(["ada", "linus"])
    // The newer date, because it is the later time somebody said so.
    expect(
      knownHowForGame(LANTERN, db).find(
        (claim) => claim.playerId === "ada",
      )?.confirmedAt,
    ).toBe("2026-03-01T00:00:00.000Z")
    expect(
      listBoardGames(db).some((one) => one.id === DUEL),
    ).toBe(false)
  })

  test("adds its tags, links, and ways to play to the survivor's", () => {
    const db = shelf()
    tag(db, LANTERN, "Cozy")
    tag(db, DUEL, "Cozy")
    tag(db, DUEL, "Short")
    db.exec(
      `INSERT INTO board_game_links (id, game_id, kind, label, url, source, created_at) VALUES
         ('l1', '${DUEL}', 'rulebook', 'Rules', 'https://example.invalid/duel.pdf', 'owner', '${NOW}');
       INSERT INTO board_game_modules (id, game_id, name, source, box_id, created_at) VALUES
         ('m1', '${DUEL}', 'Deep pit', 'owner', '${DUEL}--quarry-duel', '${NOW}')`,
    )
    const saved = merge(db, LANTERN, { fromIds: [DUEL] })
    expect(saved.ownerCategories).toEqual(["Cozy", "Short"])
    expect(saved.links.map((link) => link.url)).toEqual([
      "https://example.invalid/duel.pdf",
    ])
    expect(saved.modules).toMatchObject([
      {
        boxId: boxId(db, LANTERN, "Quarry Duel"),
        name: "Deep pit",
      },
    ])
  })

  test("a queue that still holds the old id gets the combined game", () => {
    const db = shelf()
    merge(db, LANTERN, { fromIds: [DUEL] })
    merge(db, WRIGHT, { fromIds: [LANTERN] })
    expect(getBoardGame(DUEL, db)?.id).toBe(WRIGHT)
    expect(getBoardGame(LANTERN, db)?.id).toBe(WRIGHT)
    expect(getBoardGame("no-such-game", db)).toBeNull()
  })

  test("refuses a game that is gone, and itself, and writes nothing", () => {
    const db = shelf()
    const before = layout(db)
    expect(
      refusal(() =>
        merge(db, LANTERN, {
          fromIds: [DUEL, "no-such-game"],
          name: "Both",
        }),
      ),
    ).toBe(409)
    expect(
      refusal(() =>
        merge(db, LANTERN, { fromIds: [LANTERN] }),
      ),
    ).toBe(400)
    expect(
      refusal(() =>
        merge(db, "no-such-game", { name: "x" }),
      ),
    ).toBe(404)
    expect(layout(db)).toEqual(before)
    expect(count(db, "board_game_groupings")).toBe(0)
  })
})

describe("splitting a box back out", () => {
  test("brings a merged title back exactly as it was", () => {
    const db = shelf()
    play(db, LANTERN, ["ada"])
    play(db, DUEL, ["ada", "grace"])
    knows(db, LANTERN, "ada", JAN)
    knows(db, DUEL, "ada", MAR)
    knows(db, DUEL, "linus")
    tag(db, LANTERN, "Cozy")
    tag(db, DUEL, "Cozy")
    tag(db, DUEL, "Short")
    db.exec(
      `INSERT INTO board_game_overrides (game_id, max_players, notes, image_path, is_excluded, is_excluded_source, updated_at)
       VALUES ('${DUEL}', 3, 'Missing one stone', '/images/mine-600.webp', 1, 'owner', '${NOW}')`,
    )
    const before = [LANTERN, DUEL].map((id) => ({
      game: game(db, id),
      known: claims(db, id),
      plays: playsOf(db, id),
      seconds: secondsOf(db, id),
    }))

    merge(db, LANTERN, { fromIds: [DUEL] })
    expect(game(db, LANTERN).notes).toBeNull()
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })

    expect(
      [LANTERN, DUEL].map((id) => ({
        game: game(db, id),
        known: claims(db, id),
        plays: playsOf(db, id),
        seconds: secondsOf(db, id),
      })),
    ).toEqual(before)
    expect(count(db, "board_game_merged_titles")).toBe(0)
  })

  test("a running game goes with its title, there and back, and keeps its clock", () => {
    const db = shelf()
    start(db, DUEL, ["ada", "grace"])
    const before = running(db)
    merge(db, LANTERN, { fromIds: [DUEL] })
    expect(running(db)).toEqual({
      ...before,
      coverUrl: "/api/board-games/images/100001-600.webp",
      gameId: LANTERN,
      title: "Harbour Lantern",
    })
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(running(db)).toEqual(before)
    expect(count(db, "board_game_running_people")).toBe(2)
  })

  test("a game that started before the merge and ended after it is its title's play", () => {
    const db = shelf()
    const own = play(db, LANTERN, ["linus"])
    const id = start(db, DUEL, ["ada"])
    merge(db, LANTERN, { fromIds: [DUEL] })
    expect(end(db, id).gameId).toBe(LANTERN)
    expect(game(db, LANTERN)).toMatchObject({
      averagePlaySeconds: 1_200,
      timedPlayCount: 2,
    })
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(playsOf(db, DUEL)).toEqual([[id, ["ada"]]])
    expect(secondsOf(db, DUEL)).toEqual({ [id]: 1_800 })
    expect(playsOf(db, LANTERN)).toEqual([[own, ["linus"]]])
    expect(secondsOf(db, LANTERN)).toEqual({ [own]: 600 })
    expect(game(db, DUEL).averagePlaySeconds).toBe(1_800)
  })

  test("a running game that a merged title brought goes along into the next merge", () => {
    const db = shelf()
    start(db, WRIGHT, ["ada"])
    merge(db, DUEL, { fromIds: [WRIGHT] })
    merge(db, LANTERN, { fromIds: [DUEL] })
    expect(running(db)?.gameId).toBe(LANTERN)
    // Tidewright brought it, so Quarry Duel alone does not take it.
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(running(db)?.gameId).toBe(LANTERN)
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Tidewright")],
    })
    expect(running(db)?.gameId).toBe(WRIGHT)
  })

  test("a game that started on the combined game stays on it", () => {
    const db = shelf()
    merge(db, LANTERN, { fromIds: [DUEL] })
    start(db, LANTERN, ["ada"])
    const before = running(db)
    merge(db, LANTERN, {
      splitBoxIds: [
        boxId(db, LANTERN, "Quarry Duel"),
        boxId(db, LANTERN, "Harbour Lantern: Night Watch"),
      ],
    })
    expect(running(db)).toEqual(before)
  })

  test("a play and a claim made on the combined game stay on it", () => {
    const db = shelf()
    merge(db, LANTERN, { fromIds: [DUEL] })
    const after = play(db, LANTERN, ["grace"])
    setBoardGameKnownHow(
      { gameId: LANTERN, isKnown: true, personId: "grace" },
      db,
    )
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(playsOf(db, LANTERN)).toEqual([
      [after, ["grace"]],
    ])
    expect(knownBy(db, LANTERN)).toEqual(["grace"])
    expect(playsOf(db, DUEL)).toEqual([])
    expect(knownBy(db, DUEL)).toEqual([])
  })

  test("a claim taken back while merged does not come back", () => {
    const db = shelf()
    knows(db, DUEL, "ada")
    knows(db, DUEL, "linus")
    merge(db, LANTERN, { fromIds: [DUEL] })
    setBoardGameKnownHow(
      { gameId: LANTERN, isKnown: false, personId: "ada" },
      db,
    )
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(knownBy(db, DUEL)).toEqual(["linus"])
    expect(knownBy(db, LANTERN)).toEqual([])
  })

  test("a claim renewed while merged stays on both", () => {
    const db = shelf()
    knows(db, DUEL, "ada", "2026-01-01T00:00:00.000Z")
    merge(db, LANTERN, { fromIds: [DUEL] })
    play(db, LANTERN, ["ada"])
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(knownBy(db, DUEL)).toEqual(["ada"])
    expect(knownBy(db, LANTERN)).toEqual(["ada"])
  })

  test("two merged titles that brought the same claim each keep it", () => {
    const db = shelf()
    knows(db, DUEL, "ada")
    knows(db, WRIGHT, "ada", "2026-02-02T00:00:00.000Z")
    tag(db, DUEL, "Short")
    tag(db, WRIGHT, "Short")
    merge(db, LANTERN, { fromIds: [DUEL, WRIGHT] })

    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(knownBy(db, DUEL)).toEqual(["ada"])
    // Still the combined game's, because Tidewright is still in it.
    expect(knownBy(db, LANTERN)).toEqual(["ada"])
    expect(game(db, LANTERN).ownerCategories).toEqual([
      "Short",
    ])

    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Tidewright")],
    })
    expect(knownBy(db, WRIGHT)).toEqual(["ada"])
    expect(knownBy(db, LANTERN)).toEqual([])
    expect(game(db, LANTERN).ownerCategories).toEqual([])
  })

  test("both of them in one save, too", () => {
    const db = shelf()
    knows(db, DUEL, "ada")
    knows(db, WRIGHT, "ada")
    merge(db, LANTERN, { fromIds: [DUEL, WRIGHT] })
    merge(db, LANTERN, {
      splitBoxIds: [
        boxId(db, LANTERN, "Quarry Duel"),
        boxId(db, LANTERN, "Tidewright"),
      ],
    })
    expect(knownBy(db, DUEL)).toEqual(["ada"])
    expect(knownBy(db, WRIGHT)).toEqual(["ada"])
    expect(knownBy(db, LANTERN)).toEqual([])
  })

  test("a title merged into a merged title comes back with its own plays", () => {
    const db = shelf()
    const duelPlay = play(db, DUEL, ["ada"])
    const wrightPlay = play(db, WRIGHT, ["grace"])
    knows(db, WRIGHT, "grace")
    merge(db, DUEL, { fromIds: [WRIGHT] })
    merge(db, LANTERN, { fromIds: [DUEL] })
    expect(playsOf(db, LANTERN)).toHaveLength(2)

    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Tidewright")],
    })
    expect(playsOf(db, WRIGHT)).toEqual([
      [wrightPlay, ["grace"]],
    ])
    expect(knownBy(db, WRIGHT)).toEqual(["grace"])
    expect(playsOf(db, LANTERN)).toEqual([
      [duelPlay, ["ada"]],
    ])
    expect(knownBy(db, LANTERN)).toEqual([])
  })

  test("a merged title takes along what had been merged into it", () => {
    const db = shelf()
    play(db, DUEL, ["ada"])
    play(db, WRIGHT, ["grace"])
    knows(db, WRIGHT, "grace")
    merge(db, DUEL, { fromIds: [WRIGHT] })
    merge(db, LANTERN, { fromIds: [DUEL] })
    merge(db, LANTERN, {
      splitBoxIds: [
        boxId(db, LANTERN, "Quarry Duel"),
        boxId(db, LANTERN, "Tidewright"),
      ],
    })
    expect(labels(db, DUEL)).toEqual([
      "Quarry Duel",
      "Tidewright",
    ])
    expect(playsOf(db, DUEL)).toHaveLength(2)
    expect(knownBy(db, DUEL)).toEqual(["grace"])
    expect(playsOf(db, LANTERN)).toEqual([])
    expect(knownBy(db, LANTERN)).toEqual([])

    // And it can still be split out of there.
    merge(db, DUEL, {
      splitBoxIds: [boxId(db, DUEL, "Tidewright")],
    })
    expect(playsOf(db, WRIGHT)).toHaveLength(1)
    expect(knownBy(db, WRIGHT)).toEqual(["grace"])
    expect(knownBy(db, DUEL)).toEqual([])
  })

  test("a box that was never its own title starts with the tags and no history", () => {
    const db = shelf()
    play(db, LANTERN, ["ada"])
    knows(db, LANTERN, "ada")
    tag(db, LANTERN, "Cozy")
    merge(db, LANTERN, {
      splitBoxIds: [
        boxId(db, LANTERN, "Harbour Lantern: Night Watch"),
      ],
    })
    const made = game(db, "harbour-lantern-night-watch")
    expect(made).toMatchObject({
      bggId: 100011,
      imagePath: "/images/100011-600.webp",
      name: "Harbour Lantern: Night Watch",
      ownerCategories: ["Cozy"],
      playCount: 0,
    })
    expect(knownBy(db, made.id)).toEqual([])
    expect(playsOf(db, LANTERN)).toHaveLength(1)
    expect(knownBy(db, LANTERN)).toEqual(["ada"])
  })

  test("two copies of one box leave together", () => {
    const db = shelf([...SHELF, row("Quarry Duel", 100002)])
    merge(db, LANTERN, { fromIds: [DUEL] })
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(labels(db, DUEL)).toEqual([
      "Quarry Duel",
      "Quarry Duel",
    ])
    expect(labels(db, LANTERN)).not.toContain("Quarry Duel")
  })

  test("the listing and a chosen cover leave with their box", () => {
    const db = shelf()
    merge(db, LANTERN, { fromIds: [DUEL] })
    const duelBox = boxId(db, LANTERN, "Quarry Duel")
    merge(db, LANTERN, {
      coverBoxId: duelBox,
      listingBoxId: duelBox,
    })
    expect(game(db, LANTERN)).toMatchObject({
      bggId: 100002,
      imagePath: "/images/100002-600.webp",
    })
    merge(db, LANTERN, { splitBoxIds: [duelBox] })
    expect(game(db, LANTERN)).toMatchObject({
      bggId: 100001,
      imagePath: "/images/100001-600.webp",
      imageSource: "import",
    })
  })

  test("refuses to empty a game, and a box that is not in it", () => {
    const db = shelf()
    expect(
      refusal(() =>
        merge(db, DUEL, {
          splitBoxIds: [boxId(db, DUEL, "Quarry Duel")],
        }),
      ),
    ).toBe(400)
    expect(
      refusal(() =>
        merge(db, LANTERN, {
          splitBoxIds: [boxId(db, DUEL, "Quarry Duel")],
        }),
      ),
    ).toBe(409)
  })

  test("a merged title whose id was taken again comes back beside it", () => {
    const db = shelf()
    const old = play(db, DUEL, ["ada"])
    db.exec(
      `INSERT INTO board_game_modules (id, game_id, name, source, box_id, created_at) VALUES
         ('m1', '${DUEL}', 'Deep pit', 'owner', '${DUEL}--quarry-duel', '${NOW}')`,
    )
    merge(db, LANTERN, { fromIds: [DUEL] })
    buyQuarryAgain(db)
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(playsOf(db, `${DUEL}-2`)).toEqual([
      [old, ["ada"]],
    ])
    expect(playsOf(db, DUEL)).toEqual([])
    expect(game(db, `${DUEL}-2`).modules).toMatchObject([
      { boxId: boxId(db, `${DUEL}-2`, "Quarry Duel") },
    ])
  })

  test.each([LANTERN, WRIGHT])(
    "a title made again and merged into %s has a record of its own",
    (intoId) => {
      const db = shelf()
      const first = play(db, DUEL, ["ada"])
      knows(db, DUEL, "ada")
      merge(db, LANTERN, { fromIds: [DUEL] })
      buyQuarryAgain(db)
      const second = play(db, DUEL, ["grace"])
      merge(db, intoId, { fromIds: [DUEL] })

      merge(db, LANTERN, {
        splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
      })
      expect(playsOf(db, DUEL)).toEqual([[first, ["ada"]]])
      expect(knownBy(db, DUEL)).toEqual(["ada"])

      merge(db, intoId, {
        splitBoxIds: [
          boxId(db, intoId, "Quarry Duel: Second Edition"),
        ],
      })
      expect(playsOf(db, `${DUEL}-2`)).toEqual([
        [second, ["grace"]],
      ])
      expect(playsOf(db, intoId)).toEqual([])
    },
  )

  test("a title made again can take in the game it was merged into", () => {
    const db = shelf()
    const first = play(db, DUEL, ["ada"])
    const own = play(db, LANTERN, ["grace"])
    merge(db, LANTERN, { fromIds: [DUEL] })
    buyQuarryAgain(db)
    merge(db, DUEL, { fromIds: [LANTERN] })
    expect(playsOf(db, DUEL)).toHaveLength(2)
    merge(db, DUEL, {
      splitBoxIds: [
        boxId(db, DUEL, "Harbour Lantern"),
        boxId(db, DUEL, "Harbour Lantern: Night Watch"),
      ],
    })
    expect(playsOf(db, LANTERN)).toEqual([[own, ["grace"]]])
    merge(db, DUEL, {
      splitBoxIds: [boxId(db, DUEL, "Quarry Duel")],
    })
    expect(playsOf(db, `${DUEL}-2`)).toEqual([
      [first, ["ada"]],
    ])
  })

  // Every order of dates and of splits. The survivor never had the claim, or had an older one.
  test.each(
    [
      [JAN, MAR],
      [MAR, JAN],
      [FEB, FEB],
    ].flatMap(([duel, wright]) =>
      [null, FEB].flatMap((own) =>
        [
          [["Quarry Duel", "Tidewright"]],
          [["Quarry Duel"], ["Tidewright"]],
          [["Tidewright"], ["Quarry Duel"]],
        ].map((splits) => ({ duel, own, splits, wright })),
      ),
    ),
  )(
    "claims go back whatever the order: $own + $duel + $wright, split $splits",
    ({ duel, own, splits, wright }) => {
      const db = shelf()
      if (own) knows(db, LANTERN, "ada", own)
      knows(db, DUEL, "ada", duel)
      knows(db, WRIGHT, "ada", wright)
      merge(db, LANTERN, { fromIds: [DUEL, WRIGHT] })
      for (const names of splits)
        merge(db, LANTERN, {
          splitBoxIds: names.map((name) =>
            boxId(db, LANTERN, name),
          ),
        })
      expect(claims(db, DUEL)).toEqual([`ada ${duel}`])
      expect(claims(db, WRIGHT)).toEqual([`ada ${wright}`])
      expect(claims(db, LANTERN)).toEqual(
        own ? [`ada ${own}`] : [],
      )
    },
  )

  test("the newest claim that is left is the one that stays", () => {
    const db = shelf()
    knows(db, "amber-signal", "ada", MAR)
    knows(db, DUEL, "ada", FEB)
    knows(db, WRIGHT, "ada", JAN)
    merge(db, LANTERN, {
      fromIds: ["amber-signal", DUEL, WRIGHT],
    })
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Amber Signal")],
    })
    expect(claims(db, LANTERN)).toEqual([`ada ${FEB}`])
  })

  test("a claim taken back in the middle of two merges stays taken back", () => {
    const db = shelf()
    knows(db, WRIGHT, "ada", JAN)
    knows(db, LANTERN, "ada", FEB)
    merge(db, DUEL, { fromIds: [WRIGHT] })
    setBoardGameKnownHow(
      { gameId: DUEL, isKnown: false, personId: "ada" },
      db,
    )
    merge(db, LANTERN, { fromIds: [DUEL] })
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Tidewright")],
    })
    expect(claims(db, WRIGHT)).toEqual([])
    expect(claims(db, LANTERN)).toEqual([`ada ${FEB}`])
  })

  test("a claim follows a person whose id changed while it was merged", () => {
    const db = shelf()
    knows(db, DUEL, "player-ada", JAN)
    merge(db, LANTERN, { fromIds: [DUEL] })
    rekeyMergedTitlePerson("player-ada", "ada", db)
    rekeyBoardGamePerson("player-ada", "ada", db)
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(claims(db, DUEL)).toEqual([`ada ${JAN}`])
    expect(claims(db, LANTERN)).toEqual([])
  })

  // One person under two ids, joined while the game is merged. Every split must give each game the
  // claim it had, and the combined game must keep one that is its own.
  test.each([
    { duelId: "player-ada", own: MAR, ownId: "ada" },
    { duelId: "player-ada", own: JAN, ownId: "ada" },
    { duelId: "ada", own: MAR, ownId: "player-ada" },
    { duelId: "ada", own: JAN, ownId: "player-ada" },
    { duelId: "player-ada", own: null, ownId: "ada" },
  ])(
    "two ids of one person become one: $duelId on the added game, $ownId $own",
    ({ duelId, own, ownId }) => {
      const db = shelf()
      if (own) knows(db, LANTERN, ownId, own)
      knows(db, DUEL, duelId, FEB)
      knows(db, WRIGHT, "ada", JAN)
      knows(db, WRIGHT, "player-ada", FEB)
      merge(db, LANTERN, { fromIds: [DUEL, WRIGHT] })
      rekeyMergedTitlePerson("player-ada", "ada", db)
      rekeyBoardGamePerson("player-ada", "ada", db)
      expect(claims(db, LANTERN)).toEqual([
        `ada ${own === MAR ? MAR : FEB}`,
      ])
      for (const name of ["Quarry Duel", "Tidewright"])
        merge(db, LANTERN, {
          splitBoxIds: [boxId(db, LANTERN, name)],
        })
      expect(claims(db, DUEL)).toEqual([`ada ${FEB}`])
      expect(claims(db, WRIGHT)).toEqual([`ada ${FEB}`])
      expect(claims(db, LANTERN)).toEqual(
        own ? [`ada ${own}`] : [],
      )
    },
  )

  test("a claim taken back and stated again does not bring the old one back", () => {
    const db = shelf()
    knows(db, DUEL, "ada", JAN)
    merge(db, LANTERN, { fromIds: [DUEL] })
    setBoardGameKnownHow(
      { gameId: LANTERN, isKnown: false, personId: "ada" },
      db,
    )
    knows(db, LANTERN, "ada", MAR)
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(claims(db, DUEL)).toEqual([])
    expect(claims(db, LANTERN)).toEqual([`ada ${MAR}`])
  })

  test("a way to play that two titles share keeps the box of the one that stays", () => {
    const db = shelf()
    for (const id of [DUEL, WRIGHT])
      db.prepare(
        "INSERT INTO board_game_modules (id, game_id, name, box_id, created_at) VALUES (?, ?, 'Solo', ?, ?)",
      ).run(
        `solo-${id}`,
        id,
        defined(game(db, id).boxes[0]).id,
        NOW,
      )
    db.exec(
      `INSERT INTO board_game_modules (id, game_id, name, box_id, created_at)
       VALUES ('solo-amber', 'amber-signal', 'Solo', NULL, '${NOW}')`,
    )
    // The last one names no box, and it is the first one asked.
    merge(db, LANTERN, {
      fromIds: [DUEL, WRIGHT, "amber-signal"],
    })
    const soloBox = (id: string) =>
      prepareChecked<{ label: string | null }>(
        db,
        `SELECT b.label FROM board_game_modules m LEFT JOIN board_game_boxes b ON b.id = m.box_id
          WHERE m.game_id = :id AND m.name = 'Solo'`,
      ).get({ id })?.label
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(soloBox(LANTERN)).toBe("Tidewright")
    expect(soloBox(DUEL)).toBe("Quarry Duel")
  })

  test("a tag deleted from the collection does not stop a split", () => {
    const db = shelf()
    tag(db, DUEL, "Short")
    tag(db, DUEL, "Cozy")
    merge(db, LANTERN, { fromIds: [DUEL] })
    db.exec(
      "DELETE FROM board_game_categories WHERE name = 'Short'",
    )
    merge(db, LANTERN, {
      splitBoxIds: [boxId(db, LANTERN, "Quarry Duel")],
    })
    expect(game(db, DUEL).ownerCategories).toEqual(["Cozy"])
  })

  test("a box split out in the save that adds a game takes nothing of that game", () => {
    const db = shelf()
    tag(db, LANTERN, "Cozy")
    tag(db, DUEL, "Short")
    merge(db, LANTERN, {
      fromIds: [DUEL],
      splitBoxIds: [
        boxId(db, LANTERN, "Harbour Lantern: Night Watch"),
      ],
    })
    expect(
      game(db, "harbour-lantern-night-watch")
        .ownerCategories,
    ).toEqual(["Cozy"])
    expect(labels(db, LANTERN)).toEqual([
      "Harbour Lantern",
      "Quarry Duel",
    ])
  })

  test("a game with no box is not merged, because it could not come back", () => {
    const db = shelf()
    db.exec(
      `INSERT INTO board_games (id, name, min_players, max_players, source, created_at, updated_at)
       VALUES ('by-hand', 'Typed By Hand', 2, 2, 'owner', '${NOW}', '${NOW}')`,
    )
    expect(
      refusal(() =>
        merge(db, LANTERN, { fromIds: ["by-hand"] }),
      ),
    ).toBe(400)
  })
})

describe("name, listing, and cover", () => {
  test("a rename keeps the id and everything on it", () => {
    const db = shelf()
    play(db, DUEL, ["ada"])
    knows(db, DUEL, "ada")
    tag(db, DUEL, "Short")
    merge(db, DUEL, { name: "  The Quarry  " })
    expect(game(db, DUEL)).toMatchObject({
      name: "The Quarry",
      ownerCategories: ["Short"],
      playCount: 1,
    })
    expect(knownBy(db, DUEL)).toEqual(["ada"])
    expect(
      refusal(() => merge(db, DUEL, { name: " " })),
    ).toBe(400)
  })

  test("the listing can be any owned box, or one no box carries", () => {
    const db = shelf()
    const nightWatch = boxId(
      db,
      LANTERN,
      "Harbour Lantern: Night Watch",
    )
    const first = saveBoardGameMerge(
      LANTERN,
      { listingBoxId: nightWatch },
      db,
    )
    expect(first.isListingChanged).toBe(true)
    expect(first.game).toMatchObject({
      bggId: 100011,
      imagePath: "/images/100011-600.webp",
    })
    expect(
      merge(db, LANTERN, { listingBggId: 900001 }),
    ).toMatchObject({
      bggId: 900001,
      // Not the picture of the listing it had. A box's own, until the new one arrives.
      imagePath: "/images/100001-600.webp",
    })
    expect(
      db
        .prepare<{ image_path: string | null }>(
          "SELECT image_path FROM board_games WHERE id = ?",
        )
        .get(LANTERN)?.image_path,
    ).toBeNull()
  })

  test("a cover is a box's art, and null follows the listing again", () => {
    const db = shelf()
    const nightWatch = boxId(
      db,
      LANTERN,
      "Harbour Lantern: Night Watch",
    )
    expect(
      merge(db, LANTERN, { coverBoxId: nightWatch }),
    ).toMatchObject({
      imagePath: "/images/100011-600.webp",
      imageSource: "owner",
    })
    // A cover is not a grouping rule.
    expect(count(db, "board_game_groupings")).toBe(0)
    expect(
      merge(db, LANTERN, { coverBoxId: null }).imagePath,
    ).toBe("/images/100001-600.webp")
    db.exec("UPDATE board_game_boxes SET image_path = NULL")
    expect(
      refusal(() =>
        merge(db, LANTERN, { coverBoxId: nightWatch }),
      ),
    ).toBe(400)
  })

  test("says what each merged title would bring back", () => {
    const db = shelf()
    play(db, DUEL, ["ada"])
    merge(db, LANTERN, { fromIds: [DUEL] })
    play(db, LANTERN, ["ada"])
    expect(listMergedTitles(LANTERN, db)).toEqual([
      {
        boxLabels: ["Quarry Duel"],
        id: DUEL,
        mainBoxLabel: "Quarry Duel",
        name: "Quarry Duel",
        playCount: 1,
      },
    ])
  })
})

// The same rows as a collection export, because the CSV reader is the other real way in.
const CSV_COLUMNS =
  "objectname,objectid,itemtype,own,minplayers,maxplayers"
const csvOf = (rows: readonly SourceRow[]): string =>
  [
    CSV_COLUMNS,
    ...rows.map(
      (one) =>
        `"${one.name}",${one.bggId ?? ""},${one.kind},1,${one.minPlayers},${one.maxPlayers}`,
    ),
  ].join("\n")

describe.each([
  [
    "a sync",
    (db: SqliteDatabase, rows: SourceRow[]) => {
      applyBoardGameSync(rows, db)
    },
  ],
  [
    "a CSV import",
    (db: SqliteDatabase, rows: SourceRow[]) => {
      importBoardGameRows(
        parseCsvRecords(csvOf(rows))
          .filter((record) => record.own === "1")
          .map(readCsvRow),
        db,
      )
    },
  ],
])(
  "%s after an edit keeps the edit",
  (_name, runImport) => {
    test("merge, rename, listing, and cover", () => {
      const db = shelf()
      play(db, DUEL, ["ada"])
      merge(db, LANTERN, {
        fromIds: [DUEL],
        name: "Night Harbour",
      })
      merge(db, LANTERN, {
        coverBoxId: boxId(db, LANTERN, "Quarry Duel"),
        listingBoxId: boxId(
          db,
          LANTERN,
          "Harbour Lantern: Night Watch",
        ),
      })
      const edited = layout(db)
      expect(edited).toHaveProperty(
        `${LANTERN} | Night Harbour | 100011`,
      )

      runImport(db, SHELF)
      runImport(db, SHELF)

      expect(layout(db)).toEqual(edited)
      expect(game(db, LANTERN)).toMatchObject({
        imagePath: "/images/100002-600.webp",
        playCount: 1,
      })
      expect(count(db, "board_game_boxes")).toBe(5)
    })

    test("a listing that no box carries", () => {
      const db = shelf()
      merge(db, LANTERN, { listingBggId: 900001 })
      runImport(db, SHELF)
      expect(game(db, LANTERN).bggId).toBe(900001)
    })

    test("a split of a merged title, and of a box that matched by its name", () => {
      const db = shelf()
      play(db, DUEL, ["ada"])
      merge(db, LANTERN, { fromIds: [DUEL] })
      runImport(db, SHELF)
      merge(db, LANTERN, {
        splitBoxIds: [
          boxId(db, LANTERN, "Quarry Duel"),
          boxId(
            db,
            LANTERN,
            "Harbour Lantern: Night Watch",
          ),
        ],
      })
      const edited = layout(db)
      expect(Object.values(edited)).toContainEqual([
        "Harbour Lantern: Night Watch",
      ])
      runImport(db, SHELF)
      runImport(db, SHELF)
      expect(layout(db)).toEqual(edited)
      expect(game(db, DUEL).playCount).toBe(1)
    })

    test("a rename, when a new box has the shorter name", () => {
      const rows = [
        row("Harbour Lantern: Night Watch", 100011),
      ]
      const db = shelf(rows)
      const [only] = listBoardGames(db)
      merge(db, defined(only).id, { name: "Night Watch" })
      runImport(db, [
        row("Harbour Lantern", 100001),
        ...rows,
      ])
      expect(game(db, defined(only).id).name).toBe(
        "Night Watch",
      )
    })

    test("another game whose name was given to this one keeps its boxes and records", () => {
      const db = shelf()
      play(db, LANTERN, ["ada", "grace"])
      knows(db, LANTERN, "ada")
      tag(db, LANTERN, "Cozy")
      merge(db, DUEL, { name: "Harbour Lantern" })
      const edited = layout(db)
      runImport(db, SHELF)
      runImport(db, SHELF)
      expect(layout(db)).toEqual(edited)
      expect(game(db, LANTERN)).toMatchObject({
        ownerCategories: ["Cozy"],
        playCount: 1,
      })
      expect(knownBy(db, LANTERN)).toEqual(["ada"])
    })

    test("and so does an edition of the name it was given", () => {
      const rows = [
        ...SHELF,
        row("Lantern: Second Edition", 100031),
      ]
      const db = shelf(rows)
      const edition = "lantern-second-edition"
      play(db, edition, ["ada"])
      merge(db, DUEL, { name: "Lantern" })
      runImport(db, rows)
      expect(labels(db, DUEL)).toEqual(["Quarry Duel"])
      expect(game(db, edition).playCount).toBe(1)
    })

    test("a new box that differs by a symbol does not join a game that was split", () => {
      const rows = [
        row("Quarry", 100041),
        row("Quarry: Big Expansion", 100042, {
          kind: "expansion",
        }),
      ]
      const db = shelf(rows)
      merge(db, "quarry", {
        splitBoxIds: [boxId(db, "quarry", "Quarry")],
      })
      runImport(db, [...rows, row("Quarry!", 100043)])
      expect(labels(db, "quarry")).toEqual([
        "Quarry: Big Expansion",
      ])
      expect(labels(db, "quarry-2")).toEqual(["Quarry"])
    })

    test("a box that was sold and bought again goes back where it was put", () => {
      const db = shelf()
      merge(db, LANTERN, {
        fromIds: [DUEL],
        name: "Night Harbour",
      })
      const without = SHELF.filter(
        (one) => one.name !== "Quarry Duel",
      )
      runImport(db, without)
      expect(labels(db, LANTERN)).not.toContain(
        "Quarry Duel",
      )
      merge(db, LANTERN, { name: "Harbour Nights" })
      runImport(db, SHELF)
      expect(labels(db, LANTERN)).toContain("Quarry Duel")
      expect(game(db, LANTERN).name).toBe("Harbour Nights")
      expect(
        listBoardGames(db).some((one) => one.id === DUEL),
      ).toBe(false)
    })
  },
)

describe("starting the server again", () => {
  test("a changed seed neither reverses nor doubles an owner's rule", async () => {
    process.env.STORE_PATH = join(
      directory,
      "queuepilot.sqlite",
    )
    process.env.QUEUES_PATH = join(directory, "queues.yaml")
    const seedFile = join(directory, "seed.yaml")
    process.env.BOARD_GAME_GROUPING_SEED_PATH = seedFile
    vi.resetModules()
    const { bookOfRecord, closeBookOfRecord } =
      await import("./open.js")
    const { seedGroupingRules } = await import(
      "../migrate/boardgames.js"
    )

    const seed = (gameId: string, name: string) =>
      writeFileSync(
        seedFile,
        [
          "version: 1",
          "groupings:",
          ...["quarry duel", "harbour lantern night"]
            .filter(
              (prefix) =>
                gameId !== DUEL || prefix === "quarry duel",
            )
            .flatMap((prefix) => [
              `  - prefix: ${prefix}`,
              `    game_id: ${gameId}`,
              `    game_name: "${name}"`,
            ]),
          "",
        ].join("\n"),
      )
    seed(DUEL, "Quarry Duel")
    let db = bookOfRecord()
    expect(seedGroupingRules().seededGroupings).toBe(1)
    applyBoardGameSync(SHELF, db)
    merge(db, LANTERN, {
      fromIds: [DUEL],
      name: "Night Harbour",
    })
    const edited = layout(db)
    const owned = loadGroupingRules(db).owner

    // The same file again, and then one with a new rule for a box the owner has ruled on.
    for (const [gameId, name, added] of [
      [DUEL, "Quarry Duel", 0],
      ["seeded", "Seeded", 1],
    ] as const) {
      seed(gameId, name)
      closeBookOfRecord()
      db = bookOfRecord()
      expect(seedGroupingRules().seededGroupings).toBe(
        added,
      )
      seedGroupingRules()
      applyBoardGameSync(SHELF, db)
      expect(layout(db)).toEqual(edited)
      expect(loadGroupingRules(db).owner).toEqual(owned)
    }
    closeBookOfRecord()
  })

  test("a file from before this table gains it and keeps its rows", () => {
    const file = join(directory, "older.sqlite")
    const older = openSqlite(file)
    migrate(older)
    applyBoardGameSync(SHELF, older)
    older.exec("DROP TABLE board_game_merged_titles")
    const before = layout(older)
    older.close()

    const db = openSqlite(file)
    migrate(db)
    migrate(db)
    expect(layout(db)).toEqual(before)
    merge(db, LANTERN, { fromIds: [DUEL] })
    migrate(db)
    expect(listMergedTitles(LANTERN, db)).toHaveLength(1)
    db.close()
  })
})

test("every table that hangs off a game is one the merge moves", () => {
  // A merge deletes the title it adds, so a child table nobody moved loses its rows to
  // `ON DELETE CASCADE` with no error. A new one here means a decision in `boardgameMerge.ts`, and a
  // line in `deleteEmptyTitles()` of `boardgameImport.ts`.
  const db = shelf()
  const children = db
    .prepare<{ name: string }>(
      `SELECT DISTINCT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND f."table" = 'board_games' ORDER BY m.name`,
    )
    .all()
    .map((one) => one.name)
  expect(children).toEqual([
    "board_game_boxes",
    "board_game_category_members",
    "board_game_known_how",
    "board_game_links",
    "board_game_merged_titles",
    "board_game_modules",
    "board_game_overrides",
    "board_game_plays",
    "board_game_running",
  ])
})

describe("the provider client, with the id of a title that was merged away", () => {
  const client = (db: SqliteDatabase) =>
    boardGamesRepositoryClient({
      baseUrl: "http://picker.test",
      db,
    })

  test("a queue entry still finds the game, its plays, and where a new play goes", async () => {
    const db = shelf()
    logBoardGamePlay({ gameId: DUEL, personIds: [] }, db)
    merge(db, LANTERN, { fromIds: [DUEL] })

    const found = await client(db).game(DUEL)
    expect(found?.id).toBe(DUEL)
    expect(found?.name).toBe("Harbour Lantern")
    expect(await client(db).plays(DUEL)).toHaveLength(1)

    await client(db).logPlay(DUEL)
    expect(await client(db).plays(DUEL)).toHaveLength(2)
    expect(await client(db).plays(LANTERN)).toHaveLength(2)
  })

  test("an id that was never a game is still nothing", async () => {
    const db = shelf()
    expect(await client(db).game("no-such-game")).toBeNull()
    expect(await client(db).plays("no-such-game")).toEqual(
      [],
    )
    expect(
      await client(db).logPlay("no-such-game"),
    ).toBeNull()
  })
})

describe("an edit never moves the boxes of another game", () => {
  const records = (db: SqliteDatabase, id: string) => {
    play(db, id, ["ada"])
    knows(db, id, "ada")
  }
  const keepsRecords = (db: SqliteDatabase, id: string) => {
    expect(game(db, id).playCount).toBe(1)
    expect(knownBy(db, id)).toEqual(["ada"])
  }
  const exclude = (
    db: SqliteDatabase,
    id: string,
    source: "owner" | "sync",
  ) =>
    db
      .prepare(
        `INSERT INTO board_game_overrides (game_id, is_excluded, is_excluded_source, updated_at)
         VALUES (?, 1, ?, ?)`,
      )
      .run(id, source, NOW)
  const ruledLabels = (db: SqliteDatabase) =>
    loadGroupingRules(db)
      .owner.map((row) => row.boxLabel)
      .sort()

  test("a new box does not take the id of a game that was split, also after the other box is sold", () => {
    const quarry = [
      row("Quarry", 100041),
      row("Quarry: Big Expansion", 100042, {
        kind: "expansion",
      }),
    ]
    const db = shelf(quarry)
    records(db, "quarry")
    merge(db, "quarry", {
      splitBoxIds: [boxId(db, "quarry", "Quarry")],
    })
    applyBoardGameSync(
      [defined(quarry[1]), row("Quarry!", 100043)],
      db,
    )
    expect(labels(db, "quarry")).toEqual([
      "Quarry: Big Expansion",
    ])
    keepsRecords(db, "quarry")
  })

  test("a new box does not take the id of a game that was renamed", () => {
    const db = openSqlite(":memory:")
    migrate(db)
    db.exec(
      `INSERT INTO board_game_groupings
         (prefix, game_id, game_name, is_game_from_expansions, source, created_at)
       VALUES ('harbour lantern night watch', 'night-watch', 'Night Watch', 1, 'migration', '${NOW}')`,
    )
    const box = row(
      "Harbour Lantern: Night Watch",
      100011,
      {
        kind: "expansion",
      },
    )
    applyBoardGameSync([box], db)
    merge(db, "night-watch", {
      name: "Night Watch Standalone",
    })
    applyBoardGameSync(
      [box, row("Night Watch", 100051)],
      db,
    )
    expect(labels(db, "night-watch")).toEqual([
      "Harbour Lantern: Night Watch",
    ])
    expect(labels(db, "night-watch-2")).toEqual([
      "Night Watch",
    ])
  })

  test("a new box with the name AND the id of the game does join it", () => {
    const quarry = [
      row("Quarry", 100041),
      row("Quarry: Big Expansion", 100042, {
        kind: "expansion",
      }),
    ]
    const db = shelf(quarry)
    merge(db, "quarry", { listingBggId: 900001 })
    db.exec(
      "DELETE FROM board_game_groupings WHERE box_label = 'Quarry'",
    )
    db.exec(
      "DELETE FROM board_game_boxes WHERE label = 'Quarry'",
    )
    applyBoardGameSync(quarry, db)
    expect(labels(db, "quarry")).toEqual([
      "Quarry",
      "Quarry: Big Expansion",
    ])
  })

  test("a game the owner took off the shelf, behind one that was sold", () => {
    const rows = [
      row("Lantern", 100030),
      row("Lantern: Far Voyage", 100031),
      row("Quarry Duel", 100002),
    ]
    const db = shelf(rows)
    const hidden = "lantern-far-voyage"
    db.prepare(
      "UPDATE board_game_boxes SET label = 'Lantern: Deluxe' WHERE game_id = ?",
    ).run(hidden)
    records(db, hidden)
    exclude(db, "lantern", "sync")
    exclude(db, hidden, "owner")
    merge(db, DUEL, { name: "Lantern" })
    applyBoardGameSync(
      [row("Lantern: Deluxe", 100031), defined(rows[2])],
      db,
    )
    expect(labels(db, DUEL)).toEqual(["Quarry Duel"])
    keepsRecords(db, hidden)
  })

  test.each([
    ["aaa", "zzz"],
    ["zzz", "aaa"],
  ])(
    "two games whose names differ by a symbol, with box ids %s and %s",
    (plain, symbol) => {
      const rows = [
        row("Quarry!", 100041),
        row("Quarry", 100042),
        row("Ox", 100043),
      ]
      const db = shelf(rows)
      const setId = (label: string, id: string) =>
        db
          .prepare(
            "UPDATE board_game_boxes SET id = ? WHERE label = ?",
          )
          .run(id, label)
      setId("Quarry", plain)
      setId("Quarry!", symbol)
      expect(labels(db, "quarry-2")).toEqual(["Quarry"])
      records(db, "quarry-2")
      merge(db, "ox", { name: "Quarry" })
      for (const order of [rows, [...rows].reverse()]) {
        applyBoardGameSync(order, db)
        expect(labels(db, "ox")).toEqual(["Ox"])
        expect(labels(db, "quarry")).toEqual(["Quarry!"])
        keepsRecords(db, "quarry-2")
      }
    },
  )

  test("no box of another game gets a rule, because it stays without one", () => {
    const db = openSqlite(":memory:")
    migrate(db)
    db.exec(
      `INSERT INTO board_game_groupings (prefix, game_id, game_name, source, created_at)
       VALUES ('alpha chapter', 'alpha', 'Alpha', 'migration', '${NOW}')`,
    )
    const rows = [
      row("Alpha: Chapter 1", 100071),
      row("Alpha: Side Story", 100072, {
        kind: "expansion",
      }),
      row("Amber Signal", 100004),
      row("Tidewright", 100003),
    ]
    applyBoardGameSync(rows, db)
    const before = layout(db).valueOf()
    merge(db, "amber-signal", { name: "Alpha: Beta" })
    expect(ruledLabels(db)).toEqual(["Amber Signal"])
    applyBoardGameSync(rows, db)
    expect(labels(db, "alpha")).toEqual([
      "Alpha: Chapter 1",
      "Alpha: Side Story",
    ])
    expect(Object.keys(layout(db))).toHaveLength(
      Object.keys(before).length,
    )
  })

  // Names that share words, editions, and symbols, in many mixes. After each edit the same rows
  // are imported in another order, then without one game. No box moves, and no play is lost.
  test("whatever the names are", () => {
    let seed = 7
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const pick = <Value>(list: readonly Value[]): Value =>
      defined(list[Math.floor(random() * list.length)])
    const title = () =>
      pick([
        "Ox",
        "Quarry",
        "Quarry!",
        "Quarry?",
        "Lantern",
        "Harbour Lantern",
      ]) +
      pick([
        "",
        "",
        ": Deluxe",
        ": Night",
        ": Night Watch",
        " Second Edition",
        ": Night Deluxe",
        " Duel",
      ])
    const homes = (db: SqliteDatabase) =>
      new Map(
        listBoardGames(db).flatMap((one) =>
          one.boxes.map(
            (box) => [box.label, one.id] as const,
          ),
        ),
      )

    let edits = 0
    for (let round = 0; round < 250; round += 1) {
      const rows = [
        ...new Set(Array.from({ length: 8 }, title)),
      ].map((name, index) =>
        row(name, 100100 + index, {
          kind: random() < 0.3 ? "expansion" : "standalone",
        }),
      )
      const db = shelf(rows)
      const ids = listBoardGames(db).map((one) => one.id)
      if (ids.length < 2) continue
      for (const id of ids) play(db, id, ["ada"])

      const id = pick(ids)
      const name = title()
      const other = pick(ids.filter((one) => one !== id))
      merge(
        db,
        id,
        pick([
          { name },
          { fromIds: [other], name },
          { fromIds: [other] },
        ]),
      )
      edits += 1

      const placed = homes(db)
      const sold = pick([...placed.values()])
      for (const gone of [undefined, sold]) {
        const left = [...placed].filter(
          ([, home]) => home !== gone,
        )
        if (left.length === 0) continue
        applyBoardGameSync(
          rows
            .filter(
              (one) =>
                gone === undefined ||
                placed.get(one.name) !== gone,
            )
            .reverse(),
          db,
        )
        const now = homes(db)
        const story = `${rows.map((one) => `${one.name} (${one.kind})`).join(", ")}; ${id} is now ${name}`
        for (const [label, home] of left)
          expect(
            now.get(label),
            `${label} in ${story}`,
          ).toBe(home)
        expect(listBoardGamePlays(db), story).toHaveLength(
          ids.length,
        )
      }
    }
    expect(edits).toBeGreaterThan(200)
  })
})
