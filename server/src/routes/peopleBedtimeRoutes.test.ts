// A person's bedtime over HTTP: set, normalize, refuse, clear, and survive a rename.
//
// decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time. The store's half is
// `store/db/people.test.ts`; this file is the contract the people editor sees. It runs against a
// throwaway book of record in a temp directory, never `/config`. The cast is Ada and Grace.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Hono } from "hono"
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
} from "vitest"

const directory = mkdtempSync(
  join(tmpdir(), "qp-person-bedtime-"),
)

let api: Hono

beforeAll(async () => {
  // Set BEFORE the first import: `config.ts` reads both at module load.
  process.env.STORE_PATH = join(
    directory,
    "queuepilot.sqlite",
  )
  process.env.QUEUES_PATH = join(directory, "queues.yaml")
  const { Hono } = await import("hono")
  const { peopleRoutes } = await import("./peopleRoutes.js")
  const people = await import("../store/db/people.js")

  const root = new Hono()
  root.route("/api", peopleRoutes())
  api = root

  for (const [position, name] of [
    "Ada",
    "Grace",
  ].entries()) {
    people.upsertPerson({
      displayName: name,
      id: name.toLowerCase(),
      position,
    })
  }
})

afterAll(async () => {
  const { closeBookOfRecord } = await import(
    "../store/db/open.js"
  )
  closeBookOfRecord()
  rmSync(directory, { force: true, recursive: true })
})

type Projected = {
  bedtime: string | null
  displayName: string
  id: string
}

const patch = async (
  id: string,
  body: unknown,
): Promise<{
  status: number
  body: { person?: Projected; error?: string }
}> => {
  const response = await api.request(`/api/people/${id}`, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "PATCH",
  })
  return {
    body: (await response.json()) as {
      person?: Projected
      error?: string
    },
    status: response.status,
  }
}

const roster = async (): Promise<Projected[]> =>
  (
    (await (await api.request("/api/people")).json()) as {
      people: Projected[]
    }
  ).people

describe("PATCH /api/people/:id with a bedtime", () => {
  test("nobody has a bedtime until one is set", async () => {
    expect(
      (await roster()).map(({ bedtime, id }) => ({
        bedtime,
        id,
      })),
    ).toEqual([
      { bedtime: null, id: "ada" },
      { bedtime: null, id: "grace" },
    ])
  })

  test("sets one, padded to HH:MM, and /people serves it", async () => {
    const answer = await patch("ada", { bedtime: "8:30" })
    expect(answer.status).toBe(200)
    expect(answer.body.person?.bedtime).toBe("08:30")
    const set = await patch("ada", { bedtime: "20:30" })
    expect(set.body.person?.bedtime).toBe("20:30")
    expect(
      (await roster()).find((person) => person.id === "ada")
        ?.bedtime,
    ).toBe("20:30")
    // Only the person named.
    expect(
      (await roster()).find(
        (person) => person.id === "grace",
      )?.bedtime,
    ).toBeNull()
  })

  test("a rename keeps the bedtime, and a bedtime keeps the name", async () => {
    const renamed = await patch("ada", {
      displayName: "Ada L.",
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.person).toMatchObject({
      bedtime: "20:30",
      displayName: "Ada L.",
    })
    const timed = await patch("ada", { bedtime: "21:00" })
    expect(timed.body.person).toMatchObject({
      bedtime: "21:00",
      displayName: "Ada L.",
    })
  })

  test("refuses a value that is not a time of day, and stores nothing", async () => {
    for (const bad of [
      "25:00",
      "24:00",
      "8:30 PM",
      "bedtime",
      "   ",
      2030,
      true,
      { hour: 20 },
      ["20:30"],
    ]) {
      const answer = await patch("ada", { bedtime: bad })
      expect(answer.status).toBe(400)
      expect(answer.body.error).toMatch(/time of day/)
    }
    expect(
      (await roster()).find((person) => person.id === "ada")
        ?.bedtime,
    ).toBe("21:00")
  })

  test("null or an empty string clears it", async () => {
    expect(
      (await patch("ada", { bedtime: null })).body.person
        ?.bedtime,
    ).toBeNull()
    await patch("ada", { bedtime: "20:30" })
    expect(
      (await patch("ada", { bedtime: "" })).body.person
        ?.bedtime,
    ).toBeNull()
  })

  test("a body with neither field is a 400, and an unknown person is a 404", async () => {
    expect((await patch("ada", {})).status).toBe(400)
    expect(
      (await patch("nobody", { bedtime: "20:30" })).status,
    ).toBe(404)
  })
})
