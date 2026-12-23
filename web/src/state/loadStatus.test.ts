import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

import {
  getState,
  load,
  setState,
  setStatus,
} from "./store"

/**
 * WHAT THE STATUS LINE SAYS AROUND A PAGE LOAD.
 *
 * `load()` writes "Loading…" when it starts and "Ready" when it ends. Neither is worth more than a
 * result somebody is reading, and an error is what they lost: "Preview failed: …" came during the
 * load and turned into "Ready", and "Reorder failed: …" was replaced by the re-read that follows it.
 */
globalThis.document = {
  querySelector: () => null,
} as unknown as Document

const realFetch = globalThis.fetch

/** Every read is held until `release`. `isFailing` makes them fail then. */
const heldFetch = (isFailing = false) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })

  globalThis.fetch = (() =>
    held.then(() => {
      if (isFailing) throw new Error("no network")

      return {
        json: () =>
          Promise.resolve({ order: [], sets: {} }),
        ok: true,
      }
    })) as unknown as typeof fetch

  return () => release()
}

const line = () => getState().status.msg

beforeEach(() => {
  vi.useFakeTimers()
  setStatus("")
})

afterEach(() => {
  globalThis.fetch = realFetch
  setStatus("")
  setState({ data: null, reg: null })
  vi.useRealTimers()
})

describe("the status line around a page load", () => {
  test("says Loading… and then Ready when nobody else has written", async () => {
    const release = heldFetch()
    const pass = load()
    expect(line()).toBe("Loading…")

    release()
    await pass
    expect(line()).toBe("Ready")
  })

  test("keeps an error that came during the load", async () => {
    const release = heldFetch()
    const pass = load()
    setStatus("Preview failed: not reachable", "err")

    release()
    await pass
    expect(line()).toBe("Preview failed: not reachable")
  })

  test("keeps an error that came just before the load", async () => {
    const release = heldFetch()
    setStatus("Reorder failed: not reachable", "err")
    const pass = load()
    expect(line()).toBe("Reorder failed: not reachable")

    release()
    await pass
    expect(line()).toBe("Reorder failed: not reachable")
  })

  test("keeps a result too, which still goes away at its own time", async () => {
    const release = heldFetch()
    setStatus("Queue deleted", "ok")
    const pass = load()
    vi.advanceTimersByTime(3000)
    release()
    await pass
    expect(line()).toBe("Queue deleted")

    vi.advanceTimersByTime(1000)
    expect(line()).toBe("")
  })

  test("replaces a word about work in progress, which would otherwise stay", async () => {
    const release = heldFetch()
    setStatus("Removing…")
    const pass = load()
    expect(line()).toBe("Loading…")

    release()
    await pass
    expect(line()).toBe("Ready")
  })

  test("still says Loading… after four seconds of a slow load", async () => {
    const release = heldFetch()
    const pass = load()
    vi.advanceTimersByTime(9000)
    expect(line()).toBe("Loading…")

    release()
    await pass
    expect(line()).toBe("Ready")
    vi.advanceTimersByTime(4000)
    expect(line()).toBe("")
  })

  test("a load that fails says so, over an older message", async () => {
    const release = heldFetch(true)
    setStatus("Queue deleted", "ok")
    const pass = load()
    release()
    await pass
    expect(line()).toBe("Failed: no network")
  })

  test("a load that fails without an Error does not leave Loading… there", async () => {
    globalThis.fetch = (() =>
      Promise.reject(undefined)) as unknown as typeof fetch
    await load()
    expect(line()).toBe("Failed: undefined")
  })
})
