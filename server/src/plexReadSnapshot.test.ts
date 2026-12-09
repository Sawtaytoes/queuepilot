import { describe, expect, test, vi } from "vitest"

import { defined } from "./defined.js"
import { plexReadSnapshot } from "./plexReadSnapshot.js"
import type { PlexMediaContainer } from "./types.js"

const plexWith = (
  answer: (path: string) => Promise<PlexMediaContainer>,
) => {
  const container = vi.fn(answer)
  return {
    container,
    client: {
      container,
      accountToken: vi.fn(async () => "fixture-account"),
    },
  }
}

describe("plexReadSnapshot", () => {
  test("reads each path once, and a read still in flight is shared", async () => {
    const plex = plexWith(async (path) => ({
      Metadata: [{ ratingKey: path }],
    }))
    const snapshot = plexReadSnapshot(plex.client)
    const [first, second] = await Promise.all([
      snapshot.container("/library/sections/1/collections"),
      snapshot.container("/library/sections/1/collections"),
    ])
    await snapshot.container(
      "/library/sections/1/collections",
    )
    await snapshot.container(
      "/library/metadata/7/allLeaves",
    )
    expect(plex.container.mock.calls).toEqual([
      ["/library/sections/1/collections", null],
      ["/library/metadata/7/allLeaves", null],
    ])
    expect(first).toEqual(second)
  })

  test("each caller gets its own copy", async () => {
    const plex = plexWith(async () => ({
      Metadata: [
        { ratingKey: "1", title: "Harbor Lights" },
      ],
    }))
    const snapshot = plexReadSnapshot(plex.client)
    const first = await snapshot.container(
      "/library/metadata/1",
    )
    defined(first.Metadata).reverse()
    defined(first.Metadata).push({ ratingKey: "2" })
    const second = await snapshot.container(
      "/library/metadata/1",
    )
    expect(second).toEqual({
      Metadata: [
        { ratingKey: "1", title: "Harbor Lights" },
      ],
    })
  })

  test("a read for another token is its own read", async () => {
    const plex = plexWith(async () => ({ Metadata: [] }))
    const snapshot = plexReadSnapshot(plex.client)
    await snapshot.container("/status/sessions/history/all")
    await snapshot.container(
      "/status/sessions/history/all",
      "fixture-grace",
    )
    await snapshot.container(
      "/status/sessions/history/all",
      "fixture-grace",
    )
    expect(plex.container.mock.calls).toEqual([
      ["/status/sessions/history/all", null],
      ["/status/sessions/history/all", "fixture-grace"],
    ])
  })

  test("a failed read is not kept, so the next caller asks Plex again", async () => {
    let isDown = true
    const plex = plexWith(async () => {
      if (isDown) throw new Error("Plex is down")
      return { Metadata: [{ ratingKey: "1" }] }
    })
    const snapshot = plexReadSnapshot(plex.client)
    await expect(
      snapshot.container("/library/metadata/1"),
    ).rejects.toThrow("Plex is down")
    isDown = false
    await expect(
      snapshot.container("/library/metadata/1"),
    ).resolves.toEqual({ Metadata: [{ ratingKey: "1" }] })
    expect(plex.container).toHaveBeenCalledTimes(2)
  })

  test("asks the client for account tokens", async () => {
    const plex = plexWith(async () => ({}))
    await expect(
      plexReadSnapshot(plex.client).accountToken("grace"),
    ).resolves.toBe("fixture-account")
    expect(plex.client.accountToken).toHaveBeenCalledWith(
      "grace",
    )
  })
})
