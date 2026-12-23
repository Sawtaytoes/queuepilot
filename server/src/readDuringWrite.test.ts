// A READ THAT ARRIVES WHILE A FILE IS BEING WRITTEN, with the YAML files as the store.
//
// `queues.listAll()` and `sets.getRegistry()` remember their last parse under the file's time and
// size. Two quick writes often get the same time — the clock behind it moves in steps of some
// milliseconds — and a new order has the same size. So the writer clears the memo itself. This suite
// is about a read BETWEEN that and the file landing: it must not put the old answer back for good.
//
// The rename is held open, and both writes get one file time, as they do in one step of that clock.
// Every path is a fresh `mkdtemp`, set BEFORE the modules load. The fixture is invented.
import {
  promises as fs,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

const dir = mkdtempSync(join(tmpdir(), "qp-read-write-"))
const setsPath = join(dir, "sets.yaml")
const queuesPath = join(dir, "queues.yaml")
const ONE_STEP = new Date("2026-01-01T00:00:00Z")

process.env.QUEUES_PATH = queuesPath
process.env.SETS_PATH = setsPath
process.env.GROUPS_PATH = join(dir, "groups.yaml")
process.env.PENDING_PATH = join(dir, "pending.yaml")
process.env.STORE_PATH = join(dir, "store.sqlite")
process.env.STORE_BACKEND = "yaml"

const queues = await import("./queues.js")
const sets = await import("./sets.js")
const history = await import("./history.js")

const realRename = fs.rename.bind(fs)

/** Hold the next rename. `isWaiting` resolves when the writer reaches it. */
const holdRename = () => {
  let release: () => void = () => {}
  let reached: () => void = () => {}
  const isReleased = new Promise<void>((resolve) => {
    release = resolve
  })
  const isWaiting = new Promise<void>((resolve) => {
    reached = resolve
  })
  vi.spyOn(fs, "rename").mockImplementationOnce(
    async (from, to) => {
      await fs.utimes(from, ONE_STEP, ONE_STEP)
      reached()
      await isReleased
      await realRename(from, to)
    },
  )
  return { isWaiting, release: () => release() }
}

beforeEach(async () => {
  writeFileSync(
    setsPath,
    `sets:
- id: bob
  label: Bob
  kind: picks
  source: queue
  sections: [1]
`,
  )
  writeFileSync(
    queuesPath,
    `bob:
- {ratingKey: "111", title: Copper}
- {ratingKey: "222", title: Kettle}
`,
  )
  // Once through the app's own writer, so that the next write changes the content and not the size.
  await sets.updateSet("bob", { sections: [1] })
  await queues.reorder("bob", ["rk:111", "rk:222"])
  await fs.utimes(setsPath, ONE_STEP, ONE_STEP)
  await fs.utimes(queuesPath, ONE_STEP, ONE_STEP)
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  rmSync(dir, { recursive: true })
})

const order = async () =>
  (await queues.listAll())
    .get("bob")
    ?.map((entry) => entry.key)

const sections = async () =>
  (await sets.getSet("bob"))?.sections

describe("a read while the file is being written", () => {
  test("does not bring the old order back after the write", async () => {
    const write = holdRename()
    const saving = queues.reorder("bob", [
      "rk:222",
      "rk:111",
    ])
    await write.isWaiting
    expect(await order()).toEqual(["rk:111", "rk:222"])

    write.release()
    await saving
    expect(await order()).toEqual(["rk:222", "rk:111"])
  })

  test("does not bring an old setting back after the write", async () => {
    const write = holdRename()
    const saving = sets.updateSet("bob", { sections: [2] })
    await write.isWaiting
    expect(await sections()).toEqual([1])

    write.release()
    await saving
    expect(await sections()).toEqual([2])
  })

  test("nor does a read that began before the end of the write and finished after it", async () => {
    const write = holdRename()
    const saving = queues.reorder("bob", [
      "rk:222",
      "rk:111",
    ])
    await write.isWaiting

    // The read has the old text in hand, and is held until the write is over.
    let finish: () => void = () => {}
    const isOver = new Promise<void>((resolve) => {
      finish = resolve
    })
    let hasRead: () => void = () => {}
    const isRead = new Promise<void>((resolve) => {
      hasRead = resolve
    })
    const oldText = await fs.readFile(queuesPath, "utf8")
    vi.spyOn(fs, "readFile").mockImplementationOnce(
      async () => {
        hasRead()
        await isOver
        return oldText
      },
    )
    const reading = queues.listAll()
    await isRead
    write.release()
    await saving
    finish()
    await reading

    expect(await order()).toEqual(["rk:222", "rk:111"])
  })

  test("an undo is seen at once, and not the order it took back", async () => {
    vi.spyOn(fs, "rename").mockImplementation(
      async (from, to) => {
        await fs.utimes(from, ONE_STEP, ONE_STEP)
        await realRename(from, to)
      },
    )
    await history.snapshot()
    await queues.reorder("bob", ["rk:222", "rk:111"])
    expect(await order()).toEqual(["rk:222", "rk:111"])

    await history.undo()
    expect(await order()).toEqual(["rk:111", "rk:222"])
  })
})
