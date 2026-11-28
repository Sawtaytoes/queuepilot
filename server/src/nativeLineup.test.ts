import { afterEach, describe, expect, test } from "vitest"
import {
  clearShownLineups,
  firstWindow,
  forgetShownLineup,
  rememberShownLineup,
  SESSION_MAX_ITEMS,
  SHOWN_LINEUP_MS,
  sessionWindow,
  takeShownLineup,
} from "./nativeLineup.js"
import type { BucketsResult } from "./types.js"

const draw = (...keys: string[]): BucketsResult =>
  ({
    play: keys.map((ratingKey) => ({ ratingKey })),
  }) as BucketsResult

afterEach(() => clearShownLineups())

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

describe("the draw the full queue showed", () => {
  test("is played once, by the next start", () => {
    rememberShownLineup("mix", draw("1", "2"), 1000)
    expect(
      takeShownLineup("mix", 2000)?.play.map(
        (item) => (item as { ratingKey: string }).ratingKey,
      ),
    ).toEqual(["1", "2"])
    expect(takeShownLineup("mix", 2000)).toBeNull()
  })

  test("expires, and is dropped when the queue changes", () => {
    rememberShownLineup("mix", draw("1"), 0)
    expect(
      takeShownLineup("mix", SHOWN_LINEUP_MS),
    ).toBeNull()
    rememberShownLineup("mix", draw("1"), 0)
    forgetShownLineup("mix")
    expect(takeShownLineup("mix", 1)).toBeNull()
  })

  test("is not used when it holds nothing to play, or for another queue", () => {
    rememberShownLineup("mix", draw(), 0)
    expect(takeShownLineup("mix", 1)).toBeNull()
    rememberShownLineup("mix", draw("1"), 0)
    expect(takeShownLineup("other", 1)).toBeNull()
  })
})
