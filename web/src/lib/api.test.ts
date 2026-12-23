import { afterEach, expect, test, vi } from "vitest"

import {
  api,
  apiConditional,
  askUntilCurrent,
  forgetTag,
  markRead,
  NOT_MODIFIED,
} from "./api"

/**
 * NO ANSWER THAT IS OLDER THAN A WRITE MAY GO ON SCREEN. `fetch` is the only fake: the write
 * counter lives inside `api()`, so a mock of `api()` would test the mock.
 * (decision `2026-12-22-no-read-puts-back-what-the-page-has-written-since`)
 */
const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
  forgetTag("/api/queues")
})

const ok = (body: unknown = {}) => ({
  headers: new Headers(),
  json: () => Promise.resolve(body),
  ok: true,
  status: 200,
})

/** A `fetch` that answers when told to, one call at a time, in the order they were made. */
const heldFetch = () => {
  const answers: ((body?: unknown) => void)[] = []

  globalThis.fetch = (() =>
    new Promise((resolve) => {
      answers.push((body) => resolve(ok(body)))
    })) as unknown as typeof fetch

  return answers
}

const tick = () =>
  new Promise((resolve) => setTimeout(resolve, 0))

test("asks once when nothing is written", async () => {
  const answers = heldFetch()
  const read = askUntilCurrent(() =>
    api("GET", "/api/queues"),
  )

  answers[0]?.("first")

  expect(await read).toBe("first")
  expect(answers).toHaveLength(1)
})

test("asks again when a write starts while the answer is out", async () => {
  const answers = heldFetch()
  const read = askUntilCurrent(() =>
    api("GET", "/api/queues"),
  )
  const write = api("PATCH", "/api/queues/bob/order")

  answers[1]?.()
  await write
  answers[0]?.("before the write")
  await tick()
  answers[2]?.("after the write")

  expect(await read).toBe("after the write")
})

test("asks nothing while a write is open", async () => {
  const answers = heldFetch()
  const write = api("PATCH", "/api/queues/bob/order")
  const read = askUntilCurrent(() =>
    api("GET", "/api/queues"),
  )

  await tick()
  // The write alone. An answer asked for now could not be used.
  expect(answers).toHaveLength(1)
  expect(markRead().isOutdated()).toBe(true)

  answers[0]?.()
  await write
  await tick()
  answers[1]?.("after the write")

  expect(await read).toBe("after the write")
})

test("a write that hangs does not hold the page for good", async () => {
  vi.useFakeTimers()
  const answers = heldFetch()
  void api("PATCH", "/api/queues/bob/order")
  const read = askUntilCurrent(() =>
    api("GET", "/api/queues"),
  )

  await vi.advanceTimersByTimeAsync(29_000)
  expect(answers).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(2_000)
  answers[1]?.("the page")

  expect(await read).toBe("the page")

  // The write lands after all. An answer asked for before that does not know it.
  const late = markRead()
  answers[0]?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(late.isOutdated()).toBe(true)
})

test("an answer that breaks in the middle leaves no tag", async () => {
  const sentTags: (string | undefined)[] = []
  globalThis.fetch = ((
    _url: string,
    init?: { headers?: Record<string, string> },
  ) => {
    sentTags.push(init?.headers?.["If-None-Match"])

    return Promise.resolve({
      ...ok(),
      headers: new Headers({ ETag: "broken" }),
      json: () =>
        Promise.reject(new Error("connection lost")),
    })
  }) as unknown as typeof fetch

  const ask = () => apiConditional("/api/shelves")
  await expect(ask()).rejects.toThrow("connection lost")
  await expect(ask()).rejects.toThrow("connection lost")

  expect(sentTags).toEqual([undefined, undefined])
})

test("a write that fails still ends", async () => {
  globalThis.fetch = (() =>
    Promise.reject(
      new Error("offline"),
    )) as unknown as typeof fetch
  await expect(
    api("PATCH", "/api/queues/bob/order"),
  ).rejects.toThrow("offline")

  expect(markRead().isOutdated()).toBe(false)
})

test("a command that changes no queue makes no answer old", async () => {
  const answers = heldFetch()
  const read = askUntilCurrent(() =>
    api("GET", "/api/queues"),
  )
  // Starting a television can take many seconds. The page's posters do not wait for it.
  void api("POST", "/api/play")
  void api("POST", "/api/control")

  answers[0]?.("first")

  expect(await read).toBe("first")
})

test("a forgotten tag asks for the full answer again", async () => {
  const sentTags: (string | undefined)[] = []
  globalThis.fetch = ((
    _url: string,
    init?: { headers?: Record<string, string> },
  ) => {
    const sent = init?.headers?.["If-None-Match"]
    sentTags.push(sent)

    return Promise.resolve(
      sent === "one"
        ? { ok: false, status: 304 }
        : {
            ...ok("full"),
            headers: new Headers({ ETag: "one" }),
          },
    )
  }) as unknown as typeof fetch

  expect(await apiConditional("/api/queues")).toBe("full")
  expect(await apiConditional("/api/queues")).toBe(
    NOT_MODIFIED,
  )

  forgetTag("/api/queues")

  expect(await apiConditional("/api/queues")).toBe("full")
  expect(sentTags).toEqual([undefined, "one", undefined])
})
