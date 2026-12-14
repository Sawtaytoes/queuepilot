import { expect, test, vi } from "vitest"
import { defined } from "./defined.js"

vi.mock("./env.js", async (original) => ({
  ...(await original<typeof import("./env.js")>()),
  SHIELD_CLIENT_MACHINE_ID: "default-player",
  SHIELD_CLIENT_NAME: "Default TV",
  SHIELD_CLIENT_URI: "http://192.0.2.30:32500",
}))

import { _internals } from "./playback.js"

test("never substitutes default identity fields into an explicitly selected secondary player", () => {
  const target = _internals.configuredSessionTarget({
    id: "tv-two",
    name: "TV Two",
    machineIdentifier: "",
    uri: "http://192.0.2.31:32500",
    mode: "client",
    default: false,
  })
  expect(target).toEqual({
    name: "TV Two",
    machineIdentifier: null,
    uri: "http://192.0.2.31:32500",
  })
  expect(
    _internals.sessionBelongsTo(
      {
        Player: {
          machineIdentifier: "default-player",
          title: "Default TV",
        },
      },
      defined(target),
    ),
  ).toBe(false)
  expect(
    _internals.sessionBelongsTo(
      {
        Player: {
          machineIdentifier: "other-id",
          title: "TV Two",
        },
      },
      defined(target),
    ),
  ).toBe(true)
})

test("rejects a conflicting machine ID even when both players use the same display name", () => {
  const target = {
    name: "Shared TV name",
    machineIdentifier: "tv-two-player",
    uri: "http://192.0.2.31:32500",
  }
  expect(
    _internals.sessionBelongsTo(
      {
        Player: {
          machineIdentifier: "default-player",
          title: "Shared TV name",
        },
      },
      target,
    ),
  ).toBe(false)
  expect(
    _internals.sessionBelongsTo(
      {
        Player: {
          machineIdentifier: "tv-two-player",
          title: "Shared TV name",
        },
      },
      target,
    ),
  ).toBe(true)
})
