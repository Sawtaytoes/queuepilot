import { afterEach, expect, test } from "vitest"

import { api, forgetTag } from "../lib/api"
import type { QueuesResponse } from "../lib/types"
import { liveRefresh } from "./live"
import {
  getState,
  refreshHistorySnapshot,
  setState,
} from "./store"

/**
 * THE TWO READS THAT FOLLOW A CHANGE keep what the page has written since they asked.
 * (decision `2026-12-22-no-read-puts-back-what-the-page-has-written-since`)
 *
 * `fetch` is the fake, as in `revalidate.test.ts`, and for the reason given there.
 */
globalThis.document = {
  querySelector: () => null,
} as unknown as Document

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  forgetTag("/api/queues")
  forgetTag("/api/sets")
  setState({ data: null, reg: null })
})

const payload = (label: string) =>
  ({
    order: ["bob"],
    sets: { bob: { items: [], label } },
  }) as unknown as QueuesResponse

/**
 * A server whose queues never change after the first line of the test, so its tag stays the same.
 * `hold()` keeps the answers to `url` back until the function it returns is called.
 */
const fakeServer = () => {
  const held = new Map<string, Promise<void>>()
  const tagsSent: (string | null)[] = []

  globalThis.fetch = (async (
    url: string,
    init?: {
      headers?: Record<string, string>
      method?: string
    },
  ) => {
    const sent = init?.headers?.["If-None-Match"] ?? null

    if (url === "/api/queues") tagsSent.push(sent)

    await held.get(url)

    return sent === "same"
      ? { ok: false, status: 304 }
      : {
          headers: new Headers({ ETag: "same" }),
          json: () =>
            Promise.resolve(payload("other device")),
          ok: true,
          status: 200,
        }
  }) as unknown as typeof fetch

  return {
    hold: (url: string) => {
      const { promise, resolve } =
        Promise.withResolvers<void>()
      held.set(url, promise)

      return () => {
        held.delete(url)
        resolve()
      }
    },
    tagsSent,
  }
}

const labelOnScreen = () => getState().data?.sets.bob?.label

test("a dropped answer is asked for again in full", async () => {
  const { hold, tagsSent } = fakeServer()
  setState({ data: payload("mine") })

  const deliver = hold("/api/queues")
  const refresh = liveRefresh()
  // A write that moves no queue, so the tag of `/api/queues` stays what it was.
  await api("PATCH", "/api/people/ada", {})
  deliver()
  await refresh

  expect(labelOnScreen()).toBe("mine")

  await liveRefresh()

  expect(tagsSent).toEqual([null, null])
  expect(labelOnScreen()).toBe("other device")
})

test("nothing is asked for while a write is open", async () => {
  const { hold, tagsSent } = fakeServer()
  const deliver = hold("/api/queues/bob/order")
  const write = api("PATCH", "/api/queues/bob/order", {})

  await liveRefresh()
  expect(tagsSent).toEqual([])

  deliver()
  await write
  await liveRefresh()
  expect(tagsSent).toEqual([null])
})

test("a forced refresh that had to wait still gets the full answer", async () => {
  const { hold, tagsSent } = fakeServer()
  await liveRefresh()
  // A move that the server refused, so its tag stays the same and only a full answer puts the
  // tile back.
  setState({ data: payload("a move that failed") })

  const deliver = hold("/api/people/ada")
  const write = api("PATCH", "/api/people/ada", {})
  await liveRefresh({ isForced: true })
  deliver()
  await write
  await liveRefresh()

  expect(tagsSent).toEqual([null, null])
  expect(labelOnScreen()).toBe("other device")
})

test("the repaint after an undo does not put back a later move", async () => {
  const { hold } = fakeServer()
  setState({ data: payload("moved after the undo") })

  const deliver = hold("/api/shelves")
  const repaint = refreshHistorySnapshot()
  await api("PATCH", "/api/queues/bob/order", {})
  deliver()
  await repaint

  expect(labelOnScreen()).toBe("moved after the undo")
})
