// Who is marked after a play. The people are invented.
import {
  afterEach,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest"

import { proposeClaims } from "./knownHow"

const claim = (personId: string) => ({
  confirmedAt: "2026-02-01T20:00:00.000Z",
  gameId: "harbour-lantern",
  personId,
})
const saved: string[] = []

beforeEach(() => {
  saved.length = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const { personId } = JSON.parse(String(init.body))
      if (personId === "removed")
        return Response.json(
          { error: "not on the roster: removed" },
          { status: 400 },
        )
      saved.push(personId)
      return Response.json({ knownHow: saved.map(claim) })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

test("only the people who had not said so are marked, and only they can be undone", async () => {
  expect(
    await proposeClaims({
      claims: [claim("ada")],
      gameId: "harbour-lantern",
      personIds: ["ada", "grace"],
    }),
  ).toEqual({
    created: ["grace"],
    failed: null,
    known: ["ada", "grace"],
  })
  expect(saved).toEqual(["grace"])
})

test("one claim that fails does not hide the others or take their Undo", async () => {
  const answer = await proposeClaims({
    claims: [],
    gameId: "harbour-lantern",
    personIds: ["ada", "removed", "grace"],
  })
  expect(answer).toMatchObject({
    created: ["ada", "grace"],
    known: ["ada", "grace"],
  })
  expect(answer.failed).toContain("not on the roster")
})
