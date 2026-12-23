// THE MERGE EDITOR'S WRITES: add a game, split a box back out, rename, choose the listing and
// the cover. Decisions 2026-08-23-the-collections-grouping-rules-are-rows-not-source and
// 2026-12-22-a-merge-remembers-what-each-title-brought.
//
// ── Why every edit writes `board_game_groupings` too ─────────────────────────────────────
//
// Moving boxes in the live tables is undone by the next sync, which rebuilds every title from
// the upstream's list of boxes. The import reads one owner row per box label BEFORE any prefix
// rule or title matching, so those rows are what makes an edit last. `writeRulings()` writes one
// for every box of a game that was edited, with `source = 'owner'`. It never touches a `prefix`
// row: those are the seed's, and an owner row already outranks them.
//
// ── What a merge does with the records of the title it absorbs ───────────────────────────
//
//   plays (with who was there    move to the survivor, and so does the game that is being played
//   and how long it took)        now: it is a play that is not over, with the id the play will have.
//   "knows the rules" claims     move. Where the survivor has the person already, the newer
//                                date is kept.
//   tags, links, ways to play    are added to the survivor's.
//   owner settings (notes, a     stay in the merge record. The survivor's own settings are the
//   chosen cover, corrected      ones in use, and these come back with the title.
//   numbers, off the shelf)
//
// `board_game_merged_titles` remembers which of these came from which title. SPLITTING the box
// that IS that title brings the title back with its id and its records. Splitting any other box
// makes that box a game of its own: it gets the tags, because they describe the game it came
// out of, and it gets no plays and no claims, because nobody ever stated one about that box.
//
// A play logged, or a claim stated, on the COMBINED game after the merge stays there.
import { randomUUID } from "node:crypto"

import {
  normalize,
  slugify,
} from "../../boardgames/import/grouping.js"
import type { Game } from "../../boardgames/types.js"
import type {
  BindValue,
  SqliteDatabase,
} from "../sqlite.js"
import { asBggText, getBoardGame } from "./boardgames.js"
import { bookOfRecord, prepareChecked } from "./open.js"

/** What the editor asks for. Every part is optional and they are applied together or not at all. */
export interface BoardGameMergeChange {
  name?: string
  /** Games to add to this one. */
  fromIds?: readonly string[]
  /** Boxes of THIS game to take out of it. */
  splitBoxIds?: readonly string[]
  /** The owned box whose listing the game uses. */
  listingBoxId?: string
  /** Or a listing no owned box carries. */
  listingBggId?: number
  /** The box whose picture is the cover. `null` goes back to the listing's picture. */
  coverBoxId?: string | null
}

export interface BoardGameMergeResult {
  game: Game
  /** The caller fetches the new listing's picture, because that needs the network. */
  isListingChanged: boolean
}

/** A change this store will not make. Nothing was written, and `message` is for the screen. */
export class MergeRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message)
  }
}

type StoredRow = Record<string, BindValue>

/** The four kinds of record that are keyed on a game and one other thing. */
const FACT_TABLES = {
  claim: {
    hasId: false,
    key: "person_id",
    table: "board_game_known_how",
  },
  link: {
    hasId: true,
    key: "url",
    table: "board_game_links",
  },
  module: {
    hasId: true,
    key: "name",
    table: "board_game_modules",
  },
  tag: {
    hasId: false,
    key: "name",
    table: "board_game_category_members",
  },
} as const

/** Rows that go to one game with their id: what was played, and what is being played now. */
const PLAY_TABLES = [
  "board_game_plays",
  "board_game_running",
] as const

type FactKind = keyof typeof FACT_TABLES

const FACT_KINDS = Object.keys(FACT_TABLES) as FactKind[]

interface Fact {
  kind: FactKind
  key: string
  /** As this title had it. */
  row: StoredRow
  /**
   * What the COMBINED game has of its own for the same key, or `null`. Every title in one game that
   * brought the same key holds the same answer, so what is left after a split does not depend on
   * the order of the merges or of the splits.
   */
  base: StoredRow | null
}

/** `board_game_merged_titles.record`. */
interface MergedTitleRecord {
  boxLabels: string[]
  facts: Fact[]
  /** The `board_games` row as it was. */
  game: StoredRow
  override: StoredRow | null
  /** Also the id of a game that was running, which is the id its play gets. */
  playIds: string[]
}

interface MergedTitle {
  id: string
  mainBoxLabel: string
  name: string
  record: MergedTitleRecord
}

interface BoxRow {
  id: string
  label: string
  kind: string
  bgg_id: string | null
  image_path: string | null
}

const STALE =
  "This game changed since you opened it. Close the window and open it again."

// ── Rows ──────────────────────────────────────────────────────────────────────────────── //

/**
 * Insert a row by the column names it carries.
 *
 * Built from `table_xinfo` rather than written out, because the rows in a merge record are as old
 * as the merge: a column added to the schema since then is simply not in them, and takes its
 * default. Table and column names come from this file and from SQLite, never from a caller.
 */
const insertRow = (
  db: SqliteDatabase,
  table: string,
  row: StoredRow,
  onConflict = "",
): void => {
  const columns = (
    db.pragma(`table_xinfo(${table})`) as { name: string }[]
  )
    .map((column) => column.name)
    .filter((name) => name in row)
  prepareChecked(
    db,
    `INSERT INTO ${table} (${columns.join(", ")})
     VALUES (${columns.map((name) => `:${name}`).join(", ")}) ${onConflict}`,
  ).run(
    Object.fromEntries(
      columns.map((name) => [name, row[name] ?? null]),
    ),
  )
}

const gameRow = (
  db: SqliteDatabase,
  id: string,
): StoredRow | undefined =>
  prepareChecked<StoredRow>(
    db,
    "SELECT * FROM board_games WHERE id = :id",
  ).get({ id })

const boxesOf = (
  db: SqliteDatabase,
  gameId: string,
): BoxRow[] =>
  prepareChecked<BoxRow>(
    db,
    `SELECT id, label, kind, bgg_id, image_path FROM board_game_boxes
      WHERE game_id = :game_id ORDER BY label COLLATE NOCASE, id`,
  ).all({ game_id: gameId })

/** The box that IS the title: the one with its listing, or its name, or else the first game box. */
const mainBoxOf = (
  boxes: readonly BoxRow[],
  title: { bggId: BindValue; name: string },
): BoxRow | undefined =>
  boxes.find(
    (box) =>
      box.bgg_id !== null && box.bgg_id === title.bggId,
  ) ??
  boxes.find(
    (box) => normalize(box.label) === normalize(title.name),
  ) ??
  boxes.find((box) => box.kind === "standalone") ??
  boxes[0]

/** An id nothing answers to: not a game on the shelf, and not one a merge retired. */
const freeGameId = (
  db: SqliteDatabase,
  name: string,
): string => {
  const isTaken = prepareChecked(
    db,
    `SELECT 1 FROM board_games WHERE id = :id
     UNION SELECT 1 FROM board_game_merged_titles WHERE id = :id`,
  )
  const base = slugify(name) || "game"
  let id = base
  for (let suffix = 2; isTaken.get({ id }); suffix += 1)
    id = `${base}-${suffix}`
  return id
}

/**
 * Put a box under another game, and give it an id that says so.
 *
 * The import names a box `<game>--<label>` and inserts it without looking for a clash. A moved
 * box that kept its old game's prefix can hold exactly the id the import is about to use.
 */
const moveBox = (
  db: SqliteDatabase,
  box: BoxRow,
  toGameId: string,
): void => {
  const isTaken = prepareChecked(
    db,
    "SELECT 1 FROM board_game_boxes WHERE id = :id",
  )
  const base = `${toGameId}--${slugify(box.label)}`
  let id = base
  for (let suffix = 2; isTaken.get({ id }); suffix += 1)
    id = `${base}--${suffix}`
  prepareChecked(
    db,
    "UPDATE board_game_boxes SET id = :id, game_id = :game_id WHERE id = :old_id",
  ).run({ game_id: toGameId, id, old_id: box.id })
  // A way to play names a box of its own game. `giveFact` points the copy at the moved box.
  prepareChecked(
    db,
    "UPDATE board_game_modules SET box_id = NULL WHERE box_id = :old_id",
  ).run({ old_id: box.id })
}

// ── Facts ─────────────────────────────────────────────────────────────────────────────── //

const factsOf = (
  db: SqliteDatabase,
  gameId: string,
  kind: FactKind,
): Map<string, StoredRow> => {
  const { key, table } = FACT_TABLES[kind]
  return new Map(
    prepareChecked<StoredRow>(
      db,
      // A box gets a new id when it moves, so a way to play remembers its box by name.
      kind === "module"
        ? `SELECT m.*, b.label AS box_label FROM ${table} m
             LEFT JOIN board_game_boxes b ON b.id = m.box_id WHERE m.game_id = :game_id`
        : `SELECT * FROM ${table} WHERE game_id = :game_id`,
    )
      .all({ game_id: gameId })
      .map((row) => [String(row[key]), row]),
  )
}

/** Give a game one record. It keeps its own when it has it, and the newer date of a claim. */
const giveFact = (
  db: SqliteDatabase,
  gameId: string,
  kind: FactKind,
  row: StoredRow,
): void => {
  // A tag that was deleted from the whole collection since the merge does not come back.
  if (
    kind === "tag" &&
    !prepareChecked(
      db,
      "SELECT 1 FROM board_game_categories WHERE name = :name",
    ).get({ name: row.name ?? null })
  )
    return
  insertRow(
    db,
    FACT_TABLES[kind].table,
    {
      ...row,
      game_id: gameId,
      ...(FACT_TABLES[kind].hasId
        ? { id: randomUUID() }
        : {}),
      ...(kind === "module"
        ? {
            box_id:
              boxesOf(db, gameId).find(
                (box) => box.label === row.box_label,
              )?.id ?? null,
          }
        : {}),
    },
    kind === "claim"
      ? `ON CONFLICT (person_id, game_id) DO UPDATE SET
           confirmed_at = MAX(confirmed_at, excluded.confirmed_at)`
      : "ON CONFLICT DO NOTHING",
  )
}

/** The record with the newest claim date. For the other kinds, which carry none, the first. */
const newest = (
  rows: readonly (StoredRow | null)[],
): StoredRow | null =>
  rows.reduce(
    (best, row) =>
      best === null ||
      (row !== null &&
        String(row.confirmed_at) >
          String(best.confirmed_at))
        ? row
        : best,
    null,
  )

const sameKey = (
  titles: readonly MergedTitle[],
  kind: FactKind,
  key: string,
): Fact[] =>
  titles
    .flatMap((title) => title.record.facts)
    .filter(
      (fact) => fact.kind === kind && fact.key === key,
    )

/**
 * What a combined game has of its own: the part of `current` that no merged title accounts for.
 *
 * A claim with another date than the merge gave it was stated or renewed on the combined game
 * since, so it is the combined game's own now.
 */
const ownFact = (
  current: StoredRow | undefined,
  brought: readonly Fact[],
): StoredRow | null => {
  if (!current) return null
  const [first] = brought
  if (!first) return current
  const given = newest([
    first.base,
    ...brought.map((fact) => fact.row),
  ])
  return given?.confirmed_at === current.confirmed_at
    ? first.base
    : current
}

// ── The merge records ─────────────────────────────────────────────────────────────────── //

/** What was merged into a game, the latest merge first. */
const mergedInto = (
  db: SqliteDatabase,
  gameId: string,
): MergedTitle[] =>
  prepareChecked<{
    id: string
    main_box_label: string
    name: string
    record: string
  }>(
    db,
    `SELECT id, name, main_box_label, record FROM board_game_merged_titles
      WHERE into_game_id = :game_id ORDER BY rowid DESC`,
  )
    .all({ game_id: gameId })
    .map((row) => ({
      id: row.id,
      mainBoxLabel: row.main_box_label,
      name: row.name,
      record: JSON.parse(row.record) as MergedTitleRecord,
    }))

/** The same, without the claims that a person has taken back on the combined game since. */
const mergedTitlesNow = (
  db: SqliteDatabase,
  gameId: string,
): MergedTitle[] => {
  const claims = factsOf(db, gameId, "claim")
  return mergedInto(db, gameId).map((title) => ({
    ...title,
    record: {
      ...title.record,
      facts: title.record.facts.filter(
        (fact) =>
          fact.kind !== "claim" || claims.has(fact.key),
      ),
    },
  }))
}

/**
 * Somebody took a claim back on the combined game, so no title brings it back on a split, also
 * when the same person states it again before the split.
 */
export const forgetMergedClaim = (
  gameId: string,
  personId: string,
  db: SqliteDatabase = bookOfRecord(),
): void => {
  for (const title of mergedInto(db, gameId)) {
    const facts = title.record.facts.filter(
      (fact) =>
        fact.kind !== "claim" || fact.key !== personId,
    )
    if (facts.length === title.record.facts.length) continue
    title.record.facts = facts
    saveMergedTitle(db, title, gameId)
  }
}

/**
 * A person's id changed (`migrate/people.ts`), so the claims in the merge records follow.
 *
 * ⚠️ BEFORE `rekeyBoardGamePerson()`. What a combined game has of its own is read from its claims,
 * and a person who has one under both ids has two of them until that call joins them.
 */
export const rekeyMergedTitlePerson = (
  fromId: string,
  toId: string,
  db: SqliteDatabase = bookOfRecord(),
): void => {
  if (fromId === "" || toId === "" || fromId === toId)
    return
  const rekeyed = (rows: (StoredRow | null)[]) => {
    const row = newest(rows)
    return row && { ...row, person_id: toId }
  }
  for (const { into_game_id: gameId } of prepareChecked<{
    into_game_id: string
  }>(
    db,
    "SELECT DISTINCT into_game_id FROM board_game_merged_titles",
  ).all({})) {
    const titles = mergedTitlesNow(db, gameId)
    const claims = factsOf(db, gameId, "claim")
    const base = rekeyed(
      [fromId, toId].map((id) =>
        ownFact(
          claims.get(id),
          sameKey(titles, "claim", id),
        ),
      ),
    )
    for (const title of titles) {
      const isTheirs = (fact: Fact) =>
        fact.kind === "claim" &&
        (fact.key === fromId || fact.key === toId)
      const row = rekeyed(
        title.record.facts
          .filter(isTheirs)
          .map((fact) => fact.row),
      )
      if (!row) continue
      title.record.facts = [
        ...title.record.facts.filter(
          (fact) => !isTheirs(fact),
        ),
        { base, key: toId, kind: "claim", row },
      ]
      saveMergedTitle(db, title, gameId)
    }
  }
}

const saveMergedTitle = (
  db: SqliteDatabase,
  title: MergedTitle,
  intoId: string,
): void => {
  prepareChecked(
    db,
    `UPDATE board_game_merged_titles
        SET into_game_id = :into_game_id, record = :record WHERE id = :id`,
  ).run({
    id: title.id,
    into_game_id: intoId,
    record: JSON.stringify(title.record),
  })
}

/** What the editor shows beside a box: the title it brings back, and with how many plays. */
export const listMergedTitles = (
  gameId: string,
  db: SqliteDatabase = bookOfRecord(),
): {
  boxLabels: string[]
  id: string
  mainBoxLabel: string
  name: string
  playCount: number
}[] => {
  const playCount = prepareChecked<{ count: number }>(
    db,
    `SELECT COUNT(*) AS count FROM board_game_plays
      WHERE game_id = :game_id AND id IN (SELECT value FROM json_each(:ids))`,
  )
  return mergedInto(db, gameId).map(
    ({ id, mainBoxLabel, name, record }) => ({
      boxLabels: record.boxLabels,
      id,
      mainBoxLabel,
      name,
      playCount:
        playCount.get({
          game_id: gameId,
          ids: JSON.stringify(record.playIds),
        })?.count ?? 0,
    }),
  )
}

// ── Merge ─────────────────────────────────────────────────────────────────────────────── //

/**
 * Merge a title into another one. The editor calls this, and so does an import when a rule sends
 * every box of a title to another game (`boardgameImport.ts`). Call it inside a transaction.
 */
export const absorbTitle = (
  db: SqliteDatabase,
  intoId: string,
  fromId: string,
  now: string,
): void => {
  const game = gameRow(db, fromId)
  if (!game) throw new MergeRefusal(STALE, 409)

  const boxes = boxesOf(db, fromId)
  const mainBox = mainBoxOf(boxes, {
    bggId: game.bgg_id ?? null,
    name: String(game.name),
  })
  // A split is by box, so a title without one could never come back.
  if (!mainBox)
    throw new MergeRefusal(
      `No box is recorded for “${game.name}”, so it cannot be merged.`,
      400,
    )

  // Every record belongs to ONE title: the one that brought it. What an earlier merge brought to
  // this title is already in that title's own record, so it is left out of this one.
  const already = mergedTitlesNow(db, intoId)
  const nested = mergedTitlesNow(db, fromId)
  const facts: Fact[] = []
  const moving: [FactKind, StoredRow][] = []
  for (const kind of FACT_KINDS) {
    const intoFacts = factsOf(db, intoId, kind)
    const ownOf = (key: string) =>
      ownFact(
        intoFacts.get(key),
        sameKey(already, kind, key),
      )
    for (const [key, row] of factsOf(db, fromId, kind)) {
      moving.push([kind, row])
      const own = ownFact(row, sameKey(nested, kind, key))
      if (own)
        facts.push({
          base: ownOf(key),
          key,
          kind,
          row: own,
        })
    }
    // All of them at once, from what the survivor had before this merge.
    const bases = new Map(
      [...already, ...nested]
        .flatMap((title) => title.record.facts)
        .filter((fact) => fact.kind === kind)
        .map((fact) => [fact.key, ownOf(fact.key)]),
    )
    for (const title of [...already, ...nested])
      for (const fact of title.record.facts)
        if (fact.kind === kind)
          fact.base = bases.get(fact.key) ?? null
  }
  for (const title of [...already, ...nested])
    saveMergedTitle(db, title, intoId)

  const nestedPlayIds = new Set(
    nested.flatMap((title) => title.record.playIds),
  )
  const playIds = prepareChecked<{ id: string }>(
    db,
    PLAY_TABLES.map(
      (table) =>
        `SELECT id FROM ${table} WHERE game_id = :game_id`,
    ).join(" UNION ALL "),
  )
    .all({ game_id: fromId })
    .map((play) => play.id)
    .filter((id) => !nestedPlayIds.has(id))

  // Labels the owner ruled on that no box carries today: a box that was sold can come back.
  const ruledLabels = prepareChecked<{ box_label: string }>(
    db,
    `SELECT box_label FROM board_game_groupings
      WHERE box_label IS NOT NULL AND game_id = :game_id`,
  )
    .all({ game_id: fromId })
    .map((row) => row.box_label)

  const record: MergedTitleRecord = {
    boxLabels: [
      ...new Set([
        ...boxes.map((box) => box.label),
        ...ruledLabels,
      ]),
    ],
    facts,
    game,
    override:
      prepareChecked<StoredRow>(
        db,
        "SELECT * FROM board_game_overrides WHERE game_id = :game_id",
      ).get({ game_id: fromId }) ?? null,
    playIds,
  }

  // A box bought after a merge can make the same title again, and its id then names two titles: the
  // one already merged, here or into another game, and this one. Each keeps its own record.
  const isIdMerged =
    prepareChecked(
      db,
      "SELECT 1 FROM board_game_merged_titles WHERE id = :id",
    ).get({ id: fromId }) !== undefined
  prepareChecked(
    db,
    `INSERT INTO board_game_merged_titles
       (id, into_game_id, name, main_box_label, record, merged_at)
     VALUES (:id, :into_game_id, :name, :main_box_label, :record, :merged_at)`,
  ).run({
    id: isIdMerged
      ? freeGameId(db, String(game.name))
      : fromId,
    into_game_id: intoId,
    main_box_label: mainBox.label,
    merged_at: now,
    name: String(game.name),
    record: JSON.stringify(record),
  })

  // The enrichment stores a title's picture on the title. The box needs its own copy now, or the
  // picture is gone the moment the title is.
  if (mainBox.bgg_id === game.bgg_id)
    prepareChecked(
      db,
      `UPDATE board_game_boxes SET image_path = COALESCE(image_path, :image_path)
        WHERE id = :id`,
    ).run({
      id: mainBox.id,
      image_path: game.image_path ?? null,
    })
  for (const box of boxes) moveBox(db, box, intoId)
  for (const [kind, row] of moving)
    giveFact(db, intoId, kind, row)

  for (const table of PLAY_TABLES)
    prepareChecked(
      db,
      `UPDATE ${table} SET game_id = :into_id WHERE game_id = :from_id`,
    ).run({ from_id: fromId, into_id: intoId })
  // A row for a box that is not on the shelf today gives the game its name on the day it is back, so
  // it says what the owner's other rows for that game say. Without one, the game's name, and no
  // listing: the one the game has is its box's, and nobody chose it.
  // A prefix rule is the seed's. The rows for the boxes it matched are what moved.
  prepareChecked(
    db,
    `UPDATE board_game_groupings SET (game_id, game_name, listing_bgg_id) =
       (SELECT game_id, game_name, listing_bgg_id FROM (
          SELECT 0 AS rank, position, rowid AS row, game_id, game_name, listing_bgg_id
            FROM board_game_groupings WHERE game_id = :into_id AND box_label IS NOT NULL
          UNION ALL SELECT 1, 0, 0, id, name, NULL FROM board_games WHERE id = :into_id)
         ORDER BY rank, position, row LIMIT 1)
      WHERE game_id = :from_id AND box_label IS NOT NULL`,
  ).run({ from_id: fromId, into_id: intoId })

  // The merge answers "is this really its own title?", so the open question goes with it.
  prepareChecked(
    db,
    `DELETE FROM board_game_grouping_reviews
      WHERE reviewed_at IS NULL AND box_label IN (SELECT value FROM json_each(:labels))`,
  ).run({ labels: JSON.stringify(record.boxLabels) })

  prepareChecked(
    db,
    "DELETE FROM board_games WHERE id = :id",
  ).run({ id: fromId })
}

/**
 * A game that a rule has just made has no settings of its own. It starts with those of the first
 * title that has any, so a note or a cover does not leave the screen. It is off the shelf only when
 * the OWNER took every one of those titles off it, and a sync leaves it there when the owner put
 * one of them back.
 */
export const startWithSettings = (
  db: SqliteDatabase,
  gameId: string,
  fromIds: readonly string[],
): void => {
  const settings = fromIds.map((id) => {
    const {
      is_excluded: isExcluded,
      is_excluded_source: source,
      ...corrections
    } = prepareChecked<StoredRow>(
      db,
      "SELECT * FROM board_game_overrides WHERE game_id = :id",
    ).get({ id }) ?? {}
    const isOwners = source === "owner"
    return {
      corrections,
      isOffShelf: isOwners && isExcluded === 1,
      isPutBack: isOwners && isExcluded !== 1,
    }
  })
  const isOffShelf = settings.every((one) => one.isOffShelf)
  const first = settings.find(({ corrections }) =>
    Object.entries(corrections).some(
      ([name, value]) =>
        value !== null &&
        name !== "game_id" &&
        name !== "updated_at",
    ),
  )
  const isOwners =
    isOffShelf || settings.some((one) => one.isPutBack)
  if (first || isOwners)
    insertRow(db, "board_game_overrides", {
      updated_at: new Date().toISOString(),
      ...first?.corrections,
      game_id: gameId,
      ...(isOwners
        ? {
            is_excluded: isOffShelf ? 1 : 0,
            is_excluded_source: "owner",
          }
        : {}),
    })
  const tagged = fromIds
    .map((id) => gameRow(db, id))
    .find(
      (row) => row?.interaction_types_source === "owner",
    )
  if (tagged)
    prepareChecked(
      db,
      `UPDATE board_games SET interaction_types = :types, interaction_types_source = 'owner'
        WHERE id = :id`,
    ).run({
      id: gameId,
      types: tagged.interaction_types ?? null,
    })
}

/**
 * A rule took boxes out of a game, and the one with its listing was one of them. The listing is the
 * other game's now, so this one takes that of a box it still has. Else a sync that finds the old
 * listing would keep a game on the shelf whose own boxes are sold.
 */
export const followListing = (
  db: SqliteDatabase,
  gameId: string,
  movedBggId: string | null,
  now: string,
): void => {
  const game = gameRow(db, gameId)
  const boxes = boxesOf(db, gameId)
  if (
    !game ||
    movedBggId === null ||
    game.bgg_id !== movedBggId ||
    boxes.some((box) => box.bgg_id === movedBggId)
  )
    return
  const box = mainBoxOf(boxes, {
    bggId: null,
    name: String(game.name),
  })
  if (box)
    setListing(db, gameId, box.bgg_id, box.image_path, now)
}

/** The name of the box that IS the title. An import that empties a game merges it to where that box goes. */
export const mainBoxLabel = (
  db: SqliteDatabase,
  gameId: string,
): string | undefined => {
  const game = gameRow(db, gameId)
  return (
    game &&
    mainBoxOf(boxesOf(db, gameId), {
      bggId: game.bgg_id ?? null,
      name: String(game.name),
    })?.label
  )
}

/**
 * The listing of a box has a new name. The box, the rules about it, and the merge records that
 * know it by name all follow, so it is the same box after the import as before it.
 */
export const renameBox = (
  db: SqliteDatabase,
  from: string,
  to: string,
): void => {
  const boxes = prepareChecked<{
    game_id: string
    id: string
  }>(
    db,
    "SELECT id, game_id FROM board_game_boxes WHERE label = :label",
  ).all({ label: from })
  for (const { game_id: gameId, id } of boxes) {
    prepareChecked(
      db,
      "UPDATE board_game_boxes SET label = :label WHERE id = :id",
    ).run({ id, label: to })
    // A title that no rule names is called what its box is called.
    prepareChecked(
      db,
      `UPDATE board_games SET name = :to WHERE id = :id AND name = :from AND NOT EXISTS (
         SELECT 1 FROM board_game_groupings WHERE box_label IS NOT NULL AND game_id = :id)`,
    ).run({ from, id: gameId, to })
    for (const title of mergedInto(db, gameId)) {
      const named = (label: string) =>
        label === from ? to : label
      const moved = (row: StoredRow | null) =>
        row?.box_label === from
          ? { ...row, box_label: to }
          : row
      prepareChecked(
        db,
        "UPDATE board_game_merged_titles SET main_box_label = :label WHERE id = :id",
      ).run({
        id: title.id,
        label: named(title.mainBoxLabel),
      })
      title.record.boxLabels =
        title.record.boxLabels.map(named)
      title.record.facts = title.record.facts.map(
        (fact) => ({
          ...fact,
          base: moved(fact.base),
          row: moved(fact.row) ?? fact.row,
        }),
      )
      saveMergedTitle(db, title, gameId)
    }
  }
  prepareChecked(
    db,
    `UPDATE board_game_groupings SET box_label = :to WHERE box_label = :from
        AND NOT EXISTS (SELECT 1 FROM board_game_groupings WHERE box_label = :to)`,
  ).run({ from, to })
  // The question about the old name is not open any more. The import asks about the new one.
  prepareChecked(
    db,
    `DELETE FROM board_game_grouping_reviews
      WHERE box_label = :from AND reviewed_at IS NULL AND status <> 'confirmedSeparate'`,
  ).run({ from })
  // This answer is kept under the comparison form of the title.
  prepareChecked(
    db,
    `UPDATE OR IGNORE board_game_grouping_reviews SET box_label = :to
      WHERE box_label = :from AND status = 'confirmedSeparate'`,
  ).run({ from: normalize(from), to: normalize(to) })
}

// ── Split ─────────────────────────────────────────────────────────────────────────────── //

/** Bring a merged title back, with the boxes of it that were chosen. */
const returnTitle = (
  db: SqliteDatabase,
  gameId: string,
  titleId: string,
  boxes: readonly BoxRow[],
  now: string,
): string => {
  const labels = new Set(boxes.map((box) => box.label))
  const titles = mergedTitlesNow(db, gameId)
  const title = titles.find((one) => one.id === titleId)
  if (!title) throw new MergeRefusal(STALE, 409)
  // A title that had been merged into THIS one before, and whose box goes with it.
  const following = titles.filter(
    (one) => one !== title && labels.has(one.mainBoxLabel),
  )
  const leaving = [title, ...following]
  const staying = titles.filter(
    (one) => !leaving.includes(one),
  )

  prepareChecked(
    db,
    "DELETE FROM board_game_merged_titles WHERE id = :id",
  ).run({ id: title.id })
  // Its id is free, unless a box bought since the merge made a new game under it.
  const id = gameRow(db, title.id)
    ? freeGameId(db, title.name)
    : title.id
  insertRow(db, "board_games", {
    ...title.record.game,
    id,
    updated_at: now,
  })
  if (title.record.override)
    insertRow(db, "board_game_overrides", {
      ...title.record.override,
      game_id: id,
    })

  // Ways to play that stay, whose box is about to leave, and the box of the title that stays.
  const repoint = new Map<string, string>()
  // What the combined game keeps: what it has of its own, and what a title that stays brought.
  for (const kind of FACT_KINDS) {
    const { key: column, table } = FACT_TABLES[kind]
    const current = factsOf(db, gameId, kind)
    const keys = new Set(
      leaving
        .flatMap((one) => one.record.facts)
        .filter((fact) => fact.kind === kind)
        .map((fact) => fact.key),
    )
    for (const key of keys) {
      const own = ownFact(
        current.get(key),
        sameKey(titles, kind, key),
      )
      const stays = sameKey(staying, kind, key)
      for (const fact of stays) fact.base = own
      const kept = newest([
        own,
        ...stays.map((fact) => fact.row),
      ])
      if (!kept)
        prepareChecked(
          db,
          `DELETE FROM ${table} WHERE game_id = :game_id AND ${column} = :key`,
        ).run({ game_id: gameId, key })
      else if (kind === "claim")
        prepareChecked(
          db,
          `UPDATE board_game_known_how SET confirmed_at = :confirmed_at
            WHERE game_id = :game_id AND person_id = :person_id`,
        ).run({
          confirmed_at: kept.confirmed_at ?? null,
          game_id: gameId,
          person_id: key,
        })
      else if (
        kind === "module" &&
        labels.has(String(current.get(key)?.box_label))
      ) {
        const label = stays.find(
          ({ row }) =>
            row.box_label != null &&
            !labels.has(String(row.box_label)),
        )?.row.box_label
        if (label) repoint.set(key, String(label))
      }
    }
  }

  for (const box of boxes) moveBox(db, box, id)
  for (const [name, label] of repoint)
    prepareChecked(
      db,
      `UPDATE board_game_modules SET box_id =
         (SELECT id FROM board_game_boxes WHERE game_id = :game_id AND label = :label ORDER BY id)
        WHERE game_id = :game_id AND name = :name`,
    ).run({ game_id: gameId, label, name })
  for (const one of leaving) {
    for (const table of PLAY_TABLES)
      prepareChecked(
        db,
        `UPDATE ${table} SET game_id = :to_id
          WHERE game_id = :from_id AND id IN (SELECT value FROM json_each(:ids))`,
      ).run({
        from_id: gameId,
        ids: JSON.stringify(one.record.playIds),
        to_id: id,
      })
    for (const { kind, row } of one.record.facts)
      giveFact(db, id, kind, row)
  }
  for (const one of following) {
    for (const fact of one.record.facts)
      fact.base =
        sameKey([title], fact.kind, fact.key)[0]?.row ??
        null
    saveMergedTitle(db, one, id)
  }
  for (const one of staying)
    saveMergedTitle(db, one, gameId)

  // Rulings about boxes of this title that are not on the shelf today go back with it.
  prepareChecked(
    db,
    `UPDATE board_game_groupings SET game_id = :id
      WHERE game_id = :game_id
        AND box_label IN (SELECT value FROM json_each(:labels))
        AND box_label NOT IN (SELECT label FROM board_game_boxes WHERE game_id = :game_id)`,
  ).run({
    game_id: gameId,
    id,
    labels: JSON.stringify(title.record.boxLabels),
  })
  return id
}

/**
 * Make a box a game of its own. Its numbers start as the combined game's, and the next sync
 * replaces them with the box's own.
 */
const makeTitle = (
  db: SqliteDatabase,
  gameId: string,
  boxes: readonly [BoxRow, ...BoxRow[]],
  now: string,
): string => {
  const [box] = boxes
  const id = freeGameId(db, box.label)
  insertRow(db, "board_games", {
    ...gameRow(db, gameId),
    bgg_id: box.bgg_id,
    created_at: now,
    id,
    image_path:
      boxes.find((copy) => copy.image_path !== null)
        ?.image_path ?? null,
    name: box.label,
    source: "import",
    updated_at: now,
  })
  // Off the shelf stays off the shelf, and stays whoever's decision it was.
  prepareChecked(
    db,
    `INSERT INTO board_game_overrides (game_id, is_excluded, is_excluded_source, updated_at)
     SELECT :id, is_excluded, is_excluded_source, :now FROM board_game_overrides
      WHERE game_id = :game_id AND is_excluded = 1`,
  ).run({ game_id: gameId, id, now })
  for (const row of factsOf(db, gameId, "tag").values())
    giveFact(db, id, "tag", row)
  for (const one of boxes) moveBox(db, one, id)
  return id
}

/** Take boxes out of a game. Returns the games they went to. */
const splitBoxes = (
  db: SqliteDatabase,
  gameId: string,
  boxIds: readonly string[],
  now: string,
): string[] => {
  const boxes = boxesOf(db, gameId)
  if (
    boxIds.some((id) => !boxes.some((box) => box.id === id))
  )
    throw new MergeRefusal(STALE, 409)

  // By LABEL, because a ruling is about a label: two copies of one box go together, or the next
  // sync would send the second one after the first.
  const moving = new Map<string, [BoxRow, ...BoxRow[]]>()
  for (const { label } of boxes.filter((box) =>
    boxIds.includes(box.id),
  )) {
    const [first, ...copies] = boxes.filter(
      (box) => box.label === label,
    )
    if (first) moving.set(label, [first, ...copies])
  }
  if (boxes.every((box) => moving.has(box.label)))
    throw new MergeRefusal(
      "Leave at least one box in this game.",
      400,
    )

  const madeIds: string[] = []
  // Latest merge first: a title that had already absorbed another one takes it along.
  for (const title of mergedInto(db, gameId)) {
    if (!moving.has(title.mainBoxLabel)) continue
    const labels = title.record.boxLabels.filter((label) =>
      moving.has(label),
    )
    madeIds.push(
      returnTitle(
        db,
        gameId,
        title.id,
        labels.flatMap((label) => moving.get(label) ?? []),
        now,
      ),
    )
    for (const label of labels) moving.delete(label)
  }
  for (const copies of moving.values())
    madeIds.push(makeTitle(db, gameId, copies, now))
  return madeIds
}

// ── Listing, cover, and the rulings ───────────────────────────────────────────────────── //

const setListing = (
  db: SqliteDatabase,
  gameId: string,
  bggId: string | null,
  imagePath: string | null,
  now: string,
): void => {
  prepareChecked(
    db,
    // Another listing never keeps this one's picture. Without one of its own the card shows the
    // first box that has a picture, until the listing's arrives.
    `UPDATE board_games SET updated_at = :now, bgg_id = :bgg_id,
            image_path = CASE WHEN bgg_id IS :bgg_id
              THEN COALESCE(:image_path, image_path) ELSE :image_path END
      WHERE id = :id`,
  ).run({
    bgg_id: bggId,
    id: gameId,
    image_path: imagePath,
    now,
  })
}

/** The owner's cover. `null` clears it, and the listing's picture shows again. */
const setCover = (
  db: SqliteDatabase,
  gameId: string,
  imagePath: string | null,
  now: string,
): void => {
  prepareChecked(
    db,
    `INSERT INTO board_game_overrides (game_id, image_path, updated_at)
     VALUES (:game_id, :image_path, :now)
     ON CONFLICT (game_id) DO UPDATE SET
       image_path = excluded.image_path, updated_at = excluded.updated_at`,
  ).run({ game_id: gameId, image_path: imagePath, now })
}

/** One owner row per box of a game, so the next sync or import groups it the same way. */
const writeRulings = (
  db: SqliteDatabase,
  gameId: string,
  now: string,
): void => {
  const game = gameRow(db, gameId)
  if (!game) return
  const ruling = {
    game_id: gameId,
    game_name: String(game.name),
    listing_bgg_id: game.bgg_id ?? null,
  }
  const upsert = prepareChecked(
    db,
    `INSERT INTO board_game_groupings
       (box_label, game_id, game_name, listing_bgg_id, source, created_at)
     VALUES (:box_label, :game_id, :game_name, :listing_bgg_id, 'owner', :now)
     ON CONFLICT (box_label) WHERE box_label IS NOT NULL DO UPDATE SET
       game_id = excluded.game_id, source = 'owner'`,
  )
  for (const { label } of boxesOf(db, gameId))
    upsert.run({ ...ruling, box_label: label, now })
  // Rows for boxes that are not on the shelf today carry the same name and listing.
  prepareChecked(
    db,
    `UPDATE board_game_groupings SET game_name = :game_name, listing_bgg_id = :listing_bgg_id
      WHERE box_label IS NOT NULL AND game_id = :game_id`,
  ).run(ruling)
}

/** The picture of a listing arrives after the save, from the network. */
export const setListingPicture = (
  gameId: string,
  bggId: number,
  imagePath: string,
  db: SqliteDatabase = bookOfRecord(),
): void => {
  prepareChecked(
    db,
    `UPDATE board_games SET image_path = :image_path
      WHERE id = :id AND bgg_id = :bgg_id`,
  ).run({
    bgg_id: asBggText(bggId),
    id: gameId,
    image_path: imagePath,
  })
}

export const setBoxPicture = (
  boxId: string,
  imagePath: string,
  db: SqliteDatabase = bookOfRecord(),
): void => {
  prepareChecked(
    db,
    "UPDATE board_game_boxes SET image_path = :image_path WHERE id = :id",
  ).run({ id: boxId, image_path: imagePath })
}

// ── The one door ──────────────────────────────────────────────────────────────────────── //

/** Apply everything the editor asked for, or nothing. Throws `MergeRefusal` for a bad request. */
export function saveBoardGameMerge(
  gameId: string,
  change: BoardGameMergeChange,
  db: SqliteDatabase = bookOfRecord(),
): BoardGameMergeResult {
  const now = new Date().toISOString()

  const isListingChanged = db.withTransaction(() => {
    const before = gameRow(db, gameId)
    if (!before)
      throw new MergeRefusal(
        "That game is not in the collection.",
        404,
      )
    const editedIds = new Set<string>()

    // Split first: a box that leaves was never part of a game that is added in the same save.
    const hadBoxes = boxesOf(db, gameId)
    if (change.splitBoxIds?.length) {
      for (const id of splitBoxes(
        db,
        gameId,
        change.splitBoxIds,
        now,
      ))
        editedIds.add(id)
      editedIds.add(gameId)
    }

    for (const fromId of new Set(change.fromIds)) {
      if (fromId === gameId)
        throw new MergeRefusal(
          "A game cannot be merged into itself.",
          400,
        )
      absorbTitle(db, gameId, fromId, now)
      editedIds.add(gameId)
    }

    if (change.name !== undefined) {
      const name = change.name.trim()
      if (name === "")
        throw new MergeRefusal(
          "The game needs a name.",
          400,
        )
      prepareChecked(
        db,
        "UPDATE board_games SET name = :name, updated_at = :now WHERE id = :id",
      ).run({ id: gameId, name, now })
      editedIds.add(gameId)
    }

    const boxes = boxesOf(db, gameId)
    const gone = hadBoxes.filter(
      (box) => !boxes.some((kept) => kept.id === box.id),
    )
    const boxNamed = (id: string): BoxRow => {
      const box = boxes.find((one) => one.id === id)
      if (!box) throw new MergeRefusal(STALE, 409)
      return box
    }

    if (change.listingBoxId !== undefined) {
      const box = boxNamed(change.listingBoxId)
      if (box.bgg_id === null)
        throw new MergeRefusal(
          "That box has no BoardGameGeek listing.",
          400,
        )
      setListing(
        db,
        gameId,
        box.bgg_id,
        box.image_path,
        now,
      )
      editedIds.add(gameId)
    } else if (change.listingBggId !== undefined) {
      setListing(
        db,
        gameId,
        asBggText(change.listingBggId),
        null,
        now,
      )
      editedIds.add(gameId)
    } else if (
      gone.some(
        (box) =>
          box.bgg_id !== null &&
          box.bgg_id === before.bgg_id,
      ) &&
      !boxes.some((box) => box.bgg_id === before.bgg_id)
    ) {
      // The listing left with its box. The game must not keep another game's listing and cover.
      const next = mainBoxOf(boxes, {
        bggId: null,
        name: String(gameRow(db, gameId)?.name),
      })
      setListing(
        db,
        gameId,
        next?.bgg_id ?? null,
        next?.image_path ?? null,
        now,
      )
    }

    if (change.coverBoxId !== undefined) {
      const imagePath =
        change.coverBoxId === null
          ? null
          : boxNamed(change.coverBoxId).image_path
      if (change.coverBoxId !== null && imagePath === null)
        throw new MergeRefusal(
          "That box has no picture yet.",
          400,
        )
      setCover(db, gameId, imagePath, now)
    } else {
      // A chosen cover that shows a box which just left is the wrong picture for what is left.
      const cover = prepareChecked<{
        image_path: string | null
      }>(
        db,
        "SELECT image_path FROM board_game_overrides WHERE game_id = :game_id",
      ).get({ game_id: gameId })?.image_path
      if (
        cover &&
        gone.some((box) => box.image_path === cover) &&
        !boxes.some((box) => box.image_path === cover)
      )
        setCover(db, gameId, null, now)
    }

    for (const id of editedIds) writeRulings(db, id, now)
    return gameRow(db, gameId)?.bgg_id !== before.bgg_id
  })

  const game = getBoardGame(gameId, db)
  if (!game)
    throw new MergeRefusal(
      "That game is not in the collection.",
      404,
    )
  return { game, isListingChanged }
}
