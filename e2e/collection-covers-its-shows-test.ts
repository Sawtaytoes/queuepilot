// A collection MEMBER covers its shows: they leave the rule pool instead of ALSO turning up
// in it as standalone shows.
//
// The bug (owner, 2026-08-17, with a screenshot of the Older Kids pool): he added the Batman
// collection as a member so the shows would play in order, and every show inside it stayed in
// the Eligible pool too — free to be picked on its own, mid-run and out of order. The cause is
// that `channelBuckets` deduped members against the rule pool by BUCKET ratingKey, and a
// collection's bucket key is the COLLECTION's, which can never equal a child show's.
//
// Also pins the `collection_members` knob: `whole` (the default) contributes the collection as
// one ordered member, `split` contributes one member per child. In BOTH modes the children are
// gone from the rule pool — that part is the fix, not the choice.
//
// Hermetic: a fake client is the whole Plex surface these paths touch, so this runs offline in
// CI beside collection-batch-cap-test.
import assert from "node:assert/strict"
import type {
  Bucket,
  EngineBinding,
  PlexClient,
} from "../server/src/types.js"
import { defined } from "../server/src/defined.js"

process.env.SETS_PATH =
  "/nonexistent-so-loadSets-is-never-consulted.yaml"
const { channelBuckets } = await import(
  "../server/src/engine/rotation.js"
)

const SECTION = 5
const COLLECTION = "Batman: The Animated Series Collection"

// Three shows in the library. The collection holds the first two; Beast Wars is the control —
// it must survive every mode, or "the children left the pool" would be indistinguishable from
// "the rule pool broke".
const SHOWS = [
  {
    ratingKey: "600",
    title: "Batman: The Animated Series",
    type: "show",
  },
  {
    ratingKey: "601",
    title: "Batman Beyond",
    type: "show",
  },
  { ratingKey: "602", title: "Beast Wars", type: "show" },
]
const IN_COLLECTION = ["600", "601"]

const leaves = (showRk: string, showTitle: string) =>
  Array.from({ length: 3 }, (_, index) => ({
    ratingKey: `${showRk}${index + 1}`,
    title: `${showTitle} E${index + 1}`,
    grandparentTitle: showTitle,
    parentIndex: 1,
    index: index + 1,
    type: "episode",
    duration: 1_400_000,
  }))

/** Episodes the profile has watched, for the one case that needs some. */
let watchedKeys: string[] = []

const fakeClient = {
  async accountToken() {
    return null
  },
  async container(path: string) {
    if (path.startsWith("/status/sessions/history/all"))
      return {
        Metadata: watchedKeys.map((ratingKey) => ({
          ratingKey,
        })),
        totalSize: watchedKeys.length,
      }
    if (
      path.startsWith(
        `/library/sections/${SECTION}/collections`,
      )
    ) {
      return {
        Metadata: [
          {
            ratingKey: "5000",
            title: COLLECTION,
            type: "collection",
          },
        ],
      }
    }
    if (path === "/library/collections/5000/children") {
      return {
        Metadata: SHOWS.filter((show) =>
          IN_COLLECTION.includes(show.ratingKey),
        ),
      }
    }
    if (
      path.startsWith(
        `/library/sections/${SECTION}/all?type=2`,
      )
    )
      return { Metadata: SHOWS }
    // A member that names its show by title alone is found by this search.
    const search = new RegExp(
      `^/library/sections/${SECTION}/all\\?title=([^&]+)`,
    ).exec(path)
    if (search)
      return {
        Metadata: SHOWS.filter(
          (show) =>
            show.title ===
            decodeURIComponent(search[1] ?? ""),
        ),
      }
    // A SPLIT child is resolved as a plain show member, which asks Plex what the ratingKey
    // IS before reading its leaves — the collection branch never takes this path.
    const meta = /^\/library\/metadata\/(\d+)$/.exec(path)
    if (meta) {
      const show = SHOWS.find(
        (show) => show.ratingKey === meta[1],
      )
      if (show) return { Metadata: [show] }
    }
    const leaf =
      /^\/library\/metadata\/(\d+)\/allLeaves$/.exec(path)
    if (leaf) {
      const show = SHOWS.find(
        (show) => show.ratingKey === leaf[1],
      )
      if (show)
        return {
          Metadata: leaves(show.ratingKey, show.title),
        }
    }
    if (path === "/library/sections")
      return {
        Directory: [{ key: String(SECTION), type: "show" }],
      }
    throw new Error(`unexpected path ${path}`)
  },
} as unknown as PlexClient

const binding = {
  plex_user: "Older Kids",
  account_id: 22222222,
  user_uuid: null,
  allowed_ratings: null,
  movie_ratings: null,
  watch_count_accounts: [22222222],
  movie_excludes: [],
} as EngineBinding

const cfgFor = (collectionMembers?: string) => ({
  episodic_sections: [SECTION],
  queue_sections: [SECTION],
  item_sections: [],
  blocklist: [],
  starts: {},
  weights: {},
  members: [`Collection: ${COLLECTION}`],
  ...(collectionMembers
    ? { collection_members: collectionMembers }
    : {}),
})

let failed = 0
const check = (
  label: string,
  actual: unknown,
  expected: unknown,
): void => {
  try {
    assert.deepEqual(actual, expected)
    console.log(`PASS ${label} — ${JSON.stringify(actual)}`)
  } catch {
    console.log(
      `FAIL ${label} — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`,
    )
    failed++
  }
}
const titles = (bs: Bucket[]) =>
  bs.map((bucket) => bucket.show).sort()
const keys = (bs: Bucket[]) =>
  bs.map((bucket) => String(bucket.ratingKey)).sort()

// --- default (absent = whole) ------------------------------------------------- //
// THE REGRESSION ASSERTION. Pre-fix this is 4 buckets: the collection PLUS all three shows.
const whole = await channelBuckets(
  fakeClient,
  cfgFor(),
  binding,
)
check(
  "whole: the collection and the show it does not cover — nothing else",
  titles(whole),
  ["Beast Wars", `Collection: ${COLLECTION}`],
)
check(
  "whole: neither Batman show is a bucket of its own",
  whole.some((bucket) =>
    IN_COLLECTION.includes(String(bucket.ratingKey)),
  ),
  false,
)
check(
  "whole: the collection is ONE member holding both shows in collection order",
  defined(
    whole.find((bucket) =>
      bucket.show.startsWith("Collection:"),
    ),
  ).episodes.map((episode) => episode.title),
  [
    "Batman: The Animated Series E1",
    "Batman: The Animated Series E2",
    "Batman: The Animated Series E3",
    "Batman Beyond E1",
    "Batman Beyond E2",
    "Batman Beyond E3",
  ],
)

// `whole` is what an absent key means, so an explicit one must not differ.
const explicitWhole = await channelBuckets(
  fakeClient,
  cfgFor("whole"),
  binding,
)
check(
  "an explicit `whole` is the same as the absent default",
  titles(explicitWhole),
  titles(whole),
)

// A typo falls back to the DEFAULT rather than to the other behaviour.
const typo = await channelBuckets(
  fakeClient,
  cfgFor("splt"),
  binding,
)
check(
  "an unrecognised value reads as whole, not as split",
  titles(typo),
  titles(whole),
)

// --- split -------------------------------------------------------------------- //
const split = await channelBuckets(
  fakeClient,
  cfgFor("split"),
  binding,
)
check(
  "split: one bucket per show, and no collection bucket",
  titles(split),
  [
    "Batman Beyond",
    "Batman: The Animated Series",
    "Beast Wars",
  ],
)
check(
  "split: the children are keyed by their OWN ratingKeys",
  keys(split),
  ["600", "601", "602"],
)
check(
  "split: each child carries only its own episodes",
  defined(
    split.find((bucket) => bucket.show === "Batman Beyond"),
  ).episodes.map((episode) => episode.title),
  [
    "Batman Beyond E1",
    "Batman Beyond E2",
    "Batman Beyond E3",
  ],
)
check(
  "split: no show is listed twice",
  split.length,
  new Set(keys(split)).size,
)

// --- a start point ------------------------------------------------------------ //
// Both modes read a collection's start the same way: the shows before the named one stay out,
// and the named one begins at the episode.
const START = { series: "601", season: 1, episode: 2 }
const started = (collectionMembers: string) =>
  channelBuckets(
    fakeClient,
    {
      ...cfgFor(collectionMembers),
      members: [{ collection: COLLECTION, start: START }],
    },
    binding,
  )
const playable = (bs: Bucket[]) =>
  bs
    .flatMap((bucket) =>
      bucket.episodes.map((episode) => episode.title),
    )
    .filter((title) => title?.startsWith("Batman"))
for (const mode of ["whole", "split"])
  check(
    `${mode}: a collection's start skips what is before it`,
    playable(await started(mode)),
    ["Batman Beyond E2", "Batman Beyond E3"],
  )

// The custom order decides what "before" means.
check(
  "split: the start follows the collection's own order",
  playable(
    await channelBuckets(
      fakeClient,
      {
        ...cfgFor("split"),
        members: [
          {
            collection: COLLECTION,
            collection_order: ["601", "600"],
            start: { series: "600" },
          },
        ],
      },
      binding,
    ),
  ),
  [
    "Batman: The Animated Series E1",
    "Batman: The Animated Series E2",
    "Batman: The Animated Series E3",
  ],
)

// A show member that is also in the rule pool, played from its start to the end. Its member
// bucket is empty, and the rule pool must not offer the episode the start skipped.
watchedKeys = ["6022", "6023"]
for (const [how, member] of [
  ["by its key", { ratingKey: "602" }],
  // An old list can name a show by its title alone, and only the lookup knows its key.
  ["by its title alone", { title: "Beast Wars" }],
] as const)
  check(
    `a finished member named ${how} does not come back for the episodes before its start`,
    titles(
      await channelBuckets(
        fakeClient,
        {
          ...cfgFor(),
          members: [
            { ...member, start: { season: 1, episode: 2 } },
          ],
        },
        binding,
      ),
    ),
    ["Batman Beyond", "Batman: The Animated Series"],
  )

// A hand-written start that names no episode skips nothing, so the show's own entry in the
// queue's `starts` map still decides. A show that repeats when it is finished shows which won.
watchedKeys = ["6021", "6022", "6023"]
check(
  "a member's start without an episode leaves the queue's own start in place",
  (
    await channelBuckets(
      fakeClient,
      {
        ...cfgFor(),
        members: [
          {
            ratingKey: "602",
            start: { position_ms: 60000 },
          },
        ],
        on_complete: "restart",
        starts: { "602": { season: 1, episode: 3 } },
      },
      binding,
    )
  )
    .find((bucket) => bucket.ratingKey === "602")
    ?.episodes.map((episode) => episode.title),
  ["Beast Wars E3"],
)
watchedKeys = []

// --- no members at all -------------------------------------------------------- //
// The cover must not reach a pool that named no collection: the rule pool is untouched.
const noMembers = await channelBuckets(
  fakeClient,
  { ...cfgFor(), members: [] },
  binding,
)
check(
  "a pool with no members still gets its whole rule pool",
  titles(noMembers),
  [
    "Batman Beyond",
    "Batman: The Animated Series",
    "Beast Wars",
  ],
)

console.log(
  failed
    ? `collection-covers-its-shows FAILED (${failed})`
    : "collection-covers-its-shows OK",
)
process.exit(failed ? 1 : 0)
