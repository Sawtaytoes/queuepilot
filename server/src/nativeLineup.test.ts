import {
  afterEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import { drawRandom, drawWithSeed } from "./drawRandom.js"
import {
  clearLineupSeeds,
  firstWindow,
  keptLineupSeed,
  lineupSeed,
  retireLineupSeed,
  SESSION_MAX_ITEMS,
  sessionWindow,
} from "./nativeLineup.js"

afterEach(() => {
  clearLineupSeeds()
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

describe("a queue's lineup seed", () => {
  test("is one per queue, kept for every read until it is retired", () => {
    expect(keptLineupSeed("mix")).toBeNull()
    const seed = lineupSeed("mix")
    expect(lineupSeed("mix")).toBe(seed)
    expect(keptLineupSeed("mix")).toBe(seed)
    expect(keptLineupSeed("other")).toBeNull()
    retireLineupSeed("mix", seed)
    expect(keptLineupSeed("mix")).toBeNull()
  })

  test("is new after it is retired", () => {
    vi.spyOn(Math, "random")
      .mockReturnValueOnce(0.25)
      .mockReturnValueOnce(0.5)
    const first = lineupSeed("mix")
    retireLineupSeed("mix", first)
    const second = lineupSeed("mix")
    expect(second).not.toBe(first)
    // A refill, an older plan, and a late report of the first sitting leave the new one alone.
    for (const stale of [null, undefined, first])
      retireLineupSeed("mix", stale)
    expect(lineupSeed("mix")).toBe(second)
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
