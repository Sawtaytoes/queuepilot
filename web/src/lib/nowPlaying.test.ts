import { describe, expect, test } from "vitest"
import {
  isNowLive,
  isNowWaiting,
  isPlayingItem,
  nowPlayingText,
} from "./nowPlaying"
import type { QueueItem } from "./types"

describe("mixed-server now-playing attribution", () => {
  const local = {
    ratingKey: "42",
    type: "movie",
  } as QueueItem
  const shared = {
    ratingKey: "42",
    plexServer: "friend-server",
    type: "movie",
  } as QueueItem

  test("does not confuse matching rating keys on different servers", () => {
    const now = {
      now: {
        state: "playing",
        ratingKey: "42",
        plexServer: "friend-server",
      },
      set: "movies",
    }
    expect(isPlayingItem(now, local)).toBe(false)
    expect(isPlayingItem(now, shared)).toBe(true)
  })

  test("highlights neither entry when the source is ambiguous", () => {
    const now = {
      now: {
        state: "playing",
        ratingKey: "42",
        plexServer: "",
      },
      set: "movies",
    }
    expect(isPlayingItem(now, local)).toBe(false)
    expect(isPlayingItem(now, shared)).toBe(false)
  })
})

describe("a QueuePilot TV start with nothing on screen yet", () => {
  const nowIn = (state: string, title?: string) => ({
    now: {
      app: "queuepilot-tv",
      state,
      ...(title ? { title, showTitle: "A Show" } : {}),
    },
    set: "family",
  })

  test("waits in the bar without counting as playing", () => {
    for (const state of ["starting", "awaiting-pin"]) {
      expect(isNowWaiting(nowIn(state))).toBe(true)
      expect(isNowLive(nowIn(state))).toBe(false)
    }
    expect(isNowWaiting(nowIn("paused"))).toBe(false)
    // Plex's own states never wait.
    expect(
      isNowWaiting({
        now: { state: "starting" },
        set: null,
      }),
    ).toBe(false)
  })

  test("says what is starting, and where the PIN is asked", () => {
    expect(
      nowPlayingText(nowIn("awaiting-pin"), "Movies"),
    ).toBe("Enter the TV PIN on the TV to start Movies")
    expect(nowPlayingText(nowIn("starting"), null)).toBe(
      "Starting the queue",
    )
    expect(
      nowPlayingText(nowIn("starting", "One"), "Movies"),
    ).toBe("Starting A Show — One")
    expect(
      nowPlayingText(nowIn("playing", "One"), "Movies"),
    ).toBe("A Show — One")
  })
})
