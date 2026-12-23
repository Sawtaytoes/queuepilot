// Opening the book of record, and the one guard that stands between it and silent data loss.
//
// ── The file ─────────────────────────────────────────────────────────────────────────────
//
// `/config/queuepilot.sqlite`. It is NOT `/config/cache.sqlite`, which is derived, wiped on a
// schema bump and safe to `rm`; the two never merge
// (decision 2026-08-23-sqlite-is-the-book-of-record-and-cache-sqlite-stays-derived).
//
// ── The guard ────────────────────────────────────────────────────────────────────────────
//
// `prepareChecked` exists because of WP-4a's driver difference #6, which is the single most
// likely way this migration loses data quietly: node:sqlite binds NULL for a named parameter
// the caller FORGOT, where better-sqlite3 throws `Missing named parameter`. An UNKNOWN key
// still throws in both, so a typo is caught — an omission is not. Every write below goes
// through a statement that asserts its own placeholders are present before it binds.
//
// The shim's own header says it cannot close that difference "without parsing the SQL for its
// own placeholders, which is a second parser and a worse bug", and it is right about the
// general case. This is not the general case: it is a regex over SQL THIS DIRECTORY WROTE, it
// runs at prepare time rather than in a query planner, and it fails closed. `store/db/open.test.ts`
// pins the limitation it does have — a `:name` inside a string literal would be read as a
// placeholder, and none of our statements contain one.
import { mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"

import { STORE_PATH } from "../../config.js"
import { errMessage } from "../../errors.js"
import { SCHEMA_SQL } from "../schema.generated.js"
import {
  type BindValue,
  openSqlite,
  type PreparedStatement,
  type SqliteDatabase,
} from "../sqlite.js"

/**
 * Bumped when `schema.sql` changes in a way an existing file cannot absorb by itself.
 *
 * Every statement in `schema.sql` is `CREATE … IF NOT EXISTS`, so re-running it over an older
 * file ADDS what is missing and touches nothing that is there. That covers a new table and a
 * new index. It does NOT cover a changed column, which is what this number is for: the day one
 * arrives, `migrate()` gets an `ALTER TABLE` branch keyed on the version it is upgrading FROM.
 *
 * Unlike `cache.ts`, a mismatch here never DROPs. This file holds the household's queues.
 *
 * 2 (WP-3): `people`, `person_accounts` and `group_people`. Three NEW tables and no changed
 * column, so an existing file absorbs them by re-running `schema.sql` — the number moves
 * anyway, because it is what a rollback reads to refuse to run against a newer file.
 *
 * 3 (WP-4b): the twelve `board_game_*` tables. Twelve NEW tables, no changed column, and the
 * same reasoning as 2 — an existing file absorbs them, and the number moves so a rollback to a
 * pre-WP-4b image refuses the file rather than writing rows a newer schema will misread. The
 * rollback cost is the one WP-3 already recorded: an image rollback past this point needs
 * `STORE_BACKEND=yaml` or the file restored from a backup taken before the upgrade.
 *
 * 4 (WP-5): `queue_people` and `group_membership`, plus TWO ADDED COLUMNS —
 * `group_people.role` and `sets.activity`. This is the first bump that needs
 * `addMissingColumns()` to do real work rather than nothing, and it is why that function reads
 * `table_xinfo`: `sets.activity` is a VIRTUAL generated column, which `table_info` does not
 * list. `role` is a plain `NOT NULL DEFAULT 'required'`, so an existing roster row keeps the
 * only meaning it had.
 *
 * 7: `queue_watched_reset` — the seasonal reset stamp
 * (decision 2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year). ONE new
 * table, no changed column, so an existing file absorbs it by re-running `schema.sql`. The
 * number moves for the reason 2 and 3 record: a rollback to a pre-reset image must refuse the
 * file rather than write rows a newer schema will misread. Losing this table alone would not
 * lose queue data — it would let a queue reset twice on its date, once per read.
 *
 * 8: `board_game_boxes.homebox_entity_id` is DROPPED (see `RETIRED_COLUMNS`). The inventory
 * app it pointed at is retired and the column never held a value — 0 of 562 rows. The number
 * moves because a pre-8 image INSERTs into that column by name and would fail against a file
 * that no longer has it.
 */
// 9: durable native TV sessions and idempotent progress events. Additive tables only.
// `person_photos` (2026-10-22) is additive and deliberately does NOT move the number. No older
// image reads or writes it, and its one rule that touches other rows — the cascade when a person
// is removed — is enforced by SQLite's foreign key, not by app code an older image lacks. A
// rollback therefore keeps working and simply shows initials; bumping would refuse the file for
// no protection at all.
// `board_game_merged_titles` (2026-12-22) does not move it either, for the same reason: an older
// image never reads it, and the survivor of a merge is an ordinary game to that image. A rollback
// loses the way back from a merge until the next roll forward, and no row.
// Nor do `board_game_plays.duration_seconds`, `board_game_running`, and `board_game_running_people`
// (2026-12-23). An older image names its own columns when it logs a play, so that play has no
// duration, which is what NULL means. It moves the plays of a merge with their durations. It does not
// know the running game: a merge of that game on an older image would remove the timer, and no play.
export const SCHEMA_VERSION = 9

/** A `:name` in the SQL, matched over our own statements only — see the header. */
const NAMED_PARAMETER = /[:@$]([A-Za-z_][A-Za-z0-9_]*)/g

const namedParametersIn = (sql: string): string[] => [
  ...new Set(
    [...sql.matchAll(NAMED_PARAMETER)].map(
      ([, name]) => name as string,
    ),
  ),
]

/**
 * `db.prepare(sql)`, plus the check node:sqlite does not do: every `:placeholder` in the SQL
 * must have a key in the bound object.
 *
 * Throws on an OMITTED key rather than writing NULL. The cost is one regex per prepare and one
 * `in` test per placeholder per call, on a store of a few hundred rows.
 */
export function prepareChecked<Result = unknown>(
  db: SqliteDatabase,
  sql: string,
): PreparedStatement<Result> {
  const expected = namedParametersIn(sql)
  const statement = db.prepare<Result>(sql)

  if (expected.length === 0) return statement

  const assertComplete = (
    params: readonly (
      | BindValue
      | Record<string, BindValue>
    )[],
  ): void => {
    const [first] = params
    if (
      typeof first !== "object" ||
      first === null ||
      ArrayBuffer.isView(first)
    )
      return

    const missing = expected.filter(
      (name) => !(name in first),
    )
    if (missing.length > 0) {
      throw new Error(
        `sqlite: missing named parameter(s) ${missing.map((name) => `:${name}`).join(", ")} — ` +
          `node:sqlite would have bound NULL. SQL: ${sql.trim().split("\n")[0]}…`,
      )
    }
  }

  return {
    sql: statement.sql,
    get: (...params) => {
      assertComplete(params)
      return statement.get(...params)
    },
    all: (...params) => {
      assertComplete(params)
      return statement.all(...params)
    },
    iterate: (...params) => {
      assertComplete(params)
      return statement.iterate(...params)
    },
    run: (...params) => {
      assertComplete(params)
      return statement.run(...params)
    },
  }
}

/**
 * Every column `schema.sql` declares, by table, as the raw definition text.
 *
 * Parsed rather than duplicated, so a column added to `schema.sql` is added to an existing
 * database by that edit alone. The parser only has to cope with the SQL in this repo: one
 * column per line, table-level constraints on their own lines, comment lines starting with
 * `--`. It is not a SQL parser and must not become one.
 */
function declaredColumns(): Map<
  string,
  { name: string; definition: string }[]
> {
  const tables = new Map<
    string,
    { name: string; definition: string }[]
  >()

  for (const match of SCHEMA_SQL.matchAll(
    /CREATE TABLE IF NOT EXISTS (\w+) \(\n([\s\S]*?)\n\)/g,
  )) {
    const [, table, body] = match
    const columns: { name: string; definition: string }[] =
      []

    for (const raw of (body ?? "").split("\n")) {
      const line = raw.trim().replace(/,$/, "")
      if (line === "" || line.startsWith("--")) continue
      // Table-level constraints, not columns.
      if (
        /^(PRIMARY KEY|CHECK|FOREIGN KEY|UNIQUE)\b/i.test(
          line,
        )
      )
        continue
      const name = /^(\w+)/.exec(line)?.[1]
      if (name) columns.push({ name, definition: line })
    }

    tables.set(table as string, columns)
  }

  return tables
}

/**
 * ALTER in any column `schema.sql` declares that the open database does not have.
 *
 * `CREATE TABLE IF NOT EXISTS` adds a missing TABLE and says nothing about a missing COLUMN,
 * so without this an older file survives the open and then throws `no such column` on the
 * first read — which is how a stale scratch database from a previous run breaks a suite that
 * passes on fresh CI.
 *
 * ⚠️ TWO TRAPS, and both of them fail by adding a column that is already there.
 *
 * 1. `PRAGMA table_info(<t>)` RETURNS ROWS, so it goes through `pragma()` (which is
 *    `prepare().all()`) and never `exec()` — `exec()` hands back `undefined` and throws
 *    nothing, and this function would then read an empty column list and try to add every
 *    column it knows about. That is WP-0's correction 1 to the absorb plan, and this is the
 *    exact function it was written about.
 * 2. `table_info` **omits GENERATED columns**. It is `table_xinfo` that lists them. Every
 *    queryable column on `sets`, `queue_entries` and `groups` is generated, so `table_info`
 *    reports them missing on every open, re-adds them, and throws `duplicate column name` the
 *    SECOND time — which is a container that starts once and then will not restart. Caught by
 *    `open.test.ts`, which runs `migrate()` twice on purpose.
 *
 * A PRIMARY KEY or UNIQUE column cannot be added by `ALTER TABLE`, and neither can a STORED
 * generated one. Nothing here needs to be: the keys are in the CREATE, and every generated
 * column is VIRTUAL.
 */
function addMissingColumns(db: SqliteDatabase): void {
  for (const [table, columns] of declaredColumns()) {
    const present = new Set(
      (
        db.pragma(`table_xinfo(${table})`) as {
          name: string
        }[]
      ).map((row) => row.name),
    )
    if (present.size === 0) continue // the table is not there at all — the CREATE owns that

    for (const column of columns) {
      if (present.has(column.name)) continue
      db.exec(
        `ALTER TABLE ${table} ADD COLUMN ${column.definition}`,
      )
      console.log(`[store] added ${table}.${column.name}`)
    }
  }
}

/**
 * Columns `schema.sql` used to declare and no longer does, dropped from an older file.
 *
 * `addMissingColumns()` only ever adds, so a column taken out of `schema.sql` would otherwise
 * stay in every existing file forever. Each entry is checked with `table_xinfo` first, so
 * running this on a new or already-migrated file does nothing. A column in an index or a
 * constraint cannot be dropped this way; none of these is.
 */
const RETIRED_COLUMNS: readonly {
  table: string
  column: string
}[] = [
  // Pointed at the Homebox inventory app, retired 2026-09-28. Never populated.
  {
    column: "homebox_entity_id",
    table: "board_game_boxes",
  },
]

function dropRetiredColumns(db: SqliteDatabase): void {
  for (const { table, column } of RETIRED_COLUMNS) {
    const hasColumn = (
      db.pragma(`table_xinfo(${table})`) as {
        name: string
      }[]
    ).some((row) => row.name === column)
    if (!hasColumn) continue
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    console.log(`[store] dropped ${table}.${column}`)
  }
}

/**
 * Create the schema on a new file, and bring an old one forward.
 *
 * Exported so a test can drive it against a `:memory:` database without going near
 * `STORE_PATH`.
 */
export function migrate(db: SqliteDatabase): void {
  // COLUMNS FIRST, and the order is load-bearing. `schema.sql` ends with the indexes, and an
  // index over a column an older file does not have yet fails the whole `exec`. So an existing
  // table is brought up to date before the schema runs; on a fresh file this finds no tables
  // and does nothing.
  addMissingColumns(db)
  dropRetiredColumns(db)
  // The whole schema is idempotent, so it runs on every open rather than only on a version
  // bump — that is what makes "add a table" a one-file change with no migration step.
  db.exec(SCHEMA_SQL)

  const row = db
    .prepare<{ value: string }>(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'",
    )
    .get()
  const found = row ? Number(row.value) : null

  if (found !== null && found > SCHEMA_VERSION) {
    // Downgrading is a real scenario — a rollback to the previous image — and it must not
    // silently write rows a newer schema will then misread.
    throw new Error(
      `queuepilot.sqlite is schema ${found}, this build understands ${SCHEMA_VERSION}. ` +
        "Roll forward, or restore the file from a backup taken before the upgrade.",
    )
  }

  if (found !== SCHEMA_VERSION) {
    db.prepare(
      "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)",
    ).run(String(SCHEMA_VERSION))
    if (found !== null)
      console.log(
        `[store] migrated queuepilot.sqlite ${found} → ${SCHEMA_VERSION}`,
      )
  }
}

/** Open a database at `path`, set the pragmas, and put the schema on it. */
export function openBookOfRecord(
  path: string,
): SqliteDatabase {
  // `/config` exists in production, but a harness's scratch directory may not exist yet and
  // node:sqlite's error for a missing parent is a bare "unable to open database file".
  mkdirSync(dirname(path), { recursive: true })
  const db = openSqlite(path)

  // WAL for the same reason `promote.ts` and `cache.ts` use it: a reader is never blocked by
  // the writer, and this process both serves HTTP and runs the scan loop.
  db.exec("PRAGMA journal_mode = WAL")
  // NORMAL, not FULL. A power cut can lose the last transaction; it cannot corrupt the file.
  // The alternative is an fsync per queue reorder on a NAS.
  db.exec("PRAGMA synchronous = NORMAL")
  // Not the default, and the cascade in `queue_entries` depends on it.
  db.exec("PRAGMA foreign_keys = ON")
  migrate(db)

  return db
}

let handle: SqliteDatabase | null = null

/**
 * The process-wide handle, opened on first use.
 *
 * Lazy rather than at import: `store/index.ts` is imported by every module in the server, and
 * an eager open would create `/config/queuepilot.sqlite` for a harness that only wanted
 * `entryKey()`.
 */
export function bookOfRecord(): SqliteDatabase {
  if (!handle) {
    handle = openBookOfRecord(STORE_PATH)
    console.log(`[store] book of record: ${STORE_PATH}`)
  }
  return handle
}

/** Close it. For tests and for a clean shutdown; the next call to `bookOfRecord()` reopens. */
export function closeBookOfRecord(): void {
  if (!handle) return
  try {
    handle.close()
  } catch (error) {
    console.log(
      `[store] close failed: ${errMessage(error)}`,
    )
  }
  handle = null
}

/** True when the file exists and has a non-zero size — the "is there anything to read" test the
 * importer asks before it decides to copy the YAML aside. */
export const fileHasBytes = (path: string): boolean => {
  try {
    return readFileSync(path).byteLength > 0
  } catch {
    return false
  }
}
