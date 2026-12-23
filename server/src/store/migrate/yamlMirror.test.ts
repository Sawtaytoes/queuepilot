// THE IMPORT WHILE A MIRROR WRITE IS UNDER WAY, with the rows as the store and the mirror on.
//
// A store commits its rows first and writes its YAML file after. Until that file lands it holds the
// OLD content, and a read must not take it for a hand edit and import it over the newer rows. A real
// hand edit, at any moment, must still come in.
//
// Every path is a fresh `mkdtemp`, set BEFORE the modules load. The fixture is invented.
import {
  existsSync,
  promises as fs,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import type { Document } from "yaml"

const dir = mkdtempSync(join(tmpdir(), "qp-mirror-"))
const pathOf = (source: string) =>
  join(dir, `${source}.yaml`)

process.env.QUEUES_PATH = pathOf("queues")
process.env.SETS_PATH = pathOf("sets")
process.env.GROUPS_PATH = pathOf("groups")
process.env.PENDING_PATH = pathOf("pending")
process.env.STORE_PATH = join(dir, "store.sqlite")
process.env.STORE_BACKEND = "sqlite"
delete process.env.STORE_YAML_MIRROR

const { store } = await import("../index.js")
const { importYaml } = await import("./yaml.js")
const { closeBookOfRecord } = await import("../db/open.js")

const setsText = (label: string) => `sets:
- id: bob
  label: ${label}
  kind: picks
  source: queue
  sections: [1]
`
const queuesText = (title: string) => `bob:
- {ratingKey: "111", title: ${title}}
`

const realRename = fs.rename.bind(fs)
const realWriteFile = fs.writeFile.bind(fs)

const signal = () => {
  let fire: () => void = () => {}
  const fired = new Promise<void>((resolve) => {
    fire = resolve
  })
  return { fire: () => fire(), fired }
}

/** Hold the rename that puts `source`'s new file in place. The other files are not held. */
const holdRename = (source: string) => {
  const reached = signal()
  const released = signal()
  vi.spyOn(fs, "rename").mockImplementation(
    async (from, to) => {
      if (to === pathOf(source)) {
        reached.fire()
        await released.fired
      }
      await realRename(from, to)
    },
  )
  return {
    isWaiting: reached.fired,
    release: released.fire,
  }
}

const label = () =>
  (store.sets.readSync() as { sets: { label: string }[] })
    .sets[0]?.label
const title = () =>
  (
    store.queues.readSync() as {
      bob: { title: string }[]
    }
  ).bob[0]?.title
const copies = () =>
  existsSync(join(dir, "store-imports"))
    ? readdirSync(join(dir, "store-imports")).length
    : 0

const edited = async (
  read: () => Promise<Document>,
  path: unknown[],
  value: string,
) => {
  const doc = await read()
  doc.setIn(path, value)
  return doc
}
const saveLabel = async (value: string) =>
  store.sets.writeDoc(
    await edited(
      store.sets.readDoc,
      ["sets", 0, "label"],
      value,
    ),
  )
const saveTitle = async (value: string) =>
  store.queues.writeDoc(
    await edited(
      store.queues.readDoc,
      ["bob", 0, "title"],
      value,
    ),
  )

const savePending = (seenThrough: number) =>
  store.pending.write({
    dismissed: [],
    libraries: null,
    seen_through: seenThrough,
  })

beforeEach(() => {
  writeFileSync(pathOf("sets"), setsText("Old"))
  writeFileSync(pathOf("queues"), queuesText("Old"))
  writeFileSync(pathOf("groups"), "groups: []\n")
  writeFileSync(
    pathOf("pending"),
    'seen_through: 5\ndismissed:\n  - "460465"\n',
  )
  importYaml({ isForced: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  closeBookOfRecord()
  rmSync(dir, { recursive: true })
})

describe("a read while one store's file is still being written", () => {
  test("another store's finished write does not bring the old file back", async () => {
    const queueFile = holdRename("queues")
    const saving = saveTitle("New")
    await queueFile.isWaiting

    // The other store's file lands, and a read comes before that store has noted it.
    const before = copies()
    let seen: unknown
    vi.mocked(fs.rename).mockImplementationOnce(
      async (from, to) => {
        await realRename(from, to)
        seen = title()
      },
    )
    await saveLabel("New")
    expect(seen).toBe("New")
    expect(title()).toBe("New")
    expect(label()).toBe("New")

    queueFile.release()
    await saving
    expect(title()).toBe("New")
    expect(copies()).toBe(before)
    expect(
      readFileSync(pathOf("queues"), "utf8"),
    ).toContain("New")
  })

  test("a hand edit of another file comes in, and the old file does not", async () => {
    const queueFile = holdRename("queues")
    const saving = saveTitle("New")
    await queueFile.isWaiting

    writeFileSync(pathOf("sets"), setsText("By hand"))
    const during = { label: label(), title: title() }
    queueFile.release()
    await saving

    expect(during.title).toBe("New")
    expect(label()).toBe("By hand")
    expect(title()).toBe("New")
  })

  test("a hand edit that nobody read before the write ended comes in too", async () => {
    const queueFile = holdRename("queues")
    const saving = saveTitle("New")
    await queueFile.isWaiting

    writeFileSync(pathOf("sets"), setsText("By hand"))
    queueFile.release()
    await saving

    expect(label()).toBe("By hand")
    expect(title()).toBe("New")
  })

  test("a file that is written in place is not read half written", async () => {
    // `pending.yaml` has no temporary file: it is empty first, and then it has its text.
    const reached = signal()
    const released = signal()
    vi.spyOn(fs, "writeFile").mockImplementationOnce(
      async (file, text) => {
        await realWriteFile(file, "")
        reached.fire()
        await released.fired
        await realWriteFile(file, text)
      },
    )
    const saving = store.pending.write({
      dismissed: ["460465", "460345"],
      libraries: null,
      seen_through: 9,
    })
    await reached.fired
    const during = await store.pending.read()
    released.fire()
    await saving

    expect(during.dismissed).toEqual(["460465", "460345"])
    expect((await store.pending.read()).dismissed).toEqual([
      "460465",
      "460345",
    ])
  })
})

describe("two writes to the same file at the same time", () => {
  /** Hold the first write that arrives, and let every later one through. */
  const holdFirst = () => {
    const released = signal()
    vi.spyOn(fs, "writeFile").mockImplementationOnce(
      async (file, text) => {
        await released.fired
        await realWriteFile(file, text)
      },
    )
    return released
  }
  const seenInFile = () =>
    /seen_through: (\d+)/.exec(
      readFileSync(pathOf("pending"), "utf8"),
    )?.[1]

  test("the file ends with the newer one, also when the older one is slow", async () => {
    const first = holdFirst()
    const saving = [savePending(6), savePending(7)]
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    first.fire()
    await Promise.all(saving)

    expect(seenInFile()).toBe("7")
    expect((await store.pending.read()).seen_through).toBe(
      7,
    )
  })

  test("the older one does not come back when the newer one fails", async () => {
    const failure = signal()
    vi.spyOn(fs, "writeFile")
      .mockImplementationOnce(realWriteFile)
      .mockImplementationOnce(async () => {
        await failure.fired
        throw new Error("the disk is full")
      })
    const older = savePending(6)
    const newer = savePending(7)
    await older
    failure.fire()
    await expect(newer).rejects.toThrow("the disk is full")

    expect(seenInFile()).toBe("6")
    expect((await store.pending.read()).seen_through).toBe(
      7,
    )
  })
})

describe("a hand edit", () => {
  test("is still imported after our own writes, with a copy of the files", async () => {
    await saveTitle("New")
    await saveLabel("New")

    writeFileSync(
      pathOf("queues"),
      queuesText("Copied aside"),
    )
    expect(title()).toBe("Copied aside")
    expect(label()).toBe("New")
    expect(
      readdirSync(join(dir, "store-imports")).some((copy) =>
        readFileSync(
          join(dir, "store-imports", copy, "queues.yaml"),
          "utf8",
        ).includes("Copied aside"),
      ),
    ).toBe(true)
  })

  test("is imported when it came between two of our writes to other files", async () => {
    // `pending.write` reads nothing first, so nobody has seen the edit when it records its file.
    await savePending(6)
    writeFileSync(pathOf("queues"), queuesText("By hand"))
    await savePending(7)
    expect(title()).toBe("By hand")
    expect((await store.pending.read()).seen_through).toBe(
      7,
    )
  })

  test("is imported when it came right after our own write landed", async () => {
    vi.spyOn(fs, "rename").mockImplementationOnce(
      async (from, to) => {
        await realRename(from, to)
        writeFileSync(
          pathOf("queues"),
          queuesText("By hand"),
        )
      },
    )
    await saveTitle("New")
    expect(title()).toBe("By hand")
  })

  test("is imported when its size and time are those of the file before our write", async () => {
    const step = new Date("2026-01-01T00:00:00Z")
    await saveTitle("Old")
    await fs.utimes(pathOf("queues"), step, step)
    expect(title()).toBe("Old")

    await saveTitle("New")
    writeFileSync(
      pathOf("queues"),
      readFileSync(pathOf("queues"), "utf8").replace(
        "New",
        "Alt",
      ),
    )
    await fs.utimes(pathOf("queues"), step, step)
    expect(title()).toBe("Alt")
  })

  test("is imported after a write that failed, and the failed write is reported", async () => {
    vi.spyOn(fs, "writeFile").mockImplementation(() =>
      Promise.reject(new Error("the disk is full")),
    )
    await expect(saveTitle("New")).rejects.toThrow(
      "the disk is full",
    )
    vi.restoreAllMocks()

    writeFileSync(pathOf("queues"), queuesText("By hand"))
    expect(title()).toBe("By hand")
  })
})
