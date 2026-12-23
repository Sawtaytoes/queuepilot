// THE ONE-SHOT YAML IMPORT — sets.yaml, queues.yaml, groups.yaml, pending.yaml into the book
// of record.
//
// ── It copies the files aside before it touches anything ─────────────────────────────────
//
// App-Configs holds EIGHTEEN hand-made `.bak-*` files beside these four, every one of them a
// person remembering to `cp` before a risky edit. This replaces that habit with one that runs
// itself: every import writes `store-imports/<utc-timestamp>/` beside the files, with the four
// originals in it, before the first row is written. Only on an import that actually runs, so
// the directory does not grow one entry per container restart.
//
// ── Idempotency, and why it is not "run once and set a flag" ──────────────────────────────
//
// The rule has to answer two situations at once, and the answer is different on each side of
// the bridge.
//
// WHILE THE MIRROR IS ON (this release), the rows and the files are kept in step by every
// write, so a file whose CONTENT has changed can only mean somebody changed it from outside —
// a hand-edit over SMB, which the storage decision says is still supported until the reader
// moves. So the rule is simply: import when the content differs.
//
//   1. Cheap gate: `stat` the four files. Nothing moved → return, no hashing at all. This is
//      on the scan path (`loadEntries` calls it per set) and must not read 30 KB per call.
//   2. Something moved → sha256 the bytes. Same fingerprint as the recorded import → nothing
//      to do; an mtime moved without the content moving is the common case, because OUR OWN
//      mirror write is what moved it.
//   3. Different → copy aside, replace the rows, record the new fingerprint.
//
// EACH FILE IS JUDGED ON ITS OWN. A changed `sets.yaml` replaces the sets, and says nothing about
// `queues.yaml`.
//
// `mirrorWrite()` is what keeps our own writes out of this. The rows are committed first and the
// file lands later, so in between that file holds the OLD content (or, for `pending.yaml`, half of
// the new). While a write is under way its file is therefore not looked at, and when it has landed
// the fingerprint of the text WE WROTE is recorded. Not of the file, which somebody can have edited
// in the meantime, and not of the other three, which can have a hand-edit in them as well. Two
// writes to one file take turns, in the order of their commits, so the file ends as the rows do.
//
// ⚠️ IF THE MIRROR WRITE FAILS the fingerprint is NOT updated and the store's write throws. If the failed
// write changed the file, the next read imports what is there. If it did not, the rows are ahead of
// the file until the next write to that store.
//
// ONCE THE MIRROR IS OFF (`STORE_YAML_MIRROR=0`) the files are frozen relics of the last
// write, and re-reading one would revert the store to it. So the import runs ONCE per process
// and never re-checks.
//
// ── The wire ids ─────────────────────────────────────────────────────────────────────────
//
// This is the file that carries them across, and it carries them VERBATIM. `importReport()`
// returns every id it wrote so a caller — the tool, the test, the PR — can prove that the 20
// sets, 16 queues and 5 groups that went in are the 20, 16 and 5 that came out, by name.
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { parse, parseDocument } from "yaml"

import {
  QUEUES_PATH,
  STORE_YAML_MIRROR,
} from "../../config.js"
import { errMessage } from "../../errors.js"
import {
  bumpVersion,
  readMeta,
  writeMeta,
} from "../db/common.js"
import { bookOfRecord, prepareChecked } from "../db/open.js"
import {
  shredListDocument,
  shredMapOfListsDocument,
} from "../db/shred.js"
import * as yamlGroups from "../groups.js"
import * as yamlPending from "../pending.js"
import * as yamlQueues from "../queues.js"
import * as yamlSets from "../sets.js"
import { DEFAULT_YAML } from "../sets.js"
import type { SqliteDatabase } from "../sqlite.js"

/** What one import did. Every count and every id, so the migration can be PROVEN rather than
 * asserted. A file that was not imported has none. */
export interface ImportReport {
  isImported: boolean
  reason: string
  backupDir: string | null
  setIds: string[]
  queueIds: string[]
  groupIds: string[]
  entryCount: number
  dismissedCount: number
  seenThrough: number
}

const SOURCES = [
  "sets",
  "queues",
  "groups",
  "pending",
] as const

type Source = (typeof SOURCES)[number]

const pathFor = (source: Source): string =>
  source === "sets"
    ? yamlSets.path
    : source === "queues"
      ? yamlQueues.path
      : source === "groups"
        ? yamlGroups.path
        : yamlPending.path

/** `(mtimeMs, size)` of one file — the CHEAP gate, so the scan path does not hash. */
function stampOf(source: Source): string {
  try {
    const stat = statSync(pathFor(source))
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return "absent"
  }
}

const sha256 = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex")

/** sha256 of one file's bytes, or `absent`. */
function fingerprintOf(source: Source): string {
  try {
    return sha256(readFileSync(pathFor(source)))
  } catch {
    return "absent"
  }
}

/** What the rows were last known to agree with, per file: `sets:<sha256>|queues:<sha256>|…`. */
function recordedFingerprints(
  db: SqliteDatabase,
): Map<string, string> {
  const text = readMeta(db, "sets", "yaml_fingerprint")
  return new Map(
    (text ?? "").split("|").flatMap((part) => {
      const [source, value] = part.split(":")
      return source && value ? [[source, value]] : []
    }),
  )
}

function recordFingerprints(
  db: SqliteDatabase,
  fingerprints: ReadonlyMap<Source, string>,
): void {
  const recorded = new Map([
    ...recordedFingerprints(db),
    ...fingerprints,
  ])
  writeMeta(
    db,
    "sets",
    "yaml_fingerprint",
    SOURCES.filter((source) => recorded.has(source))
      .map((source) => `${source}:${recorded.get(source)}`)
      .join("|"),
  )
}

/** How many mirror writes to each file are under way or waiting for their turn. */
const mirrorWrites = new Map<Source, number>()
/** The last of them, per file. */
const mirrorTails = new Map<Source, Promise<void>>()

const isBeingWritten = (source: Source): boolean =>
  (mirrorWrites.get(source) ?? 0) > 0

/** Copy the four files into `store-imports/<utc>/` beside them, before a row is written. */
function copyAside(): string | null {
  // Nothing on disk means nothing to copy, and making the directory anyway would log a failure
  // on every CI runner — where `/config` does not exist, no YAML does either, and there was
  // never anything to protect.
  if (
    !SOURCES.some((source) => existsSync(pathFor(source)))
  )
    return null

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
  const dir = join(
    dirname(QUEUES_PATH),
    "store-imports",
    stamp,
  )
  try {
    mkdirSync(dir, { recursive: true })
    for (const source of SOURCES) {
      const from = pathFor(source)
      if (existsSync(from))
        copyFileSync(from, join(dir, `${source}.yaml`))
    }
    return dir
  } catch (error) {
    // A read-only /config is a real deployment (and several e2e harnesses point at one). The
    // import is still the right thing to do; it just cannot leave a copy behind, and saying so
    // is better than refusing to start.
    console.log(
      `[store] could not copy the YAML aside into ${dir}: ${errMessage(error)}`,
    )
    return null
  }
}

const textOf = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function importSets(db: SqliteDatabase): string[] {
  // No file on a first boot means the built-in registry, parsed straight into rows rather than
  // written out and read back — the mirror puts it on disk at the first mutation.
  const text = textOf(yamlSets.path) ?? DEFAULT_YAML
  const { rows, leftovers } = shredListDocument(
    parseDocument(text),
    "sets",
  )
  const ids: string[] = []

  prepareChecked(db, "DELETE FROM sets").run()
  const insert = prepareChecked(
    db,
    "INSERT INTO sets (id, position, data, comment_before, comment, presentation) " +
      "VALUES (:id, :position, :data, :comment_before, :comment, :presentation)",
  )
  for (const row of rows) {
    const id = (row.value as { id?: unknown } | null)?.id
    if (id == null || String(id) === "") continue
    insert.run({
      id: String(id),
      position: row.position,
      data: row.data,
      comment_before: row.comment_before,
      comment: row.comment,
      presentation: row.presentation,
    })
    ids.push(String(id))
  }
  writeMeta(
    db,
    "sets",
    "leftovers",
    JSON.stringify(leftovers),
  )
  return ids
}

function importQueues(db: SqliteDatabase): {
  ids: string[]
  entries: number
} {
  const text = textOf(yamlQueues.path)
  const { groups, leftovers } = shredMapOfListsDocument(
    parseDocument(text ?? ""),
  )
  const ids: string[] = []
  let entries = 0

  prepareChecked(db, "DELETE FROM queues").run()
  const insertQueue = prepareChecked(
    db,
    "INSERT INTO queues (set_id, position, comment_before, comment, list_comment_before, list_comment, presentation) " +
      "VALUES (:set_id, :position, :comment_before, :comment, :list_comment_before, :list_comment, :presentation)",
  )
  const insertEntry = prepareChecked(
    db,
    "INSERT INTO queue_entries (set_id, position, data, comment_before, comment, presentation) " +
      "VALUES (:set_id, :position, :data, :comment_before, :comment, :presentation)",
  )

  for (const group of groups) {
    insertQueue.run({
      set_id: group.name,
      position: group.position,
      comment_before: group.comments.comment_before,
      comment: group.comments.comment,
      list_comment_before:
        group.listComments.comment_before,
      list_comment: group.listComments.comment,
      presentation: group.presentation,
    })
    ids.push(group.name)
    for (const row of group.rows) {
      insertEntry.run({
        set_id: group.name,
        position: row.position,
        data: row.data,
        comment_before: row.comment_before,
        comment: row.comment,
        presentation: row.presentation,
      })
      entries += 1
    }
  }

  writeMeta(
    db,
    "queues",
    "leftovers",
    JSON.stringify(leftovers),
  )
  return { ids, entries }
}

function importGroups(db: SqliteDatabase): string[] {
  const text = textOf(yamlGroups.path)
  const ids: string[] = []

  prepareChecked(db, "DELETE FROM groups").run()
  if (text == null) {
    // Absent is the normal cold start: `groups.ts seedIfMissing()` derives the starter groups
    // from the registry and calls `seed()`. Nothing to import, and nothing to log about.
    return ids
  }

  const { rows, leftovers } = shredListDocument(
    parseDocument(text),
    "groups",
  )
  const insert = prepareChecked(
    db,
    "INSERT INTO groups (id, position, data, comment_before, comment, presentation) " +
      "VALUES (:id, :position, :data, :comment_before, :comment, :presentation)",
  )
  for (const row of rows) {
    const id = (row.value as { id?: unknown } | null)?.id
    if (id == null || String(id) === "") continue
    insert.run({
      id: String(id),
      position: row.position,
      data: row.data,
      comment_before: row.comment_before,
      comment: row.comment,
      presentation: row.presentation,
    })
    ids.push(String(id))
  }
  writeMeta(
    db,
    "groups",
    "leftovers",
    JSON.stringify(leftovers),
  )
  return ids
}

function importPending(db: SqliteDatabase): {
  dismissed: number
  seenThrough: number
} {
  const text = textOf(yamlPending.path)
  const parsed =
    (text == null
      ? null
      : (parse(text) as Partial<{
          seen_through: unknown
          dismissed: unknown
          libraries: unknown
        }> | null)) ?? {}

  const seenThrough = Math.trunc(
    Number(parsed.seen_through) || 0,
  )
  const dismissed = Array.isArray(parsed.dismissed)
    ? parsed.dismissed.map(String)
    : []
  // Absent stays null — "nobody has chosen" — and only an actual list becomes one. Non-numeric
  // ids are dropped rather than coerced: `Number("Movies")` is NaN, matches no section, and
  // would silently empty the screen.
  const libraries = Array.isArray(parsed.libraries)
    ? parsed.libraries
        .map(Number)
        .filter((id) => Number.isFinite(id))
    : null

  prepareChecked(
    db,
    "INSERT INTO pending_state (id, seen_through, libraries) VALUES (1, :seen_through, :libraries) " +
      "ON CONFLICT (id) DO UPDATE SET seen_through = excluded.seen_through, libraries = excluded.libraries",
  ).run({
    seen_through: seenThrough,
    libraries:
      libraries === null ? null : JSON.stringify(libraries),
  })

  prepareChecked(db, "DELETE FROM pending_dismissed").run()
  const insert = prepareChecked(
    db,
    "INSERT OR REPLACE INTO pending_dismissed (rating_key, position) VALUES (:rating_key, :position)",
  )
  dismissed.forEach((ratingKey, position) => {
    insert.run({ rating_key: ratingKey, position })
  })

  return { dismissed: dismissed.length, seenThrough }
}

const EMPTY_REPORT: Omit<
  ImportReport,
  "isImported" | "reason" | "backupDir"
> = {
  setIds: [],
  queueIds: [],
  groupIds: [],
  entryCount: 0,
  dismissedCount: 0,
  seenThrough: 0,
}

/**
 * Run the import if it is the import's turn. Returns what it did, either way.
 *
 * `force` skips the fingerprint and the version check but NOT the copy-aside — a deliberate
 * re-import is exactly when a copy is most wanted.
 */
export function importYaml({
  isForced = false,
}: {
  isForced?: boolean
} = {}): ImportReport {
  const db = bookOfRecord()
  const recorded = recordedFingerprints(db)
  // Hashed BEFORE the files are read below. An edit that lands in between is then imported once too
  // often, and not missed.
  const current = new Map(
    SOURCES.filter((source) => !isBeingWritten(source)).map(
      (source) => [source, fingerprintOf(source)],
    ),
  )
  if (!isForced)
    for (const [source, value] of current)
      if (recorded.get(source) === value)
        current.delete(source)
  const sources = [...current.keys()]

  if (sources.length === 0) {
    return {
      isImported: false,
      reason:
        "the YAML has not changed since the last import",
      backupDir: null,
      ...EMPTY_REPORT,
    }
  }

  const backupDir = copyAside()

  const report = db.withTransaction(() => {
    const has = (source: Source) => sources.includes(source)
    const setIds = has("sets") ? importSets(db) : []
    const queues = has("queues")
      ? importQueues(db)
      : { ids: [], entries: 0 }
    const groupIds = has("groups") ? importGroups(db) : []
    const pending = has("pending")
      ? importPending(db)
      : { dismissed: 0, seenThrough: 0 }

    for (const source of sources) bumpVersion(db, source)
    recordFingerprints(db, current)
    writeMeta(
      db,
      "sets",
      "yaml_imported_at",
      new Date().toISOString(),
    )

    return {
      isImported: true,
      reason: isForced
        ? "forced"
        : recorded.size === 0
          ? "first import"
          : "the YAML changed",
      backupDir,
      setIds,
      queueIds: queues.ids,
      groupIds,
      entryCount: queues.entries,
      dismissedCount: pending.dismissed,
      seenThrough: pending.seenThrough,
    } satisfies ImportReport
  })

  console.log(
    `[store] imported YAML (${sources.join(", ")}) → queuepilot.sqlite: ${report.setIds.length} set(s), ` +
      `${report.queueIds.length} queue(s), ${report.entryCount} entr(ies), ` +
      `${report.groupIds.length} group(s), ${report.dismissedCount} dismissal(s)` +
      (backupDir
        ? ` — originals copied to ${backupDir}`
        : ""),
  )

  return report
}

let isDone = false
const lastStamps = new Map<Source, string>()

/**
 * The hook every SQLite store calls before a read or a write.
 *
 * Synchronous on purpose: `readSync` is on the scan path and cannot await. The cost of the
 * common call is four `stat`s and a string compare; it only reads and hashes when one of the
 * four files has actually moved.
 *
 * A failure LOGS and gives up rather than throwing — an unreadable `groups.yaml` must not stop
 * the container, which is the policy the file store already had.
 */
export function ensureImported(): void {
  // With the mirror off the files are relics; import once and never look again.
  if (isDone && !STORE_YAML_MIRROR) return
  isDone = true

  let hasMoved = false
  for (const source of SOURCES) {
    // Its stamp stays unrecorded, so a change is still seen when the write has ended.
    if (isBeingWritten(source)) continue
    const stamp = stampOf(source)
    if (stamp === lastStamps.get(source)) continue
    lastStamps.set(source, stamp)
    hasMoved = true
  }
  if (!hasMoved) return

  try {
    importYaml()
  } catch (error) {
    console.log(
      `[store] YAML import failed: ${errMessage(error)}`,
    )
  }
}

/**
 * Write one store's file from its rows. EVERY mirror write goes through here, and starts in the
 * same step as the commit, with no `await` between them, so the turns below are in commit order.
 *
 * Until the write has ended the file is not imported. After it has succeeded, `text` is recorded as
 * what the rows agree with. Nothing is recorded when it threw — see the ⚠️ in the header. Either
 * way the next read hashes the file once, because a time and a size cannot tell our write from an
 * edit in the same few milliseconds.
 */
export async function mirrorWrite(
  source: Source,
  text: string,
  writeText: (text: string) => Promise<void>,
): Promise<void> {
  const previous =
    mirrorTails.get(source) ?? Promise.resolve()
  const turn = previous.then(() => writeText(text))
  mirrorTails.set(
    source,
    turn.catch(() => undefined),
  )
  mirrorWrites.set(
    source,
    (mirrorWrites.get(source) ?? 0) + 1,
  )
  try {
    await turn
    recordMirrorWrite(source, text)
  } finally {
    lastStamps.delete(source)
    mirrorWrites.set(
      source,
      (mirrorWrites.get(source) ?? 1) - 1,
    )
  }
}

function recordMirrorWrite(
  source: Source,
  text: string,
): void {
  try {
    recordFingerprints(
      bookOfRecord(),
      new Map([[source, sha256(text)]]),
    )
  } catch (error) {
    console.log(
      `[store] could not record the mirror write: ${errMessage(error)}`,
    )
  }
}
