// The pick survives leaving the screen — and does not survive to the next evening.
import { describe, expect, test } from "vitest"

import {
  type BoardGamePickSession,
  clearPickSession,
  PICK_SESSION_KEY,
  PICK_SESSION_MAX_AGE_MS,
  type QueuePickSession,
  readPickSession,
  withFreshGames,
  writePickSession,
} from "./pickSession"

/** A `Storage` that is a plain object — this suite runs in a Node environment. */
function fakeStorage(
  seed: Record<string, string> = {},
): Storage {
  const map = new Map(Object.entries(seed))
  return {
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size
    },
    removeItem: (key: string) => map.delete(key),
    setItem: (key: string, value: string) =>
      map.set(key, value),
  } as Storage
}

const NOW = new Date("2026-08-25T21:00:00.000Z")

const session = (
  over: Partial<BoardGamePickSession> = {},
): BoardGamePickSession => ({
  activity: "board-games",
  kind: "board-game",
  candidates: [
    {
      game: {
        averagePlaySeconds: null,
        bestWith: [3],
        bggId: null,
        boxes: [],
        id: "harbour-lantern",
        imagePath: null,
        imageSource: null,
        interactionTypes: ["competitive"],
        isExcluded: false,
        lastPlayedAt: null,
        links: [],
        maxPlayers: 5,
        maxPlaytime: 60,
        minAge: 10,
        minPlayers: 2,
        minPlaytime: 30,
        modules: [],
        name: "Harbour Lantern",
        notes: null,
        ownerCategories: [],
        playCount: 0,
        playedBy: [],
        publishers: [],
        rating: null,
        recommendedWith: [],
        timedPlayCount: 0,
        weight: 2.4,
        yearPublished: 2019,
      },
      playCount: 0,
      verdict: "best",
    },
  ],
  criteria: {
    categories: [],
    excludedGameIds: [],
    fitness: "bestOnly",
    interactionType: null,
    maxWeight: null,
    maxPlaytime: null,
    personIds: ["ada"],
    playerCount: 3,
    rulesKnown: "someone",
  },
  excludedGameIds: [],
  guestCount: 2,
  origin: "pick",
  personIds: ["ada"],
  savedAt: NOW.toISOString(),
  ...over,
})

describe("the pick survives leaving the screen", () => {
  test("writes and reads the whole session back", () => {
    const storage = fakeStorage()
    writePickSession(session(), storage)

    expect(readPickSession(storage, NOW)).toEqual(session())
  })

  test("keeps reroll's memory, which is the half that was lost", () => {
    const storage = fakeStorage()
    writePickSession(
      session({
        excludedGameIds: ["quarry-duel", "tidewright"],
      }),
      storage,
    )

    const read = readPickSession(storage, NOW)
    expect(read?.kind).toBe("board-game")
    expect(
      (read as BoardGamePickSession).excludedGameIds,
    ).toEqual(["quarry-duel", "tidewright"])
  })

  test("clearing removes it", () => {
    const storage = fakeStorage()
    writePickSession(session(), storage)
    clearPickSession(storage)

    expect(readPickSession(storage, NOW)).toBeNull()
  })
})

describe("what counts as no pick at all", () => {
  test("nothing stored", () => {
    expect(readPickSession(fakeStorage(), NOW)).toBeNull()
  })

  test("no storage at all — a browser that denies it", () => {
    expect(readPickSession(null, NOW)).toBeNull()
    // And writing to one that is not there is not an error either.
    expect(() =>
      writePickSession(session(), null),
    ).not.toThrow()
  })

  test("a value that is not JSON", () => {
    expect(
      readPickSession(
        fakeStorage({ [PICK_SESSION_KEY]: "{{{" }),
        NOW,
      ),
    ).toBeNull()
  })

  test("a session with no candidates", () => {
    const storage = fakeStorage()
    writePickSession(session({ candidates: [] }), storage)

    expect(readPickSession(storage, NOW)).toBeNull()
  })

  test("last night's pick, once the evening is over", () => {
    const storage = fakeStorage()
    writePickSession(session(), storage)

    const tooLate = new Date(
      NOW.getTime() + PICK_SESSION_MAX_AGE_MS + 1000,
    )
    expect(readPickSession(storage, tooLate)).toBeNull()

    // Still tonight, an hour before the cut-off.
    const stillTonight = new Date(
      NOW.getTime() +
        PICK_SESSION_MAX_AGE_MS -
        60 * 60 * 1000,
    )
    expect(
      readPickSession(storage, stillTonight),
    ).not.toBeNull()
  })
})

describe("where the card came from", () => {
  test("a queue arrival is remembered as one — it is what removes reroll", () => {
    const storage = fakeStorage()
    writePickSession(session({ origin: "queue" }), storage)

    expect(readPickSession(storage, NOW)?.origin).toBe(
      "queue",
    )
  })

  test("anything unrecognised reads as a pick, which is the one with a reroll", () => {
    const storage = fakeStorage()
    writePickSession(
      session({ origin: "nonsense" as unknown as "pick" }),
      storage,
    )

    expect(readPickSession(storage, NOW)?.origin).toBe(
      "pick",
    )
  })
})

/**
 * ── WP-7: a session is one of TWO shapes ───────────────────────────────────────────────
 *
 * A board-game session drew a game off the shelf; a queue session drew a QUEUE for the
 * evening. They share what an evening is and nothing else, and `kind` is what tells them
 * apart — so a reader that guessed would hand the wrong card the wrong data.
 */
const queueSession = (
  over: Partial<QueuePickSession> = {},
): QueuePickSession => ({
  activity: "reading",
  backend: "kavita",
  excludedSetIds: [],
  guestCount: 0,
  kind: "queue",
  notes: [],
  origin: "pick",
  personIds: ["ada"],
  picks: [
    {
      delivery: "pull",
      launchUrl: "/go/reading-ada",
      providerId: "kavita",
      providerKind: "kavita",
      providerLabel: "Kavita",
      queueActivity: "reading",
      setId: "reading-ada",
      setLabel: "Reading",
      source: "queue",
      tile: "reading",
      upNext: {
        detail: "Ch 12",
        title: "The Lantern Keeper",
      },
      upNextReason: null,
    },
  ],
  savedAt: NOW.toISOString(),
  ...over,
})

describe("a queue session is its own shape", () => {
  test("writes and reads the whole session back", () => {
    const storage = fakeStorage()
    writePickSession(queueSession(), storage)

    expect(readPickSession(storage, NOW)).toEqual(
      queueSession(),
    )
  })

  test("keeps the reroll's memory and the bound backend", () => {
    const storage = fakeStorage()
    writePickSession(
      queueSession({
        backend: "steam",
        excludedSetIds: ["reading-grace"],
      }),
      storage,
    )

    const read = readPickSession(storage, NOW)
    expect(read?.kind).toBe("queue")
    expect(
      (read as QueuePickSession).excludedSetIds,
    ).toEqual(["reading-grace"])
    // One session talks to ONE backend. A reroll sends this back so the evening cannot walk
    // from a Steam queue onto the MiSTer.
    expect((read as QueuePickSession).backend).toBe("steam")
  })

  test("a draw with no queues in it is no session at all", () => {
    const storage = fakeStorage()
    storage.setItem(
      PICK_SESSION_KEY,
      JSON.stringify(queueSession({ picks: [] })),
    )

    expect(readPickSession(storage, NOW)).toBeNull()
  })

  test("expires on the same twelve hours as a game", () => {
    const storage = fakeStorage()
    writePickSession(queueSession(), storage)

    expect(
      readPickSession(
        storage,
        new Date(
          NOW.getTime() + PICK_SESSION_MAX_AGE_MS + 1000,
        ),
      ),
    ).toBeNull()
  })
})

test("a card gets the plays its game has now, and an unknown game stays as it was drawn", () => {
  const drawn = session()
  const [first] = drawn.candidates
  if (!first) throw new Error("the fixture has a card")
  const fresh = withFreshGames(
    drawn,
    new Map([
      [
        first.game.id,
        {
          ...first.game,
          averagePlaySeconds: 3_600,
          playCount: 7,
          timedPlayCount: 1,
        },
      ],
    ]),
  ) as BoardGamePickSession
  expect(fresh.candidates[0]).toMatchObject({
    game: { averagePlaySeconds: 3_600 },
    playCount: 7,
    verdict: first.verdict,
  })
  expect(withFreshGames(drawn, new Map())).toEqual(drawn)

  // Two titles of one pick were merged.
  const two = {
    ...drawn,
    candidates: [
      first,
      {
        ...first,
        game: { ...first.game, id: "quarry-duel" },
      },
    ],
  }
  expect(
    withFreshGames(
      two,
      new Map([["quarry-duel", first.game]]),
    ),
  ).toEqual(drawn)
})
