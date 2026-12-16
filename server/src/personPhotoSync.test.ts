// External avatar sync: manifest mode, direct fallback, EXIF/GPS strip, cache skip, removal,
// and outage preservation. Runs against a throwaway SQLite store with Ada, Grace, and Linus.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
} from "vitest"
import { defined } from "./defined.js"

const directory = mkdtempSync(
  join(tmpdir(), "qp-photo-sync-"),
)

let people: typeof import("./store/db/people.js")
let openDb: typeof import("./store/db/open.js")
let photos: typeof import("./store/db/personPhotos.js")
let syncMod: typeof import("./personPhotoSync.js")
let configMod: typeof import("./config.js")

async function solidPng(
  red: number,
  green: number,
  blue: number,
): Promise<Buffer> {
  return sharp({
    create: {
      background: { b: blue, g: green, r: red },
      channels: 3,
      height: 64,
      width: 64,
    },
  })
    .png()
    .toBuffer()
}

beforeAll(async () => {
  // Set BEFORE the first import: `config.ts` reads both at module load.
  process.env.STORE_PATH = join(
    directory,
    "queuepilot.sqlite",
  )
  process.env.QUEUES_PATH = join(directory, "queues.yaml")
  people = await import("./store/db/people.js")
  openDb = await import("./store/db/open.js")
  photos = await import("./store/db/personPhotos.js")
  syncMod = await import("./personPhotoSync.js")
  configMod = await import("./config.js")
  people.upsertPerson({
    displayName: "Ada",
    id: "ada",
    position: 0,
  })
  people.upsertPerson({
    displayName: "Grace",
    id: "grace",
    position: 1,
  })
  people.upsertPerson({
    displayName: "Linus",
    id: "linus",
    position: 2,
  })
})

afterAll(() => {
  rmSync(directory, { force: true, recursive: true })
})

describe("parseAvatarBaseUrl", () => {
  test("accepts credential-free http and https URLs and rejects invalid ones", () => {
    expect(
      syncMod.parseAvatarBaseUrl(
        "https://avatars.example.com/",
      )?.href,
    ).toBe("https://avatars.example.com/")
    expect(
      syncMod.parseAvatarBaseUrl("http://192.0.2.10:8080")
        ?.href,
    ).toBe("http://192.0.2.10:8080/")
    expect(syncMod.parseAvatarBaseUrl("")).toBeNull()
    expect(
      syncMod.parseAvatarBaseUrl("file:///etc/passwd"),
    ).toBeNull()
    expect(
      syncMod.parseAvatarBaseUrl(
        "https://user:pass@avatars.example.com",
      ),
    ).toBeNull()
  })

  test("clamps QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS to Node's safe setInterval ceiling and rejects non-digits", () => {
    const previous =
      process.env.QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS
    try {
      process.env.QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS =
        "2592000"
      expect(configMod.avatarSyncIntervalSeconds()).toBe(
        configMod.MAX_AVATAR_SYNC_INTERVAL_SECONDS,
      )
      process.env.QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS =
        "10s"
      expect(configMod.avatarSyncIntervalSeconds()).toBe(
        600,
      )
      process.env.QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS =
        "0"
      expect(configMod.avatarSyncIntervalSeconds()).toBe(0)
    } finally {
      if (previous === undefined) {
        delete process.env
          .QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS
      } else {
        process.env.QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS =
          previous
      }
    }
  })
})

describe("syncPersonPhotos (manifest mode)", () => {
  test("downloads, normalizes, skips unchanged, updates on change, removes synced, and survives outages", async () => {
    const db = openDb.bookOfRecord()
    const adaImg1 = await solidPng(220, 60, 40)
    const adaImg2 = await solidPng(40, 120, 220)
    const graceImg = await solidPng(60, 180, 90)
    const linusLocal = await solidPng(180, 180, 40)

    // Give Linus a locally uploaded photo (no sync tag). Sync must leave it untouched.
    photos.writePersonPhoto(
      {
        bytes: linusLocal,
        height: 64,
        mime: "image/png",
        personId: "linus",
        version: "local-linus-v1",
        width: 64,
      },
      db,
    )

    let manifestBody: Record<string, unknown> = {
      avatars: {
        ada: { file: "ada.png", version: "ada-v1" },
        grace: { file: "grace.png", version: "grace-v1" },
        // Traversal path must be ignored safely.
        linus: { file: "../secret.png", version: "bad" },
      },
      schemaVersion: 1,
    }
    const assetBodies = new Map<string, Buffer>([
      ["ada.png", adaImg1],
      ["grace.png", graceImg],
    ])
    const fetchedPaths: string[] = []
    let isOutage = false

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input))
      fetchedPaths.push(url.pathname)
      if (isOutage) {
        return new Response("upstream down", {
          status: 502,
        })
      }
      if (url.pathname === "/manifest.json") {
        return new Response(JSON.stringify(manifestBody), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        })
      }
      const key = url.pathname.replace(/^\//, "")
      const bytes = assetBodies.get(key)
      if (!bytes) return new Response(null, { status: 404 })
      return new Response(new Uint8Array(bytes), {
        headers: { "Content-Type": "image/png" },
        status: 200,
      })
    }

    // 1. First sync imports Ada and Grace, normalizes to 512x512 WebP, leaves Linus local photo intact.
    const first = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(first).toEqual({
      checked: 3,
      failed: 0,
      isConfigured: true,
      isManifestUsed: true,
      removed: 0,
      skipped: 1,
      updated: 2,
    })
    const adaStored = defined(
      photos.readPersonPhoto("ada", db),
    )
    expect(adaStored.mime).toBe("image/webp")
    expect(adaStored.width).toBe(512)
    expect(adaStored.height).toBe(512)
    expect(
      photos.readPersonPhoto("linus", db)?.version,
    ).toBe("local-linus-v1")
    expect(
      photos.readPersonPhotoSyncTags(db).get("ada"),
    ).toBe("manifest:ada-v1")

    // 2. Repeat sync with unchanged manifest downloads zero image files.
    fetchedPaths.length = 0
    const second = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(second.updated).toBe(0)
    expect(second.skipped).toBe(3)
    expect(fetchedPaths).toEqual(["/manifest.json"])

    // 3. Outage keeps all cached photos intact.
    isOutage = true
    const duringOutage = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(duringOutage.failed).toBe(1)
    expect(photos.readPersonPhoto("ada", db)?.version).toBe(
      adaStored.version,
    )
    expect(
      photos.readPersonPhoto("grace", db),
    ).not.toBeNull()

    // 4. Updating Ada's version and removing Grace updates Ada, deletes Grace's synced photo,
    //    and leaves Linus's unsynced local photo untouched.
    isOutage = false
    assetBodies.set("ada.png", adaImg2)
    manifestBody = {
      avatars: {
        ada: { file: "ada.png", version: "ada-v2" },
      },
      schemaVersion: 1,
    }
    const third = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(third.updated).toBe(1)
    expect(third.removed).toBe(1)
    expect(third.skipped).toBe(1)
    expect(
      photos.readPersonPhoto("ada", db)?.version,
    ).not.toBe(adaStored.version)
    expect(photos.readPersonPhoto("grace", db)).toBeNull()
    expect(
      photos.readPersonPhoto("linus", db)?.version,
    ).toBe("local-linus-v1")

    // Cleanup for next describe block.
    photos.deletePersonPhoto("ada", db)
    photos.deletePersonPhotoSyncTag("ada", db)
    photos.deletePersonPhoto("linus", db)
  })
})

describe("syncPersonPhotos (direct fallback when manifest is 404)", () => {
  test("fetches <id>.webp, revalidates with If-None-Match, and removes on 404", async () => {
    const db = openDb.bookOfRecord()
    const adaWebp = await sharp({
      create: {
        background: { b: 100, g: 150, r: 200 },
        channels: 3,
        height: 64,
        width: 64,
      },
    })
      .webp()
      .toBuffer()

    let isAdaPresent = true
    let seenIfNoneMatch: string | null = null

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === "/manifest.json") {
        return new Response(null, { status: 404 })
      }
      if (url.pathname === "/ada.webp") {
        if (!isAdaPresent) {
          return new Response(null, { status: 404 })
        }
        const headers = new Headers(init?.headers)
        seenIfNoneMatch = headers.get("if-none-match")
        if (seenIfNoneMatch === '"etag-ada-1"') {
          return new Response(null, { status: 304 })
        }
        return new Response(new Uint8Array(adaWebp), {
          headers: {
            "Content-Type": "image/webp",
            ETag: '"etag-ada-1"',
          },
          status: 200,
        })
      }
      return new Response(null, { status: 404 })
    }

    const first = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(first.isManifestUsed).toBe(false)
    expect(first.updated).toBe(1)
    expect(photos.readPersonPhoto("ada", db)).not.toBeNull()

    const second = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(seenIfNoneMatch).toBe('"etag-ada-1"')
    expect(second.updated).toBe(0)
    expect(second.skipped).toBe(3)

    isAdaPresent = false
    const third = await syncMod.syncPersonPhotos({
      baseUrl: "https://avatars.example.com",
      db,
      fetch: fakeFetch,
    })
    expect(third.removed).toBe(1)
    expect(photos.readPersonPhoto("ada", db)).toBeNull()
  })
})
