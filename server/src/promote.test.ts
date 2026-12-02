// The pending lead (decision
// 2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched): a handoff
// spends no window, and a later scan spends it AS OF THE DISPATCH only once a handed-off item
// stops resolving. Over a real, throwaway book of record.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, beforeEach, expect, test } from "vitest"

let promote: typeof import("./promote.js")

const HOUR_MS = 3_600_000
const WINDOW_MS = 16 * HOUR_MS
const dispatch = new Date("2026-03-01T18:00:00Z")
const seconds = (at: Date) =>
  Math.floor(at.getTime() / 1000) * 1000

beforeAll(async () => {
  // Set BEFORE the first import: the store path is read when the book of record opens.
  process.env.STORE_PATH = join(
    mkdtempSync(join(tmpdir(), "qp-promote-")),
    "queuepilot.sqlite",
  )
  promote = await import("./promote.js")
})

beforeEach(async () => {
  await promote.clearSetLeads("s")
})

test("a handoff with handed-off items spends no window", async () => {
  await promote.recordHandoffLeads(
    "s",
    ["e"],
    { e: ["11", "12"] },
    dispatch,
  )
  expect(await promote.lastLedAt("s", "e")).toBeNull()
})

test("a handoff with no item list is stamped at the handoff, as before", async () => {
  await promote.recordHandoffLeads("s", ["e"], {}, dispatch)
  expect(
    (await promote.lastLedAt("s", "e"))?.getTime(),
  ).toBe(seconds(dispatch))
})

test("while every handed-off item still resolves, the entry may lead and the row stays", async () => {
  await promote.recordPendingLead(
    "s",
    "e",
    ["11", "12"],
    dispatch,
  )
  expect(
    await promote.canLeadAfterSettling(
      "s",
      "e",
      WINDOW_MS,
      ["11", "12", "13"],
    ),
  ).toBe(true)
  // The row survived the undelivered read: the item is watched later, and that read spends it.
  expect(
    await promote.settlePendingLead("s", "e", ["12", "13"]),
  ).toBe(true)
  expect(
    (await promote.lastLedAt("s", "e"))?.getTime(),
  ).toBe(seconds(dispatch))
})

test("a handed-off item that no longer resolves spends the window as of the dispatch", async () => {
  await promote.recordPendingLead(
    "s",
    "e",
    ["11"],
    dispatch,
  )
  expect(
    await promote.settlePendingLead("s", "e", ["12"]),
  ).toBe(true)
  expect(
    (await promote.lastLedAt("s", "e"))?.getTime(),
  ).toBe(seconds(dispatch))
  // Settled once: the row is gone, so a second read changes nothing.
  expect(
    await promote.settlePendingLead("s", "e", []),
  ).toBe(false)
})

test("a settle never moves a later stamp earlier", async () => {
  const later = new Date(dispatch.getTime() + HOUR_MS)
  await promote.recordLead("s", "e", later)
  await promote.recordPendingLead(
    "s",
    "e",
    ["11"],
    dispatch,
  )
  await promote.settlePendingLead("s", "e", [])
  expect(
    (await promote.lastLedAt("s", "e"))?.getTime(),
  ).toBe(seconds(later))
})

test("a ratingKey compares as a string, whichever type Plex sent", async () => {
  await promote.recordPendingLead(
    "s",
    "e",
    ["11"],
    dispatch,
  )
  expect(
    // A YAML `- 11` and Plex's older payloads both deliver numbers at runtime.
    await promote.settlePendingLead("s", "e", [
      11,
    ] as unknown as string[]),
  ).toBe(false)
})

test("clearing an entry or a set drops its pending lead too", async () => {
  await promote.recordPendingLead(
    "s",
    "e",
    ["11"],
    dispatch,
  )
  await promote.clearLead("s", "e")
  expect(
    await promote.settlePendingLead("s", "e", []),
  ).toBe(false)

  await promote.recordPendingLead(
    "s",
    "e",
    ["11"],
    dispatch,
  )
  // A pending lead is not a spent window, so the reset's count does not include it.
  expect(await promote.clearSetLeads("s")).toBe(0)
  expect(
    await promote.settlePendingLead("s", "e", []),
  ).toBe(false)
})
