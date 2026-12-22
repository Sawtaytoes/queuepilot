// A start point set on a rule-based queue's MEMBER is saved, plays, and survives undo and redo.
//
// The page always offered the start picker on a member tile, the engine always honored a
// member's `start`, and the write between them dropped it: `sets.ts memberWriteValue()` listed
// the fields to keep, and `start` and `collection_order` were not on the list. So the choice was
// gone at the next read, with no error. This runs the real server over a stub Plex and asks the
// three places that have to agree: the registry, the member tile, and the lineup preview.
//
// Offline; every title is fixture data (`stubs/plex-pool-members.mjs`).
//
// Run:  server/node_modules/.bin/tsx e2e/member-start-test.ts   (repo root; non-zero on failure)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  SETS_YAML,
  startStubPlex,
} from "./stubs/plex-pool-members.mjs"
import {
  killServer,
  spawnServer,
} from "./stubs/server-process.mjs"

const PORT = parseInt(
  process.env.WEB_PORT_MEMBER_START || "18787",
  10,
)
const PLEX_PORT = parseInt(
  process.env.STUB_PLEX_PORT_MEMBER_START || "18788",
  10,
)
const API = `http://localhost:${PORT}/api`
const TMP = mkdtempSync(
  path.join(tmpdir(), "member-start-"),
)

const FAILS: string[] = []
function check(
  name: string,
  actual: unknown,
  expected: unknown,
): void {
  const isPassing = isDeepStrictEqual(actual, expected)
  console.log(
    isPassing
      ? `PASS ${name}`
      : `FAIL ${name}  -- got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`,
  )
  if (!isPassing) FAILS.push(name)
}

async function call<Answer>(
  method: string,
  route: string,
  body?: unknown,
): Promise<Answer> {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body) }),
  })
  if (!response.ok)
    throw new Error(
      `${method} ${route}: ${response.status} ${await response.text()}`,
    )
  return (await response.json()) as Answer
}

const stored = async (): Promise<unknown> =>
  (
    await call<{
      sets: { id: string; members?: unknown }[]
    }>("GET", "/sets")
  ).sets.find((set) => set.id === "pool")?.members

const store = (members: unknown[]) =>
  call("PATCH", "/sets/pool", { members })

/** Store one member and answer how it reads back. */
const roundTrip = async (member: unknown) => {
  await store([member])
  return stored()
}

/** What the member tile says plays next. */
const tileNext = async () =>
  (
    await call<{
      members: {
        start: unknown
        nextEp: { ratingKey?: string } | null
      }[]
    }>("GET", "/sets/pool/members")
  ).members[0]

/** What the engine's own pool plays first for one show. */
const lineupNext = async (show: string) =>
  (
    await call<{
      buckets: {
        ratingKey: string
        next: { ratingKey: string } | null
      }[]
    }>("GET", "/generic/pool/preview")
  ).buckets.find((bucket) => bucket.ratingKey === show)
    ?.next?.ratingKey

writeFileSync(path.join(TMP, "queues.yaml"), "{}\n")
writeFileSync(path.join(TMP, "sets.yaml"), SETS_YAML)

const plex = startStubPlex(PLEX_PORT)
await plex.ready

const srv = spawnServer({
  env: {
    ...process.env,
    ADB_ENABLED: "false",
    CACHE_PATH: path.join(TMP, "cache.sqlite"),
    CONFIG_PATH: path.join(TMP, "config.yaml"),
    GROUPS_PATH: path.join(TMP, "groups.yaml"),
    HISTORY_PATH: path.join(TMP, ".history.json"),
    MQTT_HOST: "",
    PENDING_PATH: path.join(TMP, "pending.yaml"),
    PLEX_API_SERVER_URL: `http://127.0.0.1:${PLEX_PORT}`,
    PLEX_TOKEN: "stub",
    PROVIDERS_PATH: path.join(TMP, "providers.yaml"),
    PROVIDERS_SECRETS_PATH: path.join(
      TMP,
      "providers.secrets.yaml",
    ),
    QUEUES_PATH: path.join(TMP, "queues.yaml"),
    SETS_PATH: path.join(TMP, "sets.yaml"),
    STORE_PATH: path.join(TMP, "store.sqlite"),
    WEB_PORT: String(PORT),
  },
  stdio: ["ignore", "inherit", "inherit"],
})

try {
  const deadline = Date.now() + 30000
  for (;;) {
    try {
      if ((await fetch(`${API}/sets`)).ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline)
      throw new Error("server not ready")
    await new Promise((resolve) => setTimeout(resolve, 200))
  }

  // --- SAVED, SHOWN AND PLAYED ------------------------------------------------------ //
  const plain = {
    ratingKey: "701",
    title: "Copper Kettle Club",
  }
  const started = {
    ...plain,
    weight: 2,
    start: { season: 1, episode: 3 },
  }
  await store([plain])
  check(
    "without a start the member plays its first episode",
    await lineupNext("701"),
    "7011",
  )
  check(
    "a member keeps its start beside its other fields",
    await roundTrip(started),
    [started],
  )
  const tile = await tileNext()
  check("the tile reports the start", tile?.start, {
    season: 1,
    episode: 3,
  })
  check(
    "the tile's next episode is the start",
    tile?.nextEp?.ratingKey,
    "7013",
  )
  check(
    "the lineup begins at the start",
    await lineupNext("701"),
    "7013",
  )

  // --- UNDO AND REDO ---------------------------------------------------------------- //
  await call("POST", "/undo")
  check("undo takes the start back", await stored(), [
    plain,
  ])
  await call("POST", "/redo")
  check("redo restores the start", await stored(), [
    started,
  ])
  await store([started, "702"])
  await call("POST", "/undo")
  check(
    "undo of a later edit keeps the start",
    await stored(),
    [started],
  )

  // --- CLEANED THE WAY A QUEUE ENTRY'S START IS --------------------------------------- //
  check(
    "a cleared start leaves the plain entry",
    await roundTrip({ ...plain, start: null }),
    [plain],
  )
  check(
    "a start that names nothing is dropped",
    await roundTrip({ ...plain, start: { season: 2 } }),
    [plain],
  )
  check(
    "typed numbers are stored as numbers",
    await roundTrip({
      ...plain,
      start: { season: "2", episode: "4", extra: true },
    }),
    [{ ...plain, start: { season: 2, episode: 4 } }],
  )

  // A position belongs to a section, and a member has none. Nothing would play it or clear it.
  check(
    "a position is dropped from a member's start",
    await roundTrip({
      ...plain,
      start: { season: 1, episode: 2, position_ms: 60000 },
    }),
    [{ ...plain, start: { season: 1, episode: 2 } }],
  )
  check(
    "a start that is only a position is dropped",
    await roundTrip({
      ...plain,
      start: { position_ms: 60000 },
    }),
    [plain],
  )

  // --- A COLLECTION MEMBER ------------------------------------------------------------ //
  const collection = {
    collection: "Placeholder Collection",
    start: { series: "702", season: 1, episode: 2 },
    collection_order: ["702", "701"],
  }
  check(
    "a collection keeps its start and its order",
    await roundTrip(collection),
    [collection],
  )
  await store([{ collection: "Placeholder Collection" }])
  check(
    "a collection's tile starts with Plex's first show",
    (await tileNext())?.nextEp?.ratingKey,
    "7011",
  )
  await store([
    {
      collection: "Placeholder Collection",
      collection_order: ["702", "701"],
    },
  ])
  check(
    "the tile follows the collection's own order",
    (await tileNext())?.nextEp?.ratingKey,
    "7021",
  )
  check(
    "an order is stored once per item and without blanks",
    await roundTrip({
      ...collection,
      collection_order: [702, " 701 ", "702", "", null],
    }),
    [collection],
  )
  check(
    "an empty order is dropped, which means Plex order",
    await roundTrip({
      collection: "Placeholder Collection",
      collection_order: [],
    }),
    [{ collection: "Placeholder Collection" }],
  )
} finally {
  killServer(srv)
  await plex.close()
  rmSync(TMP, { recursive: true })
}

console.log(
  FAILS.length
    ? `member-start FAILED (${FAILS.length})`
    : "member-start OK",
)
process.exit(FAILS.length ? 1 : 0)
