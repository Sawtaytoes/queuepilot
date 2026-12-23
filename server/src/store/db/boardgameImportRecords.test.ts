// AN IMPORT NEVER COSTS A GAME ITS RECORDS. A sync rebuilds the boxes of the whole shelf from
// somebody else's list, and a game that lost its last box used to be deleted with its plays.
//
// Everything here runs the REAL import, and most of it asks one question: is the full record of
// one game still there? Cast and titles are invented. This repo is public.
import { describe, expect, test } from "vitest"
import {
  normalize,
  slugify,
} from "../../boardgames/import/grouping.js"
import { defined } from "../../defined.js"
import {
  openSqlite,
  type SqliteDatabase,
} from "../sqlite.js"
import {
  importBoardGameRows,
  type SourceRow,
} from "./boardgameImport.js"
import { saveBoardGameMerge } from "./boardgameMerge.js"
import {
  knownHowForGame,
  logBoardGamePlay,
  setBoardGameKnownHow,
} from "./boardgamePlays.js"
import { loadGroupingRules } from "./boardgameRules.js"
import {
  readRunningGame,
  startRunningGame,
} from "./boardgameRunning.js"
import { applyBoardGameSync } from "./boardgameSync.js"
import {
  getBoardGame,
  listBoardGamePlays,
  listBoardGames,
} from "./boardgames.js"
import { migrate, prepareChecked } from "./open.js"

const NOW = "2026-08-25T20:00:00.000Z"
const COVER = "/images/chosen-600.webp"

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

const DELUXE = row("Lantern: Deluxe", 100031)
const BASE = row("Lantern", 100030)
const STORM = row("Lantern: Storm", 100032, {
  kind: "expansion",
})
const DUEL = row("Quarry Duel", 100002)
const EDITION = "lantern-deluxe"

const shelf = (rows: SourceRow[]): SqliteDatabase => {
  const db = openSqlite(":memory:")
  migrate(db)
  db.exec(
    `INSERT INTO people (id, position, display_name, created_at)
     VALUES ('ada', 0, 'Ada', '${NOW}'), ('grace', 1, 'Grace', '${NOW}');
     INSERT INTO board_game_categories (name, created_at) VALUES ('Cozy', '${NOW}')`,
  )
  applyBoardGameSync(rows, db)
  return db
}

/** One of everything a person can give a game. */
const fill = (db: SqliteDatabase, id: string) => {
  logBoardGamePlay(
    {
      durationSeconds: 2_700,
      gameId: id,
      personIds: ["ada", "grace"],
    },
    db,
  )
  startRunningGame(
    { gameId: id, personIds: ["ada"] },
    db,
    new Date(NOW),
  )
  setBoardGameKnownHow(
    {
      confirmedAt: NOW,
      gameId: id,
      isKnown: true,
      personId: "ada",
    },
    db,
  )
  db.prepare(
    "INSERT INTO board_game_category_members (game_id, name) VALUES (?, 'Cozy')",
  ).run(id)
  db.prepare(
    `INSERT INTO board_game_links (id, game_id, kind, label, url, source, created_at)
     VALUES ('link', ?, 'rulebook', 'Rules', 'https://example.invalid/rules.pdf', 'owner', ?)`,
  ).run(id, NOW)
  db.prepare(
    "INSERT INTO board_game_modules (id, game_id, name, created_at) VALUES ('way', ?, 'Solo', ?)",
  ).run(id, NOW)
  db.prepare(
    `INSERT INTO board_game_overrides (game_id, max_players, notes, image_path, updated_at)
     VALUES (?, 6, 'Bring the big table', ?, ?)`,
  ).run(id, COVER, NOW)
}

const FULL = {
  cover: COVER,
  knownBy: ["ada"],
  links: ["https://example.invalid/rules.pdf"],
  maxPlayers: 6,
  modules: ["Solo"],
  notes: "Bring the big table",
  players: [["ada", "grace"]],
  running: { peopleCount: 1, startedAt: NOW },
  seconds: [2_700],
  tags: ["Cozy"],
}

/** The same record, read back the way the screens read it. */
const recordOf = (db: SqliteDatabase, id: string) => {
  const game = getBoardGame(id, db)
  if (!game) return null
  const { running } = readRunningGame(db)
  return {
    cover: game.imagePath,
    knownBy: knownHowForGame(id, db).map(
      (known) => known.playerId,
    ),
    links: game.links.map((link) => link.url),
    maxPlayers: game.maxPlayers,
    modules: game.modules.map((one) => one.name),
    notes: game.notes,
    players: listBoardGamePlays(db)
      .filter((play) => play.gameId === id)
      .map((play) => [...play.playerIds].sort()),
    running:
      running?.gameId === id
        ? {
            peopleCount: running.peopleCount,
            startedAt: running.startedAt,
          }
        : null,
    seconds: listBoardGamePlays(db)
      .filter((play) => play.gameId === id)
      .map((play) => play.durationSeconds),
    tags: game.ownerCategories,
  }
}

const labels = (db: SqliteDatabase, id: string) =>
  defined(getBoardGame(id, db)).boxes.map(
    (box) => box.label,
  )

const layout = (db: SqliteDatabase) =>
  Object.fromEntries(
    listBoardGames(db).map((game) => [
      game.id,
      game.boxes.map((box) => box.label).sort(),
    ]),
  )

const isExcluded = (db: SqliteDatabase, id: string) =>
  defined(getBoardGame(id, db)).isExcluded

const boxId = (
  db: SqliteDatabase,
  id: string,
  label: string,
) =>
  defined(
    defined(getBoardGame(id, db)).boxes.find(
      (box) => box.label === label,
    ),
  ).id

const boxNames = (db: SqliteDatabase) =>
  prepareChecked<{ label: string }>(
    db,
    "SELECT label FROM board_game_boxes ORDER BY label",
  )
    .all({})
    .map((box) => box.label)

const prefixRule = (
  db: SqliteDatabase,
  prefix: string,
  id: string,
  name: string,
) =>
  db
    .prepare(
      `INSERT INTO board_game_groupings (prefix, game_id, game_name, source, created_at)
       VALUES (?, ?, ?, 'migration', ?)`,
    )
    .run(prefix, id, name, NOW)

const confirmSeparate = (
  db: SqliteDatabase,
  name: string,
) =>
  db
    .prepare(
      `INSERT INTO board_game_grouping_reviews (box_label, status, reviewed_at)
       VALUES (?, 'confirmedSeparate', ?)`,
    )
    .run(normalize(name), NOW)

const IMPORTS = [
  ["a sync", applyBoardGameSync],
  ["a CSV import", importBoardGameRows],
] as const

describe("the base game of an owned edition arrives", () => {
  test.each(IMPORTS)(
    "in %s: the edition keeps its game, and the base is one more box of it",
    (_name, run) => {
      const db = shelf([DELUXE, DUEL])
      fill(db, EDITION)

      const rows = [DELUXE, DUEL, BASE]
      for (const order of [rows, [...rows].reverse()]) {
        run(order, db)

        expect(recordOf(db, EDITION)).toEqual(FULL)
        expect(layout(db)).toEqual({
          [EDITION]: ["Lantern", "Lantern: Deluxe"],
          "quarry-duel": ["Quarry Duel"],
        })
        expect(getBoardGame(EDITION, db)).toMatchObject({
          bggId: 100031,
          name: "Lantern: Deluxe",
        })
      }
    },
  )

  test("after a change to only the cover in the Merge editor", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    db.prepare(
      "UPDATE board_game_boxes SET image_path = '/images/deluxe-600.webp' WHERE game_id = ?",
    ).run(EDITION)
    saveBoardGameMerge(
      EDITION,
      { coverBoxId: boxId(db, EDITION, "Lantern: Deluxe") },
      db,
    )
    expect(loadGroupingRules(db).owner).toEqual([])

    applyBoardGameSync([BASE, DELUXE, DUEL], db)

    expect(recordOf(db, EDITION)).toEqual({
      ...FULL,
      cover: "/images/deluxe-600.webp",
    })
  })

  test("and it can be split out again, for good", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    const rows = [BASE, DELUXE, DUEL]
    applyBoardGameSync(rows, db)
    saveBoardGameMerge(
      EDITION,
      { splitBoxIds: [boxId(db, EDITION, "Lantern")] },
      db,
    )
    applyBoardGameSync(rows, db)

    expect(labels(db, "lantern")).toEqual(["Lantern"])
    expect(labels(db, EDITION)).toEqual(["Lantern: Deluxe"])
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("with its expansion, which goes to the same game", () => {
    const db = shelf([DELUXE, DUEL])
    applyBoardGameSync([STORM, BASE, DELUXE, DUEL], db)
    expect(layout(db)[EDITION]).toEqual([
      "Lantern",
      "Lantern: Deluxe",
      "Lantern: Storm",
    ])
  })

  test("two editions with a game each: the base is a third game, and nothing moves", () => {
    const db = shelf([
      DELUXE,
      row("Lantern: Anniversary", 100033),
      DUEL,
    ])
    fill(db, EDITION)
    applyBoardGameSync(
      [
        BASE,
        DELUXE,
        row("Lantern: Anniversary", 100033),
        DUEL,
      ],
      db,
    )
    expect(layout(db)).toEqual({
      lantern: ["Lantern"],
      "lantern-anniversary": ["Lantern: Anniversary"],
      [EDITION]: ["Lantern: Deluxe"],
      "quarry-duel": ["Quarry Duel"],
    })
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("an edition that somebody confirmed as a game of its own stays alone", () => {
    const db = shelf([DELUXE])
    confirmSeparate(db, "Lantern: Deluxe")
    fill(db, EDITION)
    applyBoardGameSync([BASE, DELUXE], db)
    expect(layout(db)).toEqual({
      lantern: ["Lantern"],
      [EDITION]: ["Lantern: Deluxe"],
    })
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("also when it was confirmed before it was bought", () => {
    const db = shelf([BASE])
    confirmSeparate(db, "Lantern: Deluxe")
    applyBoardGameSync([BASE, DELUXE], db)
    expect(layout(db)).toEqual({
      lantern: ["Lantern"],
      [EDITION]: ["Lantern: Deluxe"],
    })
  })

  test("a base that already has a game goes back to it, and not to the edition", () => {
    const twin = row("Lantern!", 100037)
    const db = shelf([BASE, twin])
    expect(labels(db, "lantern-2")).toEqual(["Lantern!"])
    fill(db, "lantern-2")
    saveBoardGameMerge(
      "lantern-2",
      { listingBggId: 100037 },
      db,
    )
    const storm = row("Zeppelin Storm", 100039)
    applyBoardGameSync([BASE, twin, storm], db)
    saveBoardGameMerge(
      "lantern-2",
      { fromIds: ["zeppelin-storm"] },
      db,
    )
    db.exec(
      "DELETE FROM board_game_groupings WHERE box_label = 'Lantern!'",
    )
    confirmSeparate(db, "Lantern!: Deluxe")
    const deluxe = row("Lantern!: Deluxe", 100038)
    applyBoardGameSync([BASE, storm, deluxe], db)
    db.exec("DELETE FROM board_game_grouping_reviews")
    applyBoardGameSync([twin, storm, deluxe], db)
    expect(labels(db, "lantern-2")).toEqual([
      "Lantern!",
      "Zeppelin Storm",
    ])
    expect(recordOf(db, "lantern-2")).toEqual(FULL)
  })

  test.each([
    ["with the edition", []],
    ["after the edition", [DELUXE]],
  ])(
    "a family rule for the edition alone keeps the two apart: bought %s",
    (_name, before) => {
      const db = shelf([DUEL])
      prefixRule(
        db,
        "lantern deluxe",
        "big-lantern",
        "Big Lantern",
      )
      applyBoardGameSync([...before, DUEL], db)
      applyBoardGameSync([BASE, DELUXE, DUEL], db)
      expect(layout(db)).toEqual({
        "big-lantern": ["Lantern: Deluxe"],
        lantern: ["Lantern"],
        "quarry-duel": ["Quarry Duel"],
      })
    },
  )

  test("an owner's rule for a box that was sold does not take the base in", () => {
    const db = shelf([DELUXE, DUEL])
    saveBoardGameMerge(
      "quarry-duel",
      { fromIds: [EDITION] },
      db,
    )
    applyBoardGameSync([DUEL], db)
    applyBoardGameSync([BASE, DELUXE, DUEL], db)
    expect(layout(db)).toEqual({
      lantern: ["Lantern"],
      "quarry-duel": ["Lantern: Deluxe", "Quarry Duel"],
    })
  })

  test("a game that only shares its first word is not an edition", () => {
    const db = shelf([row("Lantern Duel", 100034)])
    fill(db, "lantern-duel")
    applyBoardGameSync(
      [BASE, row("Lantern Duel", 100034)],
      db,
    )
    expect(layout(db)).toEqual({
      lantern: ["Lantern"],
      "lantern-duel": ["Lantern Duel"],
    })
    expect(recordOf(db, "lantern-duel")).toEqual(FULL)
  })

  test("the other way round, a new edition is a box of the base", () => {
    const db = shelf([BASE])
    fill(db, "lantern")
    applyBoardGameSync([BASE, DELUXE], db)
    expect(layout(db)).toEqual({
      lantern: ["Lantern", "Lantern: Deluxe"],
    })
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })
})

describe("a box is sold", () => {
  test("the only box: off the shelf with its records, and back when it is bought again", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    for (let night = 0; night < 2; night += 1) {
      applyBoardGameSync([DUEL], db)
      expect(isExcluded(db, EDITION)).toBe(true)
      expect(recordOf(db, EDITION)).toEqual(FULL)
      expect(labels(db, EDITION)).toEqual([
        "Lantern: Deluxe",
      ])
    }
    applyBoardGameSync([DELUXE, DUEL], db)
    expect(isExcluded(db, EDITION)).toBe(false)
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("a CSV without the game changes nothing on it", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    importBoardGameRows([DUEL], db)
    expect(isExcluded(db, EDITION)).toBe(false)
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("the base of two boxes: the game keeps its name and records, and gets the base back", () => {
    const db = shelf([BASE, DELUXE, DUEL])
    fill(db, "lantern")
    applyBoardGameSync([DELUXE, DUEL], db)
    expect(labels(db, "lantern")).toEqual([
      "Lantern: Deluxe",
    ])
    expect(getBoardGame("lantern", db)).toMatchObject({
      isExcluded: false,
      name: "Lantern",
    })
    expect(recordOf(db, "lantern")).toEqual(FULL)

    applyBoardGameSync([DELUXE, DUEL, BASE], db)
    expect(layout(db).lantern).toEqual([
      "Lantern",
      "Lantern: Deluxe",
    ])
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })

  test.each([
    ["alone", [BASE, DUEL]],
    [
      "beside another edition",
      [BASE, DUEL, row("Lantern: Anniversary", 100033)],
    ],
  ])(
    "both boxes, and the base is bought again %s: it goes back to its game",
    (_name, rows) => {
      const db = shelf([BASE, DELUXE, DUEL])
      fill(db, "lantern")
      applyBoardGameSync([DELUXE, DUEL], db)
      applyBoardGameSync([DUEL], db)
      expect(isExcluded(db, "lantern")).toBe(true)
      applyBoardGameSync(rows, db)
      expect(isExcluded(db, "lantern")).toBe(false)
      expect(labels(db, "lantern")).toContain("Lantern")
      expect(recordOf(db, "lantern")).toEqual(FULL)
      applyBoardGameSync([...rows, DELUXE], db)
      expect(labels(db, "lantern")).toEqual(
        expect.arrayContaining([
          "Lantern",
          "Lantern: Deluxe",
        ]),
      )
      expect(listBoardGames(db)).toHaveLength(2)
    },
  )

  test("the base of an expansion: the expansion does not go to another game", () => {
    const rows = [BASE, STORM, row("Lantern: Duel", 100035)]
    const db = shelf(rows)
    fill(db, "lantern")
    applyBoardGameSync(rows.slice(1), db)
    expect(layout(db).lantern).toEqual([
      "Lantern",
      "Lantern: Storm",
    ])
    expect(recordOf(db, "lantern")).toEqual(FULL)
    applyBoardGameSync(rows, db)
    expect(layout(db).lantern).toEqual([
      "Lantern",
      "Lantern: Storm",
    ])
  })

  test("nor does the edition of a new game that differs by a symbol join the sold base", () => {
    const db = shelf([BASE, STORM])
    fill(db, "lantern")
    applyBoardGameSync(
      [
        STORM,
        row("Lantern!", 100037),
        row("Lantern!: Deluxe", 100038),
      ],
      db,
    )
    expect(layout(db)).toEqual({
      lantern: ["Lantern", "Lantern: Storm"],
      "lantern-2": ["Lantern!", "Lantern!: Deluxe"],
    })
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })

  test("a new game that differs by a symbol does not get the records of the sold one", () => {
    const db = shelf([row("Quarry!", 100041), DUEL])
    fill(db, "quarry")
    applyBoardGameSync([DUEL], db)
    applyBoardGameSync([DUEL, row("Quarry?", 100042)], db)
    expect(recordOf(db, "quarry")).toEqual(FULL)
    expect(labels(db, "quarry")).toEqual(["Quarry!"])
    expect(isExcluded(db, "quarry")).toBe(true)
    expect(labels(db, "quarry-2")).toEqual(["Quarry?"])
  })
})

describe("a listing gets another name", () => {
  const RENAMED = row("Lighthouse Deluxe", 100031)

  test.each(IMPORTS)(
    "in %s: it is the same game with the new name",
    (_name, run) => {
      const db = shelf([DELUXE, DUEL])
      fill(db, EDITION)
      run([RENAMED, DUEL], db)
      expect(layout(db)).toEqual({
        [EDITION]: ["Lighthouse Deluxe"],
        "quarry-duel": ["Quarry Duel"],
      })
      expect(getBoardGame(EDITION, db)).toMatchObject({
        isExcluded: false,
        name: "Lighthouse Deluxe",
      })
      expect(recordOf(db, EDITION)).toEqual(FULL)
    },
  )

  test("a name the owner gave stays", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    saveBoardGameMerge(EDITION, { name: "The Big One" }, db)
    applyBoardGameSync([RENAMED, DUEL], db)
    expect(getBoardGame(EDITION, db)?.name).toBe(
      "The Big One",
    )
    expect(labels(db, EDITION)).toEqual([
      "Lighthouse Deluxe",
    ])
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("a merged title still comes back with its records on a split", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    saveBoardGameMerge(
      "quarry-duel",
      { fromIds: [EDITION] },
      db,
    )
    applyBoardGameSync([RENAMED, DUEL], db)
    expect(layout(db)).toEqual({
      "quarry-duel": ["Lighthouse Deluxe", "Quarry Duel"],
    })
    saveBoardGameMerge(
      "quarry-duel",
      {
        splitBoxIds: [
          boxId(db, "quarry-duel", "Lighthouse Deluxe"),
        ],
      },
      db,
    )
    applyBoardGameSync([RENAMED, DUEL], db)
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(labels(db, EDITION)).toEqual([
      "Lighthouse Deluxe",
    ])
  })

  test("to one that reads like another game: both keep their records", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    applyBoardGameSync(
      [row("Quarry Duel: Deluxe", 100031), DUEL],
      db,
    )
    expect(layout(db)).toEqual({
      [EDITION]: ["Quarry Duel: Deluxe"],
      "quarry-duel": ["Quarry Duel"],
    })
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("an answer that it is a game of its own follows it", () => {
    const db = shelf([DELUXE, DUEL])
    confirmSeparate(db, "Lantern: Deluxe")
    applyBoardGameSync([RENAMED, DUEL], db)
    expect([
      ...loadGroupingRules(db).confirmedSeparate,
    ]).toEqual(["lighthouse deluxe"])
  })

  const plays = (db: SqliteDatabase, id: string) =>
    logBoardGamePlay({ gameId: id, personIds: ["ada"] }, db)

  test("to the name of a merged box that was sold: the two do not mix", () => {
    const ox = row("Ox", 100061)
    const db = shelf([DELUXE, DUEL, ox])
    fill(db, EDITION)
    plays(db, "ox")
    saveBoardGameMerge(
      "quarry-duel",
      { fromIds: ["ox"] },
      db,
    )
    // An owner rule for the edition's own box too.
    saveBoardGameMerge(EDITION, { name: "The Big One" }, db)
    applyBoardGameSync([DELUXE, DUEL], db)
    applyBoardGameSync([row("Ox", 100031), DUEL], db)
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(labels(db, EDITION)).toEqual(["Lantern: Deluxe"])
    expect(
      prepareChecked(
        db,
        "SELECT id FROM board_game_merged_titles",
      ).all({}),
    ).toEqual([{ id: "ox" }])
  })

  test("to the name of a box with no listing: each game keeps its own", () => {
    const taken = row("Ox", 100031)
    for (const rows of [
      [taken, row("Ox", null)],
      [taken],
    ]) {
      const db = shelf([DELUXE, row("Ox", null)])
      fill(db, EDITION)
      plays(db, "ox")
      applyBoardGameSync(rows, db)
      expect(recordOf(db, EDITION)).toEqual(FULL)
      expect(recordOf(db, "ox")?.players).toEqual([["ada"]])
    }
  })

  test("two listings to one name: no game is merged", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    plays(db, "quarry-duel")
    applyBoardGameSync(
      [row("Ox", 100031), row("Ox", 100002)],
      db,
    )
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(recordOf(db, "quarry-duel")?.players).toEqual([
      ["ada"],
    ])
  })

  test("a box of another listing with the old name keeps it", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    db.prepare(
      "UPDATE board_game_boxes SET label = 'Lantern: Deluxe' WHERE game_id = 'quarry-duel'",
    ).run()
    plays(db, "quarry-duel")
    applyBoardGameSync([RENAMED], db)
    expect(labels(db, "quarry-duel")).toEqual([
      "Lantern: Deluxe",
    ])
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(recordOf(db, "quarry-duel")?.players).toEqual([
      ["ada"],
    ])
  })

  test("two listings that pass a name on lose nothing", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    plays(db, "quarry-duel")
    applyBoardGameSync(
      [row("Quarry Duel", 100031), row("Ox", 100002)],
      db,
    )
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(recordOf(db, "quarry-duel")?.players).toEqual([
      ["ada"],
    ])
  })

  test("a box with no listing: the old one is sold, and keeps its records", () => {
    const db = shelf([row("Lantern: Deluxe", null), DUEL])
    fill(db, EDITION)
    applyBoardGameSync(
      [row("Lighthouse Deluxe", null), DUEL],
      db,
    )
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(labels(db, "lighthouse-deluxe")).toEqual([
      "Lighthouse Deluxe",
    ])
  })
})

describe("the answer from upstream is not complete", () => {
  const ROWS = [BASE, DELUXE, STORM, DUEL]

  test.each(ROWS.map((one) => [one.name, one] as const))(
    "only %s arrives, and then everything",
    (_name, only) => {
      const db = shelf(ROWS)
      fill(db, "lantern")
      const before = layout(db)
      applyBoardGameSync([only], db)
      expect(recordOf(db, "lantern")).toEqual(FULL)
      applyBoardGameSync([...ROWS].reverse(), db)
      expect(layout(db)).toEqual(before)
      expect(recordOf(db, "lantern")).toEqual(FULL)
      expect(isExcluded(db, "lantern")).toBe(false)
      expect(isExcluded(db, "quarry-duel")).toBe(false)
    },
  )

  test("an import of no rows deletes nothing", () => {
    const db = shelf(ROWS)
    fill(db, "lantern")
    const before = layout(db)
    importBoardGameRows([], db)
    expect(layout(db)).toEqual(before)
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })

  test("a listing that is an expansion today and a game tomorrow stays where it is", () => {
    const flipped = {
      ...DELUXE,
      kind: "expansion" as const,
    }
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    for (const one of [flipped, DELUXE, flipped]) {
      applyBoardGameSync([one, DUEL], db)
      expect(labels(db, EDITION)).toEqual([
        "Lantern: Deluxe",
      ])
      expect(recordOf(db, EDITION)).toEqual(FULL)
      expect(isExcluded(db, EDITION)).toBe(false)
    }
  })
})

describe("a rule moves every box of a game", () => {
  test("the records go with it, and a split brings the game back", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    db.prepare(
      "UPDATE board_game_boxes SET image_path = '/images/deluxe-600.webp', location_text = 'Top shelf' WHERE game_id = ?",
    ).run(EDITION)
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )

    const rows = [DUEL, BASE, DELUXE]
    applyBoardGameSync(rows, db)
    expect(layout(db)).toEqual({
      "all-lanterns": ["Lantern", "Lantern: Deluxe"],
      "quarry-duel": ["Quarry Duel"],
    })
    expect(recordOf(db, "all-lanterns")).toEqual(FULL)
    expect(
      prepareChecked(
        db,
        "SELECT location_text FROM board_game_boxes WHERE label = 'Lantern: Deluxe'",
      ).get({}),
    ).toEqual({ location_text: "Top shelf" })

    saveBoardGameMerge(
      "all-lanterns",
      {
        splitBoxIds: [
          boxId(db, "all-lanterns", "Lantern: Deluxe"),
        ],
      },
      db,
    )
    applyBoardGameSync(rows, db)
    expect(recordOf(db, EDITION)).toEqual(FULL)
    expect(labels(db, EDITION)).toEqual(["Lantern: Deluxe"])
  })

  test("a game that is off the shelf keeps its records there", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    applyBoardGameSync([DUEL], db)
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )
    applyBoardGameSync([DUEL, BASE], db)
    expect(recordOf(db, EDITION)).toEqual(FULL)
    applyBoardGameSync([DUEL, BASE, DELUXE], db)
    expect(recordOf(db, "all-lanterns")).toMatchObject({
      knownBy: ["ada"],
      players: [["ada", "grace"]],
    })
  })

  test("a game that is already there keeps its own settings", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    prefixRule(db, "lantern", "quarry-duel", "Quarry Duel")
    applyBoardGameSync([DELUXE, DUEL], db)
    expect(recordOf(db, "quarry-duel")).toMatchObject({
      knownBy: ["ada"],
      maxPlayers: 4,
      notes: null,
      players: [["ada", "grace"]],
      tags: ["Cozy"],
    })
  })

  const takeOff = (db: SqliteDatabase, id: string) =>
    db
      .prepare(
        `INSERT INTO board_game_overrides (game_id, is_excluded, is_excluded_source, updated_at)
         VALUES (?, 1, 'owner', ?)`,
      )
      .run(id, NOW)

  test.each([
    ["every one", ["quarry", "quarry-2"], true],
    ["one of them", ["quarry"], false],
  ] as const)(
    "a new game is off the shelf when the owner took off %s",
    (_name, ids, isOff) => {
      const rows = [
        row("Quarry!", 100041),
        row("Quarry?", 100042),
      ]
      const db = shelf(rows)
      for (const id of ids) takeOff(db, id)
      prefixRule(db, "quarry", "quarries", "Quarries")
      for (let night = 0; night < 2; night += 1) {
        applyBoardGameSync(rows, db)
        expect(labels(db, "quarries")).toHaveLength(2)
        expect(isExcluded(db, "quarries")).toBe(isOff)
      }
    },
  )

  test.each([
    ["first", "quarry", "quarry-2", "Quarry!"],
    ["last", "quarry-2", "quarry", "Quarry?"],
  ])(
    "a game that was sold and bought again does not count as taken off by the owner (%s)",
    (_name, owners, sold, kept) => {
      const ox = row("Ox", 100061)
      const rows = [
        row("Quarry!", 100041),
        row("Quarry?", 100042),
        ox,
      ]
      const db = shelf(rows)
      takeOff(db, owners)
      applyBoardGameSync(
        rows.filter(
          (one) => one === ox || one.name === kept,
        ),
        db,
      )
      expect(isExcluded(db, sold)).toBe(true)
      prefixRule(db, "quarry", "quarries", "Quarries")
      applyBoardGameSync(rows, db)
      expect(isExcluded(db, "quarries")).toBe(false)
    },
  )

  test.each([
    ["a full answer", [DELUXE, DUEL]],
    ["a short answer", [DELUXE]],
  ])(
    "a box that comes back does not rename the game that %s moved it to",
    (_name, answer) => {
      const ox = row("Ox", 100061)
      const db = shelf([ox, BASE, DUEL])
      saveBoardGameMerge(
        "quarry-duel",
        { name: "My Quarry" },
        db,
      )
      saveBoardGameMerge("lantern", { fromIds: ["ox"] }, db)
      applyBoardGameSync([BASE, DELUXE, DUEL], db)
      applyBoardGameSync([DELUXE, DUEL], db)
      prefixRule(
        db,
        "lantern deluxe",
        "quarry-duel",
        "Quarry Duel",
      )
      applyBoardGameSync(answer, db)
      // The owner's name holds, also when the box that the owner named is not in the answer.
      expect(getBoardGame("quarry-duel", db)?.name).toBe(
        "My Quarry",
      )
      applyBoardGameSync([ox, DELUXE, DUEL], db)
      expect(getBoardGame("quarry-duel", db)).toMatchObject(
        { bggId: 100002, name: "My Quarry" },
      )
      expect(labels(db, "quarry-duel")).toEqual([
        "Lantern: Deluxe",
        "Ox",
        "Quarry Duel",
      ])
    },
  )

  test.each([
    ["is on the shelf", true],
    ["is sold", false],
  ])(
    "a new box with the family rule's name does not join the game the owner renamed, whose box %s",
    (_name, isHere) => {
      const big = row("Ox: Big", 100060)
      const db = shelf([])
      prefixRule(db, "ox big", "ox", "Ox")
      prefixRule(db, "lantern deluxe", "ox", "Ox")
      applyBoardGameSync([big], db)
      fill(db, "ox")
      saveBoardGameMerge("ox", { name: "My Ox" }, db)
      const rows = [
        ...(isHere ? [big] : []),
        DELUXE,
        row("Ox", 100099),
      ]
      for (const order of [rows, [...rows].reverse()]) {
        applyBoardGameSync(order, db)
        expect(layout(db)).toEqual({
          ox: [
            "Lantern: Deluxe",
            ...(isHere ? ["Ox: Big"] : []),
          ],
          "ox-2": ["Ox"],
        })
        expect(getBoardGame("ox", db)?.name).toBe("My Ox")
        expect(recordOf(db, "ox")).toEqual(FULL)
      }
    },
  )

  test("a box with the name of its game goes back to it, also after a rule put another box there", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    applyBoardGameSync([DUEL], db)
    prefixRule(db, "ox", EDITION, "Lantern: Deluxe")
    const ox = row("Ox", 100061)
    applyBoardGameSync([ox, DUEL], db)
    applyBoardGameSync([ox, DELUXE, DUEL], db)
    expect(layout(db)).toEqual({
      [EDITION]: ["Lantern: Deluxe", "Ox"],
      "quarry-duel": ["Quarry Duel"],
    })
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("a box that moves with its rule keeps the listing that the owner chose", () => {
    const ox = row("Ox", 100061)
    const oxDeluxe = row("Ox: Deluxe", 100062)
    const db = shelf([ox, DUEL])
    saveBoardGameMerge("ox", { name: "My Ox" }, db)
    saveBoardGameMerge(
      "quarry-duel",
      { listingBggId: 100099 },
      db,
    )
    applyBoardGameSync([ox, oxDeluxe, DUEL], db)
    applyBoardGameSync([oxDeluxe, DUEL], db)
    prefixRule(
      db,
      "ox deluxe",
      "quarry-duel",
      "Quarry Duel",
    )
    applyBoardGameSync([oxDeluxe, DUEL], db)
    applyBoardGameSync([ox, oxDeluxe], db)
    expect(getBoardGame("quarry-duel", db)?.bggId).toBe(
      100099,
    )
  })

  test("a box that moves with its rule does not fix the listing of the other game", () => {
    const ox = row("Ox", 100061)
    const oxDeluxe = row("Ox: Deluxe", 100062)
    const db = shelf([BASE, DELUXE, ox])
    saveBoardGameMerge("ox", { name: "My Ox" }, db)
    applyBoardGameSync([BASE, DELUXE, ox, oxDeluxe], db)
    applyBoardGameSync([BASE, DELUXE, oxDeluxe], db)
    prefixRule(db, "ox deluxe", "lantern", "Lantern")
    applyBoardGameSync([BASE, DELUXE, oxDeluxe], db)
    expect(loadGroupingRules(db).owner).toMatchObject([
      {
        boxLabel: "Ox",
        gameId: "lantern",
        gameName: "Lantern",
        listingBggId: null,
      },
    ])
    db.prepare(
      `INSERT INTO board_game_groupings
         (prefix, except_contains, game_id, game_name, position, source, created_at)
       VALUES ('lantern', 'deluxe', 'all-lanterns', 'All Lanterns', 1, 'migration', ?)`,
    ).run(NOW)
    applyBoardGameSync([BASE, DELUXE, ox, oxDeluxe], db)
    applyBoardGameSync([BASE], db)
    expect(isExcluded(db, "lantern")).toBe(true)
    expect(isExcluded(db, "all-lanterns")).toBe(false)
  })

  test("a new game keeps the owner's answer that it stays on the shelf", () => {
    const db = shelf([DELUXE, DUEL])
    db.prepare(
      `INSERT INTO board_game_overrides (game_id, is_excluded, is_excluded_source, updated_at)
       VALUES (?, 0, 'owner', ?)`,
    ).run(EDITION, NOW)
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )
    applyBoardGameSync([DELUXE, DUEL], db)
    applyBoardGameSync([DUEL], db)
    expect(isExcluded(db, "all-lanterns")).toBe(false)
  })

  test("a new game keeps the kind of play that the owner chose", () => {
    const db = shelf([DELUXE, DUEL])
    db.prepare(
      `UPDATE board_games SET interaction_types = '["cooperative"]', interaction_types_source = 'owner'
        WHERE id = ?`,
    ).run(EDITION)
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )
    applyBoardGameSync([DELUXE, DUEL], db)
    applyBoardGameSync([DELUXE, DUEL], db)
    expect(
      getBoardGame("all-lanterns", db)?.interactionTypes,
    ).toEqual(["cooperative"])
  })

  test("a game whose listing a rule moved away is sold with its last box", () => {
    const db = shelf([BASE, DELUXE])
    fill(db, "lantern")
    db.prepare(
      `INSERT INTO board_game_groupings
         (prefix, except_contains, game_id, game_name, source, created_at)
       VALUES ('lantern', 'deluxe', 'all-lanterns', 'All Lanterns', 'migration', ?)`,
    ).run(NOW)
    applyBoardGameSync([BASE], db)
    expect(isExcluded(db, "lantern")).toBe(true)
    expect(recordOf(db, "lantern")).toEqual(FULL)
    applyBoardGameSync([BASE, DELUXE], db)
    expect(isExcluded(db, "lantern")).toBe(false)
    expect(labels(db, "lantern")).toEqual([
      "Lantern: Deluxe",
    ])
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })

  test("a listing that no box has stays when a rule takes a box out", () => {
    const db = shelf([])
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )
    db.exec(
      "UPDATE board_game_groupings SET listing_bgg_id = '100099', position = 1",
    )
    applyBoardGameSync([BASE, DELUXE], db)
    prefixRule(
      db,
      "lantern deluxe",
      "big-lantern",
      "Big Lantern",
    )
    applyBoardGameSync([DELUXE], db)
    expect(layout(db)).toEqual({
      "all-lanterns": ["Lantern"],
      "big-lantern": ["Lantern: Deluxe"],
    })
    expect(getBoardGame("all-lanterns", db)?.bggId).toBe(
      100099,
    )
  })

  test("a new game starts with the settings of the title that has some", () => {
    const rows = [
      row("Quarry!", 100041),
      row("Quarry?", 100042),
      row("Ox", 100061),
    ]
    const db = shelf(rows)
    // Sold and bought again, so it has a row of settings with nothing in it.
    applyBoardGameSync(rows.slice(1), db)
    applyBoardGameSync(rows, db)
    fill(db, "quarry-2")
    prefixRule(db, "quarry", "quarries", "Quarries")
    applyBoardGameSync(rows, db)
    expect(recordOf(db, "quarries")).toEqual(FULL)
  })

  test("a rule that sends a game away and then back", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    prefixRule(
      db,
      "lantern",
      "all-lanterns",
      "All Lanterns",
    )
    applyBoardGameSync([DELUXE, DUEL], db)
    db.prepare(
      "UPDATE board_game_groupings SET game_id = ?, game_name = 'Lantern: Deluxe'",
    ).run(EDITION)
    for (let night = 0; night < 2; night += 1) {
      applyBoardGameSync([DELUXE, DUEL], db)
      expect(layout(db)).toEqual({
        [EDITION]: ["Lantern: Deluxe"],
        "quarry-duel": ["Quarry Duel"],
      })
      expect(recordOf(db, EDITION)).toEqual(FULL)
    }
  })

  test("a rule that moves some boxes leaves the game and its records", () => {
    const db = shelf([BASE, DELUXE])
    fill(db, "lantern")
    db.prepare(
      "UPDATE board_game_boxes SET location_text = 'Top shelf' WHERE label = 'Lantern: Deluxe'",
    ).run()
    prefixRule(
      db,
      "lantern deluxe",
      "big-lantern",
      "Big Lantern",
    )
    applyBoardGameSync([BASE, DELUXE], db)
    expect(
      prepareChecked(
        db,
        "SELECT location_text FROM board_game_boxes WHERE label = 'Lantern: Deluxe'",
      ).get({}),
    ).toEqual({ location_text: "Top shelf" })
    expect(layout(db)).toEqual({
      "big-lantern": ["Lantern: Deluxe"],
      lantern: ["Lantern"],
    })
    expect(recordOf(db, "lantern")).toEqual(FULL)
  })

  test("two rules that swap the boxes of two games", () => {
    const db = shelf([DELUXE, DUEL])
    fill(db, EDITION)
    prefixRule(db, "lantern", "quarry-duel", "Quarry Duel")
    prefixRule(db, "quarry", EDITION, "Lantern: Deluxe")
    applyBoardGameSync([DELUXE, DUEL], db)
    expect(layout(db)).toEqual({
      [EDITION]: ["Quarry Duel"],
      "quarry-duel": ["Lantern: Deluxe"],
    })
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })
})

test("a way to play of a game that a rule moves names its box there", () => {
  const twin = row("Lantern: Deluxe!", 100036)
  const db = shelf([twin])
  prefixRule(db, "lantern", "all-lanterns", "All Lanterns")
  applyBoardGameSync([twin], db)
  db.exec("DELETE FROM board_game_groupings")
  applyBoardGameSync([twin, DELUXE], db)
  const [home] = listBoardGames(db).filter((game) =>
    game.boxes.some(
      (box) => box.label === "Lantern: Deluxe",
    ),
  )
  const { id } = defined(home)
  expect(id).not.toBe("all-lanterns")
  db.prepare(
    "INSERT INTO board_game_modules (id, game_id, name, box_id, created_at) VALUES ('way', ?, 'Solo', ?, ?)",
  ).run(id, boxId(db, id, "Lantern: Deluxe"), NOW)
  prefixRule(db, "lantern", "all-lanterns", "All Lanterns")
  applyBoardGameSync([twin, DELUXE], db)
  expect(
    defined(getBoardGame("all-lanterns", db)).modules,
  ).toMatchObject([
    { boxId: boxId(db, "all-lanterns", "Lantern: Deluxe") },
  ])
})

test.each([
  [
    "a title that differs by a symbol",
    "Quarry?",
    "quarry-2",
  ],
  ["the base of an edition", "Lantern", EDITION],
])(
  "two copies of %s are two boxes of one game",
  (_n, name, id) => {
    const rows = [row("Quarry!", 100041), DELUXE]
    const db = shelf(rows)
    const copy = row(name, 100045)
    for (let night = 0; night < 2; night += 1) {
      applyBoardGameSync([copy, ...rows, copy], db)
      expect(
        labels(db, id).filter((label) => label === name),
      ).toHaveLength(2)
      expect(boxNames(db)).toHaveLength(4)
    }
  },
)

test("a box whose id another game's box has gets another id", () => {
  const db = shelf([])
  prefixRule(db, "2", "foo--bar", "Two")
  applyBoardGameSync([row("2", 100051)], db)
  prefixRule(db, "bar", "foo", "Foo")
  const rows = [
    row("Foo", 100052),
    row("Bar", 100053),
    row("Bar", 100054),
  ]
  applyBoardGameSync(rows, db)
  expect(layout(db)).toEqual({
    foo: ["Bar", "Bar", "Foo"],
    "foo--bar": ["2"],
  })
})

test("a way to play keeps its box when the import builds the boxes again", () => {
  const db = shelf([BASE, STORM])
  // An id that the import does not make, as a box has after some merges.
  db.prepare(
    "UPDATE board_game_boxes SET id = 'old-id' WHERE label = 'Lantern: Storm'",
  ).run()
  db.prepare(
    "INSERT INTO board_game_modules (id, game_id, name, box_id, created_at) VALUES ('way', 'lantern', 'Storm', 'old-id', ?)",
  ).run(NOW)
  applyBoardGameSync([STORM, BASE], db)
  expect(
    defined(getBoardGame("lantern", db)).modules,
  ).toMatchObject([
    { boxId: boxId(db, "lantern", "Lantern: Storm") },
  ])
})

describe("the open question whether a box is its own game", () => {
  const open = (db: SqliteDatabase) =>
    prepareChecked<{ box_label: string; status: string }>(
      db,
      `SELECT box_label, status FROM board_game_grouping_reviews
        WHERE reviewed_at IS NULL ORDER BY box_label`,
    )
      .all({})
      .map((one) => [one.box_label, one.status])

  test.each([
    [
      "a longer title",
      [BASE, row("Lantern: Night", 100034)],
      [["Lantern: Night", "possibleEdition"]],
    ],
    [
      "a title that differs by a symbol",
      [row("Quarry!", 100041), row("Quarry?", 100042)],
      [["Quarry?", "distinctAfterNormalizing"]],
    ],
    ["two titles with nothing in common", [BASE, DUEL], []],
  ])(
    "%s: it stays open on every sync",
    (_name, rows, asked) => {
      const db = shelf(rows)
      for (const order of [
        rows,
        [...rows].reverse(),
        rows,
      ]) {
        expect(open(db)).toEqual(asked)
        applyBoardGameSync(order, db)
      }
      expect(open(db)).toEqual(asked)
    },
  )

  test("a new name takes the question about the old one away", () => {
    const db = shelf([BASE, row("Lantern: Night", 100034)])
    applyBoardGameSync(
      [BASE, row("Lighthouse Night", 100034)],
      db,
    )
    expect(open(db)).toEqual([])
    applyBoardGameSync(
      [BASE, row("Lantern: Dusk", 100034)],
      db,
    )
    expect(open(db)).toEqual([
      ["Lantern: Dusk", "possibleEdition"],
    ])
  })

  test("a new title that somebody confirmed before is not asked about", () => {
    const db = shelf([row("Quarry!", 100041)])
    confirmSeparate(db, "Quarry?")
    applyBoardGameSync(
      [row("Quarry!", 100041), row("Quarry?", 100042)],
      db,
    )
    expect(open(db)).toEqual([])
  })

  test("two editions and their base ask about both editions", () => {
    const rows = [
      DELUXE,
      row("Lantern: Anniversary", 100033),
    ]
    const db = shelf(rows)
    applyBoardGameSync([...rows, BASE], db)
    expect(open(db)).toEqual([
      ["Lantern: Anniversary", "possibleEdition"],
      ["Lantern: Deluxe", "possibleEdition"],
    ])
  })
})

describe("a title with no box left", () => {
  /** A title with no box. The import before this one, or an edit of the file, left it so. */
  const bare = () => {
    const db = shelf([DELUXE, DUEL])
    db.prepare(
      "DELETE FROM board_game_boxes WHERE game_id = ?",
    ).run(EDITION)
    return db
  }
  const isKept = (db: SqliteDatabase) => {
    importBoardGameRows([DUEL], db)
    return getBoardGame(EDITION, db) !== null
  }
  const insert = (
    db: SqliteDatabase,
    table: string,
    values: Record<string, string | number>,
  ) => {
    const names = Object.keys(values)
    prepareChecked(
      db,
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((name) => `:${name}`).join(", ")})`,
    ).run(values)
  }
  const at = { created_at: NOW, game_id: EDITION }
  const link = {
    ...at,
    id: "link",
    kind: "rulebook",
    label: "Rules",
    url: "https://example.invalid/rules.pdf",
  }
  const way = { ...at, id: "way", name: "Solo" }

  /** What each table that hangs off a game needs to hold for the title to stay. */
  const KEPT_FOR: Record<
    string,
    Record<string, string | number>
  > = {
    board_game_category_members: {
      game_id: EDITION,
      name: "Cozy",
    },
    board_game_known_how: {
      confirmed_at: NOW,
      game_id: EDITION,
      person_id: "ada",
    },
    board_game_links: { ...link, source: "owner" },
    board_game_merged_titles: {
      id: "old",
      into_game_id: EDITION,
      main_box_label: "Old",
      merged_at: NOW,
      name: "Old",
      record: "{}",
    },
    board_game_modules: { ...way, source: "owner" },
    board_game_overrides: {
      game_id: EDITION,
      is_excluded: 0,
      is_excluded_source: "owner",
      updated_at: NOW,
    },
    board_game_plays: {
      game_id: EDITION,
      id: "play",
      played_at: NOW,
    },
    board_game_running: {
      game_id: EDITION,
      id: "running",
      started_at: NOW,
    },
  }

  test.each(Object.entries(KEPT_FOR))(
    "stays for a row in %s",
    (table, values) => {
      const db = bare()
      insert(db, table, values)
      expect(isKept(db)).toBe(true)
    },
  )

  test("every table that hangs off a game is in the list above", () => {
    const db = shelf([])
    const children = db
      .prepare<{ name: string }>(
        `SELECT DISTINCT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
          WHERE m.type = 'table' AND f."table" = 'board_games' ORDER BY m.name`,
      )
      .all()
      .map((one) => one.name)
    expect(children).toEqual(
      ["board_game_boxes", ...Object.keys(KEPT_FOR)].sort(),
    )
  })

  test("stays for every setting an owner can correct", () => {
    const columns = (
      shelf([]).pragma(
        "table_xinfo(board_game_overrides)",
      ) as { name: string; type: string }[]
    ).filter(
      ({ name }) =>
        ![
          "game_id",
          "is_excluded",
          "is_excluded_source",
          "updated_at",
        ].includes(name),
    )
    expect(columns.length).toBeGreaterThan(8)
    for (const { name, type } of columns) {
      const db = bare()
      insert(db, "board_game_overrides", {
        game_id: EDITION,
        [name]: type === "TEXT" ? "[]" : 3,
        updated_at: NOW,
      })
      expect(isKept(db), name).toBe(true)
    }
  })

  test("stays for an owner's kind of play", () => {
    const db = bare()
    db.prepare(
      "UPDATE board_games SET interaction_types_source = 'owner' WHERE id = ?",
    ).run(EDITION)
    expect(isKept(db)).toBe(true)
  })

  test.each([
    ["import", 1],
    ["manual", 0],
  ])(
    "a new box does not take over a title from %s",
    (source, plays) => {
      const db = bare()
      if (plays) fill(db, EDITION)
      db.prepare(
        "UPDATE board_games SET source = ? WHERE id = ?",
      ).run(source, EDITION)
      const before = getBoardGame(EDITION, db)
      applyBoardGameSync(
        [DUEL, row("Lantern Deluxe!", 100043)],
        db,
      )
      expect(getBoardGame(EDITION, db)).toMatchObject({
        bggId: before?.bggId,
        boxes: [],
        name: "Lantern: Deluxe",
      })
      expect(labels(db, `${EDITION}-2`)).toEqual([
        "Lantern Deluxe!",
      ])
      // The box with its own name does come back to it.
      applyBoardGameSync([DUEL, DELUXE], db)
      expect(labels(db, EDITION)).toEqual([
        "Lantern: Deluxe",
      ])
    },
  )

  test("gets the box with its name back, also beside its base", () => {
    const db = bare()
    fill(db, EDITION)
    applyBoardGameSync([DUEL, BASE, DELUXE], db)
    expect(labels(db, EDITION)).toContain("Lantern: Deluxe")
    expect(recordOf(db, EDITION)).toEqual(FULL)
  })

  test("goes when it holds only what the server wrote", () => {
    const db = bare()
    insert(db, "board_game_links", {
      ...link,
      source: "derived",
    })
    insert(db, "board_game_modules", {
      ...way,
      source: "derived",
    })
    insert(db, "board_game_overrides", {
      game_id: EDITION,
      is_excluded: 1,
      is_excluded_source: "sync",
      updated_at: NOW,
    })
    expect(isKept(db)).toBe(false)
  })
})

// Names that share words, editions, and symbols, through many syncs: boxes bought, sold, and
// renamed upstream, short answers, rows in any order, and a new family rule now and then.
test("whatever the shelf does, no import loses a record", () => {
  let seed = 11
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
  const without = (rows: SourceRow[], name: string) =>
    rows.filter((one) => one.name !== name)

  let bggId = 100200
  const bought = () => {
    bggId += 1
    return row(title(), bggId, {
      kind: random() < 0.3 ? "expansion" : "standalone",
    })
  }
  for (let round = 0; round < 60; round += 1) {
    let rows: SourceRow[] = []
    for (let count = 0; count < 5; count += 1) {
      const one = bought()
      rows = [...without(rows, one.name), one]
    }
    const db = shelf(rows)
    let plays = 0
    let sold: SourceRow[] = []
    const story = [rows.map((one) => one.name).join(", ")]
    for (let night = 0; night < 8; night += 1) {
      for (const { id } of listBoardGames(db)) {
        if (random() < 0.4) continue
        logBoardGamePlay(
          { gameId: id, personIds: ["ada"] },
          db,
        )
        plays += 1
      }
      const event = pick([
        "buy",
        "buy",
        "buy again",
        "copy",
        "sell",
        "sell",
        "rename",
        "short",
        "rule",
      ])
      let answer = rows
      if (event === "buy") {
        const one = bought()
        rows = [...without(rows, one.name), one]
        answer = rows
      } else if (event === "buy again" && sold.length > 0) {
        const one = pick(sold)
        rows = [...without(rows, one.name), one]
        answer = rows
      } else if (event === "copy") {
        rows = [...rows, pick(rows)]
        answer = rows
      } else if (event === "sell") {
        const { name } = pick(rows)
        if (without(rows, name).length === 0) continue
        sold = [
          ...sold,
          ...rows.filter((one) => one.name === name),
        ]
        rows = without(rows, name)
        answer = rows
      } else if (event === "rename") {
        const old = pick(rows)
        const name = title()
        if (rows.some((one) => one.name === name)) continue
        rows = [
          ...without(rows, old.name),
          { ...old, name },
        ]
        answer = rows
      } else if (event === "short")
        answer = rows.filter(() => random() < 0.5)
      else if (event === "rule") {
        const word = normalize(title())
        if (
          !loadGroupingRules(db).prefixes.some(
            (rule) => rule.prefix === word,
          )
        )
          prefixRule(db, word, `family-${night}`, word)
      }
      const before = homes(db)
      const games = new Map(
        listBoardGames(db).map((one) => [one.id, one.name]),
      )
      applyBoardGameSync(
        random() < 0.5 ? answer : [...answer].reverse(),
        db,
      )
      story.push(
        `${event}: ${answer.map((one) => one.name).join(", ")}`,
      )
      const after = homes(db)
      const { prefixes } = loadGroupingRules(db)
      for (const { name } of answer) {
        const home = before.get(name)
        const isRuled = prefixes.some((rule) =>
          `${normalize(name)} `.startsWith(
            `${rule.prefix} `,
          ),
        )
        if (home !== undefined && !isRuled)
          expect(
            after.get(name),
            `${name} in ${story.join(" | ")}`,
          ).toBe(home)
        // A box that has a game of its own name goes to a game of that name. A box whose listing
        // got that name stays in its own game.
        const isGame = answer.some(
          (one) =>
            one.name === name && one.kind === "standalone",
        )
        if (
          home === undefined &&
          event !== "rename" &&
          !isRuled &&
          isGame &&
          games.get(slugify(name)) === name
        )
          expect(
            games.get(after.get(name) ?? ""),
            `${name} came back in ${story.join(" | ")}`,
          ).toBe(name)
      }
      expect(
        listBoardGamePlays(db),
        story.join(" | "),
      ).toHaveLength(plays)
      // One box for each copy, and all of them in one game.
      const boxes = listBoardGames(db).flatMap((one) =>
        one.boxes.map((box) => `${box.label} in ${one.id}`),
      )
      for (const { kind, name } of answer)
        if (kind === "standalone")
          expect(
            boxes.filter((box) =>
              box.startsWith(`${name} in `),
            ),
            story.join(" | "),
          ).toEqual(
            answer
              .filter((one) => one.name === name)
              .map(() => `${name} in ${after.get(name)}`),
          )
    }
  }
})
