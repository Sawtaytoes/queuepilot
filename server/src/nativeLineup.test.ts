import {
  afterEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import { drawRandom, drawWithSeed } from "./drawRandom.js"
import {
  clearShownSeeds,
  firstWindow,
  nextShownOrder,
  rememberShownSeed,
  SESSION_MAX_ITEMS,
  SHOWN_LINEUP_MS,
  sessionWindow,
  shownSeed,
} from "./nativeLineup.js"

afterEach(() => {
  clearShownSeeds()
  vi.restoreAllMocks()
})

describe("the first window a session plays", () => {
  test("is the lineup cut to max_items, or the whole lineup without it", () => {
    expect(
      sessionWindow({ max_items: 2 }, [1, 2, 3, 4]),
    ).toEqual([1, 2])
    expect(sessionWindow({}, [1, 2, 3])).toEqual([1, 2, 3])
    expect(
      sessionWindow({ max_items: 0 }, [1, 2, 3]),
    ).toEqual([1, 2, 3])
    expect(
      sessionWindow({ max_items: "2" }, [1, 2, 3]),
    ).toEqual([1, 2, 3])
  })

  test("never holds more than a session's own cap", () => {
    const long = Array.from(
      { length: SESSION_MAX_ITEMS + 40 },
      (_, index) => index,
    )
    expect(firstWindow({}, long)).toHaveLength(
      SESSION_MAX_ITEMS,
    )
    expect(firstWindow({ max_items: 3 }, long)).toEqual([
      0, 1, 2,
    ])
  })
})

describe("the seed the full queue drew under", () => {
  test("is kept for that TV and that queue only", () => {
    const seed = rememberShownSeed("tv-a", "mix", 1, 1000)
    expect(shownSeed("tv-a", "mix", 2000)).toBe(seed)
    // Read again, not used up: a second start in the window draws the same way.
    expect(shownSeed("tv-a", "mix", 2000)).toBe(seed)
    expect(shownSeed("tv-b", "mix", 2000)).toBeNull()
    expect(shownSeed("tv-a", "other", 2000)).toBeNull()
    expect(shownSeed("", "mix", 2000)).toBeNull()
    expect(shownSeed(null, "mix", 2000)).toBeNull()
  })

  test("is not replaced by an older request that finishes later", () => {
    // The TV left the first page while it loaded, opened the queue again, and shows the second.
    const first = nextShownOrder()
    const second = nextShownOrder()
    const shownSecond = rememberShownSeed(
      "tv-a",
      "mix",
      second,
      10,
    )
    const discarded = rememberShownSeed(
      "tv-a",
      "mix",
      first,
      20,
    )
    expect(discarded).not.toBe(shownSecond)
    expect(shownSeed("tv-a", "mix", 30)).toBe(shownSecond)
  })

  test("expires, and a new full queue replaces it and drops expired ones", () => {
    rememberShownSeed("tv-a", "mix", 1, 0)
    expect(
      shownSeed("tv-a", "mix", SHOWN_LINEUP_MS),
    ).toBeNull()
    rememberShownSeed("tv-a", "old", 2, 0)
    const later = rememberShownSeed(
      "tv-a",
      "mix",
      3,
      SHOWN_LINEUP_MS,
    )
    expect(shownSeed("tv-a", "mix", SHOWN_LINEUP_MS)).toBe(
      later,
    )
    // "old" expired and was pruned; reading it at time 0 would still find it otherwise.
    expect(shownSeed("tv-a", "old", 0)).toBeNull()
  })
})

describe("a draw under a seed", () => {
  const drawThree = () =>
    Promise.resolve([
      drawRandom(),
      drawRandom(),
      drawRandom(),
    ])

  test("repeats for the same seed and differs for another", async () => {
    const first = await drawWithSeed(42, drawThree)
    expect(await drawWithSeed(42, drawThree)).toEqual(first)
    expect(await drawWithSeed(43, drawThree)).not.toEqual(
      first,
    )
    for (const value of first) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  test("stays inside its own call, across awaits and beside another draw", async () => {
    const drawAcrossAwaits = async () => {
      const values: number[] = []
      for (let step = 0; step < 3; step += 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, 1),
        )
        values.push(drawRandom())
      }
      return values
    }
    const alone = await drawWithSeed(7, drawAcrossAwaits)
    const [beside] = await Promise.all([
      drawWithSeed(7, drawAcrossAwaits),
      drawWithSeed(8, drawAcrossAwaits),
    ])
    expect(beside).toEqual(alone)
  })

  test("without a seed, is Math.random()", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.25)
    expect(await drawWithSeed(null, drawThree)).toEqual([
      0.25, 0.25, 0.25,
    ])
    expect(drawRandom()).toBe(0.25)
  })
})
