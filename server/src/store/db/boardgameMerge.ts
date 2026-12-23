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
//   plays (with who was there)   move to the survivor.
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
import { asBggText } from "./boardgameImport.js"
import { getBoardGame } from "./boardgames.js"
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

type FactKind = keyof typeof FACT_TABLES

const FACT_KINDS = Object.keys(FACT_TABLES) as FactKind[]

interface Fact {
  kind: FactKind
  key: string
  /** The survivor did not have it before this title brought it, so it leaves with this title. */
  isAdded: boolean
  row: StoredRow
}

/** `board_game_merged_titles.record`. */
interface MergedTitleRecord {
  boxLabels: string[]
  facts: Fact[]
  /** The `board_games` row as it was. */
  game: StoredRow
  override: StoredRow | null
  playIds: string[]
}

interface MergedTitle {
  id: string
  mainBoxLabel: string | null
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
  prepareChecked(
    db,
    "UPDATE board_game_modules SET box_id = :id WHERE box_id = :old_id",
  ).run({ id, old_id: box.id })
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
      `SELECT * FROM ${table} WHERE game_id = :game_id`,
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
): void =>
  insertRow(
    db,
    FACT_TABLES[kind].table,
    {
      ...row,
      game_id: gameId,
      ...(FACT_TABLES[kind].hasId
        ? { id: randomUUID() }
        : {}),
    },
    kind === "claim"
      ? `ON CONFLICT (person_id, game_id) DO UPDATE SET
           confirmed_at = MAX(confirmed_at, excluded.confirmed_at)`
      : "ON CONFLICT DO NOTHING",
  )

const isSameFact = (
  left: Pick<Fact, "key" | "kind">,
  right: Pick<Fact, "key" | "kind">,
): boolean =>
  left.kind === right.kind && left.key === right.key

/**
 * A claim whose date moved was stated or renewed on the combined game, so it is the combined
 * game's own now. The other kinds carry no such mark.
 */
const isUntouched = (
  fact: Fact,
  current: StoredRow,
): boolean =>
  fact.kind !== "claim" ||
  fact.row.confirmed_at === current.confirmed_at

// ── The merge records ─────────────────────────────────────────────────────────────────── //

/** What was merged into a game, the latest merge first. */
const mergedInto = (
  db: SqliteDatabase,
  gameId: string,
): MergedTitle[] =>
  prepareChecked<{
    id: string
    main_box_label: string | null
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
  mainBoxLabel: string | null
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

const absorbTitle = (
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
  const nested = mergedInto(db, fromId)

  // Every record belongs to ONE title: the one that brought it. What an earlier merge brought to
  // this title is already in that title's own record, so it is left out of this one.
  const facts: Fact[] = []
  for (const kind of FACT_KINDS) {
    const survivorHas = factsOf(db, intoId, kind)
    for (const [key, row] of factsOf(db, fromId, kind)) {
      const isFromNested = nested.some((title) =>
        title.record.facts.some(
          (fact) =>
            fact.isAdded &&
            isSameFact(fact, { key, kind }) &&
            isUntouched(fact, row),
        ),
      )
      if (!isFromNested)
        facts.push({
          isAdded: !survivorHas.has(key),
          key,
          kind,
          row,
        })
      giveFact(db, intoId, kind, row)
    }
    for (const title of nested)
      for (const fact of title.record.facts)
        if (fact.kind === kind)
          fact.isAdded =
            fact.isAdded &&
            !survivorHas.has(fact.key) &&
            !facts.some((own) => isSameFact(own, fact))
  }
  for (const title of nested)
    saveMergedTitle(db, title, intoId)

  const nestedPlayIds = new Set(
    nested.flatMap((title) => title.record.playIds),
  )
  const playIds = prepareChecked<{ id: string }>(
    db,
    "SELECT id FROM board_game_plays WHERE game_id = :game_id",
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

  // The same title a second time: a new box re-created it after the first merge, and here it is
  // merged again. One record holds both, or the first merge's plays could not go back.
  const earlier = mergedInto(db, intoId).find(
    (title) => title.id === fromId,
  )
  const whole: MergedTitleRecord = earlier
    ? {
        ...earlier.record,
        boxLabels: [
          ...new Set([
            ...earlier.record.boxLabels,
            ...record.boxLabels,
          ]),
        ],
        facts: [
          ...earlier.record.facts,
          ...facts.filter(
            (fact) =>
              !earlier.record.facts.some((known) =>
                isSameFact(known, fact),
              ),
          ),
        ],
        playIds: [...earlier.record.playIds, ...playIds],
      }
    : record

  prepareChecked(
    db,
    "DELETE FROM board_game_merged_titles WHERE id = :id",
  ).run({ id: fromId })
  prepareChecked(
    db,
    `INSERT INTO board_game_merged_titles
       (id, into_game_id, name, main_box_label, record, merged_at)
     VALUES (:id, :into_game_id, :name, :main_box_label, :record, :merged_at)`,
  ).run({
    id: fromId,
    into_game_id: intoId,
    main_box_label:
      earlier?.mainBoxLabel ?? mainBox?.label ?? null,
    merged_at: now,
    name: earlier?.name ?? String(game.name),
    record: JSON.stringify(whole),
  })

  // The enrichment stores a title's picture on the title. The box needs its own copy now, or the
  // picture is gone the moment the title is.
  if (mainBox && mainBox.bgg_id === game.bgg_id)
    prepareChecked(
      db,
      `UPDATE board_game_boxes SET image_path = COALESCE(image_path, :image_path)
        WHERE id = :id`,
    ).run({
      id: mainBox.id,
      image_path: game.image_path ?? null,
    })
  for (const box of boxes) moveBox(db, box, intoId)

  for (const table of [
    "board_game_plays",
    "board_game_groupings",
  ])
    prepareChecked(
      db,
      `UPDATE ${table} SET game_id = :into_id WHERE game_id = :from_id${
        // A prefix rule is the seed's. The rows for the boxes it matched are what moved.
        table === "board_game_groupings"
          ? " AND box_label IS NOT NULL"
          : ""
      }`,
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

// ── Split ─────────────────────────────────────────────────────────────────────────────── //

/** Hand one merged title's plays and records from the combined game to the game it is in now. */
const handBack = (
  db: SqliteDatabase,
  fromId: string,
  toId: string,
  title: MergedTitle,
  staying: readonly MergedTitle[],
): void => {
  prepareChecked(
    db,
    `UPDATE board_game_plays SET game_id = :to_id
      WHERE game_id = :from_id AND id IN (SELECT value FROM json_each(:ids))`,
  ).run({
    from_id: fromId,
    ids: JSON.stringify(title.record.playIds),
    to_id: toId,
  })

  for (const fact of title.record.facts) {
    const { key, table } = FACT_TABLES[fact.kind]
    const current = factsOf(db, fromId, fact.kind).get(
      fact.key,
    )
    // A person who took the claim back on the combined game took it back for this title too.
    if (fact.kind === "claim" && !current) continue

    const isNewHere = !factsOf(db, toId, fact.kind).has(
      fact.key,
    )
    giveFact(db, toId, fact.kind, fact.row)

    if (
      fact.isAdded &&
      current &&
      isUntouched(fact, current)
    ) {
      // Another merged title may have brought the same record. It stays then, as that title's.
      const other = staying
        .flatMap((one) => one.record.facts)
        .find((one) => isSameFact(one, fact))
      if (other) other.isAdded = true
      if (!other)
        prepareChecked(
          db,
          `DELETE FROM ${table} WHERE game_id = :game_id AND ${key} = :key`,
        ).run({ game_id: fromId, key: fact.key })
      else if (fact.kind === "claim")
        prepareChecked(
          db,
          `UPDATE board_game_known_how SET confirmed_at = :confirmed_at
            WHERE game_id = :game_id AND person_id = :person_id`,
        ).run({
          confirmed_at: other.row.confirmed_at ?? null,
          game_id: fromId,
          person_id: fact.key,
        })
    }
    fact.isAdded = isNewHere
  }
}

/** Bring a merged title back, with the boxes of it that were chosen. Returns its id. */
const returnTitle = (
  db: SqliteDatabase,
  gameId: string,
  title: MergedTitle,
  boxes: readonly BoxRow[],
  now: string,
): string => {
  const labels = new Set(boxes.map((box) => box.label))
  const others = mergedInto(db, gameId).filter(
    (one) => one.id !== title.id,
  )
  // A title that had been merged into THIS one before, and whose box goes with it.
  const following = others.filter(
    (one) =>
      one.mainBoxLabel !== null &&
      labels.has(one.mainBoxLabel),
  )
  const staying = others.filter(
    (one) => !following.includes(one),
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

  for (const one of [title, ...following])
    handBack(db, gameId, id, one, staying)
  for (const one of following) saveMergedTitle(db, one, id)
  for (const one of staying)
    saveMergedTitle(db, one, gameId)

  for (const box of boxes) moveBox(db, box, id)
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
  if (
    boxes.every((box) => moving.has(box.label)) &&
    gameRow(db, gameId)?.source === "import"
  )
    throw new MergeRefusal(
      "Leave at least one box in this game.",
      400,
    )

  const madeIds: string[] = []
  // Latest merge first: a title that had already absorbed another one takes it along.
  for (const { id } of mergedInto(db, gameId)) {
    // Read again each time: handing one title back changes what the others are recorded with.
    const title = mergedInto(db, gameId).find(
      (one) => one.id === id,
    )
    if (
      !title?.mainBoxLabel ||
      !moving.has(title.mainBoxLabel)
    )
      continue
    const labels = title.record.boxLabels.filter((label) =>
      moving.has(label),
    )
    madeIds.push(
      returnTitle(
        db,
        gameId,
        title,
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
    `UPDATE board_games SET bgg_id = :bgg_id, image_path = COALESCE(:image_path, image_path),
            updated_at = :now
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
      if (!next?.image_path)
        prepareChecked(
          db,
          "UPDATE board_games SET image_path = NULL WHERE id = :id",
        ).run({ id: gameId })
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
