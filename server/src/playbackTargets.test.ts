import { describe, expect, test } from "vitest"
import { parsePlaybackTargets } from "./playbackTargets.js"

const row = {
  id: "tv-two",
  name: "TV Two",
  uri: "http://192.0.2.31:32500",
  machine_identifier: "tv-two-player",
  adb_target: "192.0.2.31:5555",
}
describe("explicit playback targets", () => {
  test("keeps configured secondary players independent of discovery and the default", () => {
    expect(parsePlaybackTargets([row])).toEqual([
      {
        id: "tv-two",
        name: "TV Two",
        uri: row.uri,
        machineIdentifier: "tv-two-player",
        mode: "client",
        default: false,
        adbTarget: row.adb_target,
      },
    ])
    expect(parsePlaybackTargets(null)).toEqual([])
  })
  test.each([
    { ...row, id: "shield" },
    { ...row, id: "room/#" },
    { ...row, adb_target: "192.0.2.31:5555;reboot" },
    { ...row, adb_target: "192.0.2.30:5555" },
    { ...row, uri: "file:///etc/passwd" },
    { ...row, uri: "http://user:pass@192.0.2.31" },
  ])(
    "refuses invalid or misrouted deployment settings %j",
    (bad) =>
      expect(() => parsePlaybackTargets([bad])).toThrow(),
  )
  test("refuses duplicate identities", () => {
    expect(() => parsePlaybackTargets([row, row])).toThrow()
    expect(() =>
      parsePlaybackTargets([row, { ...row, id: "other" }]),
    ).toThrow()
  })
})
