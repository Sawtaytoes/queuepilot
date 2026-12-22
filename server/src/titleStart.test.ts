import { beforeEach, expect, test, vi } from "vitest"

import { PlexError } from "./errors.js"

const ctl = vi.hoisted(() => ({
  users: {} as Record<
    string,
    {
      name: string
      id: number | null
      uuid: string | null
      // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of the app's HTTP JSON
      admin: boolean
    }
  >,
  token: "kid-token" as string | null,
  rows: {} as Record<string, unknown[]>,
  failure: null as Error | null,
  reads: [] as [string, string | null][],
}))
vi.mock("./plex.js", () => ({
  profileUser: async (title: string) =>
    ctl.users[title] ?? null,
  accountToken: async (uuid: string | null) =>
    uuid ? ctl.token : null,
}))
vi.mock("./engine/plex-live.js", () => ({
  liveClient: () => ({
    container: async (
      path: string,
      token: string | null,
    ) => {
      ctl.reads.push([path, token])
      if (ctl.failure) throw ctl.failure
      return { Metadata: ctl.rows[path] }
    },
  }),
}))

import {
  SHOW_EPISODES,
  titleLineup,
  titleRequest,
} from "./titleStart.js"

const episode = (
  index: number,
  extra: Record<string, unknown> = {},
) => ({
  ratingKey: String(100 + index),
  type: "episode",
  title: `Episode ${index}`,
  parentIndex: 1,
  index,
  duration: 1_200_000,
  ...extra,
})

const show = (episodes: unknown[]) => {
  ctl.rows["/library/metadata/7"] = [
    { ratingKey: "7", type: "show", title: "Sample Show" },
  ]
  ctl.rows["/library/metadata/7/allLeaves"] = episodes
}

beforeEach(() => {
  ctl.users = {
    Ada: { name: "Ada", id: 1, uuid: null, admin: true },
    Linus: {
      name: "Linus",
      id: 23,
      uuid: null,
      admin: false,
    },
    "Older Kids": {
      name: "Older Kids",
      id: 22,
      uuid: "kid-uuid",
      admin: false,
    },
  }
  ctl.token = "kid-token"
  ctl.rows = {}
  ctl.failure = null
  ctl.reads = []
})

test("a payload without a title is not a title start", () => {
  expect(titleRequest({})).toBeNull()
  expect(titleRequest({ set: "holiday" })).toBeNull()
})

test("a title is digits, as a string or a number, with the profile it plays as", () => {
  for (const key of ["4821", 4821])
    expect(
      titleRequest({
        rating_key: key,
        profile: " Older Kids ",
      }),
    ).toEqual({ ratingKey: "4821", profile: "Older Kids" })
})

test.each([
  "",
  "12/../../playlists",
  "7?x=1",
  " 7",
  "7\n",
  "1234567890123",
  -7,
  1.5,
])("a key that is not digits is refused: %j", (value) => {
  expect(
    titleRequest({
      rating_key: value,
      profile: "Older Kids",
    }),
  ).toEqual({
    error: "That start did not name a Plex title.",
  })
})

test.each([
  { set: "holiday" },
  { set: "auto" },
  { only: "entry" },
])("a title beside %j is refused", (beside) => {
  expect(
    titleRequest({
      rating_key: "7",
      profile: "Older Kids",
      ...beside,
    }),
  ).toEqual({
    error:
      "That start named a title and a queue, so nothing was started.",
  })
})

test.each([{}, { profile: "" }, { profile: "  " }])(
  "a title with no profile is refused: %j",
  (profile) => {
    expect(
      titleRequest({ rating_key: "7", ...profile }),
    ).toEqual({
      error:
        "That start named a title without a Plex profile, so nothing was started.",
    })
  },
)

test("a movie resumes where the named profile left it, read with that profile's token", async () => {
  ctl.rows["/library/metadata/5"] = [
    {
      ratingKey: "5",
      type: "movie",
      title: "Sample Movie",
      duration: 6_000_000,
      viewOffset: 90_000,
    },
  ]
  expect(await titleLineup("5", "Older Kids")).toEqual({
    label: "Sample Movie",
    items: [
      {
        ratingKey: "5",
        type: "movie",
        title: "Sample Movie",
        duration: 6_000_000,
        viewOffset: 90_000,
      },
    ],
    offsetMs: 90_000,
    userUuid: "kid-uuid",
    accountId: 22,
  })
  expect(ctl.reads).toEqual([
    ["/library/metadata/5", "kid-token"],
  ])
})

test("a show starts at the first unwatched episode and continues in order", async () => {
  show([
    episode(1, { viewCount: 1 }),
    episode(2, { viewOffset: 60_000 }),
    episode(3, { viewCount: 2 }),
    episode(4),
  ])
  const lineup = await titleLineup("7", "Older Kids")
  expect(lineup).toMatchObject({
    label: "Sample Show",
    offsetMs: 60_000,
    items: [
      { ratingKey: "102", show: "Sample Show", season: 1 },
      { ratingKey: "103" },
      { ratingKey: "104" },
    ],
  })
  // Both reads, or the owner's watched marks would choose the episode.
  expect(ctl.reads).toEqual([
    ["/library/metadata/7", "kid-token"],
    ["/library/metadata/7/allLeaves", "kid-token"],
  ])
})

test("a show watched to the end starts again from its beginning", async () => {
  show([
    episode(1, { viewCount: 1, viewOffset: 60_000 }),
    episode(2, { viewCount: 1 }),
  ])
  expect(
    await titleLineup("7", "Older Kids"),
  ).toMatchObject({
    offsetMs: 0,
    items: [{ ratingKey: "101" }, { ratingKey: "102" }],
  })
})

test("one episode plays alone, from where it was left", async () => {
  ctl.rows["/library/metadata/102"] = [
    episode(2, {
      viewOffset: 60_000,
      grandparentTitle: "Sample Show",
    }),
  ]
  expect(
    await titleLineup("102", "Older Kids"),
  ).toMatchObject({
    offsetMs: 60_000,
    items: [
      {
        ratingKey: "102",
        show: "Sample Show",
        season: 1,
        episode: 2,
      },
    ],
  })
})

test("a show that has only specials plays them", async () => {
  show([
    episode(1, { parentIndex: 0, viewCount: 1 }),
    episode(2, { parentIndex: 0 }),
  ])
  expect(
    await titleLineup("7", "Older Kids"),
  ).toMatchObject({ items: [{ ratingKey: "102" }] })
})

test("a show leaves out its specials and queues a bounded number of episodes", async () => {
  show([
    episode(0, { parentIndex: 0 }),
    ...Array.from(
      { length: SHOW_EPISODES + 5 },
      (_, index) => episode(index + 1),
    ),
  ])
  const lineup = await titleLineup("7", "Older Kids")
  if ("error" in lineup) throw new Error(lineup.error)
  expect(lineup.items).toHaveLength(SHOW_EPISODES)
  expect(lineup.items[0]?.ratingKey).toBe("101")
})

test("the owner plays with the server's own token", async () => {
  ctl.rows["/library/metadata/5"] = [
    {
      ratingKey: "5",
      type: "movie",
      title: "Sample Movie",
    },
  ]
  expect(await titleLineup("5", "Ada")).toMatchObject({
    userUuid: null,
    accountId: 1,
  })
  expect(ctl.reads).toEqual([["/library/metadata/5", null]])
})

// Either gap would otherwise read, and play, as the owner.
test("a profile with no token, or an unknown one, is refused before Plex is read", async () => {
  ctl.token = null
  expect(
    await titleLineup("5", "Older Kids"),
  ).toHaveProperty("error")
  // Linus is a row that plex.tv sent without a uuid.
  for (const profile of ["Grace", "Linus"])
    expect(await titleLineup("5", profile)).toHaveProperty(
      "error",
    )
  expect(ctl.reads).toEqual([])
})

// The check after play compares the account id, so without one a wrong account plays on.
test.each([null, Number.NaN])(
  "a managed profile with the account id %s is refused",
  async (id) => {
    ctl.users["Older Kids"] = {
      name: "Older Kids",
      id,
      uuid: "kid-uuid",
      admin: false,
    }
    expect(
      await titleLineup("5", "Older Kids"),
    ).toHaveProperty("error")
    expect(ctl.reads).toEqual([])
  },
)

test("a title the profile cannot see is told apart from Plex not answering", async () => {
  const unseen = {
    error:
      "The 'Older Kids' profile cannot find that title in Plex.",
  }
  expect(await titleLineup("5", "Older Kids")).toEqual(
    unseen,
  )
  ctl.failure = new PlexError(404, "/library/metadata/5")
  expect(await titleLineup("5", "Older Kids")).toEqual(
    unseen,
  )
  ctl.failure = new PlexError(503, "/library/metadata/5")
  expect(await titleLineup("5", "Older Kids")).toEqual({
    error: "Plex did not answer, so nothing was started.",
  })
})

test("a title that is not video, and a show without episodes, are refused", async () => {
  ctl.rows["/library/metadata/9"] = [
    { ratingKey: "9", type: "artist", title: "A Band" },
  ]
  expect(await titleLineup("9", "Ada")).toEqual({
    error:
      "'A Band' is not a movie, a show, or an episode.",
  })
  show([])
  expect(await titleLineup("7", "Ada")).toEqual({
    error: "'Sample Show' has no episode to play.",
  })
})
