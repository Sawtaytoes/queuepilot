// Optional background sync that pulls person photos from an external HTTP(S) avatar service
// into `person_photos` in `/config/queuepilot.sqlite`.
//
// Why pull into `person_photos` instead of redirecting browsers and TVs:
//   - Every image still passes through `normalizePersonPhoto` (magic-byte check, 512 x 512 WebP
//     re-encode, EXIF/GPS strip).
//   - QueuePilot Web, native TV clients (`/api/native/people/:id/avatar`), and downstream proxies
//     keep the exact same endpoints, `?v=<hash>` cache busting, and offline resilience.
//   - A transient outage of the external avatar service never blanks faces already cached in
//     `person_photos`.
import { createHash } from "node:crypto"
import {
  avatarBaseUrl,
  avatarSyncIntervalSeconds,
} from "./config.js"
import { errMessage } from "./errors.js"
import {
  MAX_PHOTO_UPLOAD_BYTES,
  normalizePersonPhoto,
} from "./personPhoto.js"
import { bookOfRecord } from "./store/db/open.js"
import {
  bumpPeopleVersion,
  listPeople,
} from "./store/db/people.js"
import {
  deletePersonPhoto,
  deletePersonPhotoSyncTag,
  photoVersionsByPerson,
  readPersonPhotoSyncTags,
  writePersonPhoto,
  writePersonPhotoSyncTag,
} from "./store/db/personPhotos.js"
import type { SqliteDatabase } from "./store/sqlite.js"

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const MAX_MANIFEST_BYTES = 1024 * 1024
const SAFE_RELATIVE_FILE =
  /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const VERSION_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

interface ManifestAvatarEntry {
  file: string
  version: string | null
}

export interface PersonPhotoSyncSummary {
  isConfigured: boolean
  isManifestUsed: boolean
  checked: number
  updated: number
  skipped: number
  removed: number
  failed: number
}

export interface SyncPersonPhotosOptions {
  baseUrl?: string
  fetch?: typeof fetch
  db?: SqliteDatabase
  timeoutMs?: number
}

/** Validate and normalize an external avatar service base URL. */
export function parseAvatarBaseUrl(
  raw: string | undefined,
): URL | null {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "")
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (
      parsed.protocol !== "https:" &&
      parsed.protocol !== "http:"
    ) {
      return null
    }
    if (parsed.username || parsed.password) return null
    return parsed
  } catch {
    return null
  }
}

function joinBasePath(
  base: URL,
  relativeFile: string,
): URL {
  const prefix = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`
  const resolved = new URL(
    relativeFile,
    `${base.origin}${prefix}`,
  )
  if (
    resolved.origin !== base.origin ||
    !resolved.pathname.startsWith(prefix)
  ) {
    throw new Error(
      `avatar path escapes base URL: ${relativeFile}`,
    )
  }
  return resolved
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number(
    response.headers.get("content-length") ?? "",
  )
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error(
      `response exceeds ${maxBytes} byte limit`,
    )
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) {
      throw new Error(
        `response exceeds ${maxBytes} byte limit`,
      )
    }
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done: isDone, value } = await reader.read()
      if (isDone) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(
          `response exceeds ${maxBytes} byte limit`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function parseManifest(
  raw: unknown,
): Map<string, ManifestAvatarEntry> | null {
  if (typeof raw !== "object" || raw === null) return null
  const avatarsRaw = (raw as { avatars?: unknown }).avatars
  if (
    typeof avatarsRaw !== "object" ||
    avatarsRaw === null ||
    Array.isArray(avatarsRaw)
  ) {
    return null
  }
  const entries = new Map<string, ManifestAvatarEntry>()
  for (const [personId, entry] of Object.entries(
    avatarsRaw,
  )) {
    if (typeof entry !== "object" || entry === null) {
      continue
    }
    const record = entry as {
      file?: unknown
      version?: unknown
      sha256?: unknown
    }
    if (
      typeof record.file !== "string" ||
      !SAFE_RELATIVE_FILE.test(record.file)
    ) {
      continue
    }
    let version: string | null = null
    if (
      typeof record.version === "string" &&
      VERSION_PATTERN.test(record.version)
    ) {
      version = record.version
    } else if (
      typeof record.sha256 === "string" &&
      VERSION_PATTERN.test(record.sha256)
    ) {
      version = record.sha256.slice(0, 16)
    }
    entries.set(personId, { file: record.file, version })
  }
  return entries
}

function sha256Prefix(bytes: Uint8Array): string {
  return createHash("sha256")
    .update(bytes)
    .digest("hex")
    .slice(0, 16)
}

let inFlightSync: Promise<PersonPhotoSyncSummary> | null =
  null

/**
 * Sync person photos from `QUEUEPILOT_AVATAR_BASE_URL` (or an explicit `baseUrl`) into
 * `person_photos`.
 *
 * When `<base>/manifest.json` is present, QueuePilot reads the roster of available portraits
 * once and downloads only people whose version changed. When `manifest.json` answers 404,
 * QueuePilot falls back to `<base>/<person-id>.webp` with `If-None-Match` conditional requests.
 * Transient network or 5xx errors never delete previously cached photos.
 */
export async function syncPersonPhotos(
  options: SyncPersonPhotosOptions = {},
): Promise<PersonPhotoSyncSummary> {
  const isCustomRun =
    options.baseUrl !== undefined ||
    options.fetch !== undefined ||
    options.db !== undefined
  if (!isCustomRun && inFlightSync) return inFlightSync

  const run = performSync(options)
  if (isCustomRun) return run

  inFlightSync = run
  try {
    return await run
  } finally {
    inFlightSync = null
  }
}

async function performSync(
  options: SyncPersonPhotosOptions,
): Promise<PersonPhotoSyncSummary> {
  const rawBase =
    options.baseUrl !== undefined
      ? options.baseUrl
      : avatarBaseUrl()
  const base = parseAvatarBaseUrl(rawBase)
  if (!base) {
    return {
      checked: 0,
      failed: 0,
      isConfigured: false,
      isManifestUsed: false,
      removed: 0,
      skipped: 0,
      updated: 0,
    }
  }

  const fetchFn = options.fetch ?? fetch
  const db = options.db ?? bookOfRecord()
  const timeoutMs =
    options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const people = listPeople(db)
  if (people.length === 0) {
    return {
      checked: 0,
      failed: 0,
      isConfigured: true,
      isManifestUsed: false,
      removed: 0,
      skipped: 0,
      updated: 0,
    }
  }

  const existingVersions = photoVersionsByPerson(db)
  const syncTags = readPersonPhotoSyncTags(db)

  let manifest: Map<string, ManifestAvatarEntry> | null =
    null
  let isManifestUsed = false

  try {
    const manifestUrl = joinBasePath(base, "manifest.json")
    const manifestResponse = await fetchFn(manifestUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (manifestResponse.status === 200) {
      const rawBytes = await readBoundedBytes(
        manifestResponse,
        MAX_MANIFEST_BYTES,
      )
      const parsed = parseManifest(
        JSON.parse(rawBytes.toString("utf8")),
      )
      if (!parsed) {
        console.log(
          "[person-photo-sync] invalid manifest.json shape; skipping sync",
        )
        return {
          checked: 0,
          failed: 1,
          isConfigured: true,
          isManifestUsed: false,
          removed: 0,
          skipped: 0,
          updated: 0,
        }
      }
      manifest = parsed
      isManifestUsed = true
    } else if (manifestResponse.status === 404) {
      await manifestResponse.body?.cancel().catch(() => {})
    } else {
      await manifestResponse.body?.cancel().catch(() => {})
      console.log(
        `[person-photo-sync] manifest.json answered HTTP ${manifestResponse.status}; keeping cached photos`,
      )
      return {
        checked: 0,
        failed: 1,
        isConfigured: true,
        isManifestUsed: false,
        removed: 0,
        skipped: 0,
        updated: 0,
      }
    }
  } catch (error) {
    console.log(
      `[person-photo-sync] manifest.json fetch failed: ${errMessage(error)}`,
    )
    return {
      checked: 0,
      failed: 1,
      isConfigured: true,
      isManifestUsed: false,
      removed: 0,
      skipped: 0,
      updated: 0,
    }
  }

  let checked = 0
  let updated = 0
  let skipped = 0
  let removed = 0
  let failed = 0
  let hasRosterVersionChange = false

  for (const person of people) {
    checked += 1
    const existingVersion = existingVersions.get(person.id)
    const previousTag = syncTags.get(person.id)

    if (manifest !== null) {
      const entry = manifest.get(person.id)
      if (!entry) {
        if (previousTag !== undefined) {
          db.withTransaction(() => {
            const isDeleted = deletePersonPhoto(
              person.id,
              db,
            )
            deletePersonPhotoSyncTag(person.id, db)
            if (isDeleted) hasRosterVersionChange = true
          })
          removed += 1
        } else {
          skipped += 1
        }
        continue
      }

      const remoteTag = entry.version
        ? `manifest:${entry.version}`
        : null
      if (
        existingVersion !== undefined &&
        ((remoteTag !== null &&
          previousTag === remoteTag) ||
          (entry.version !== null &&
            existingVersion === entry.version))
      ) {
        if (
          remoteTag !== null &&
          previousTag !== remoteTag
        ) {
          writePersonPhotoSyncTag(
            { personId: person.id, sourceTag: remoteTag },
            db,
          )
        }
        skipped += 1
        continue
      }

      try {
        const assetUrl = joinBasePath(base, entry.file)
        const response = await fetchFn(assetUrl, {
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          failed += 1
          continue
        }
        const rawBytes = await readBoundedBytes(
          response,
          MAX_PHOTO_UPLOAD_BYTES,
        )
        const sourceTag =
          remoteTag ?? `sha256:${sha256Prefix(rawBytes)}`
        if (
          existingVersion !== undefined &&
          previousTag === sourceTag
        ) {
          skipped += 1
          continue
        }
        const normalized =
          await normalizePersonPhoto(rawBytes)
        db.withTransaction(() => {
          writePersonPhoto(
            {
              bytes: normalized.bytes,
              height: normalized.height,
              mime: normalized.mime,
              personId: person.id,
              version: normalized.version,
              width: normalized.width,
            },
            db,
          )
          writePersonPhotoSyncTag(
            { personId: person.id, sourceTag },
            db,
          )
        })
        if (normalized.version !== existingVersion) {
          hasRosterVersionChange = true
        }
        updated += 1
      } catch (error) {
        console.log(
          `[person-photo-sync] failed for ${person.id}: ${errMessage(error)}`,
        )
        failed += 1
      }
      continue
    }

    // Direct `<base>/<id>.webp` fallback when no manifest.json exists.
    try {
      const directFile = `${encodeURIComponent(person.id)}.webp`
      const assetUrl = joinBasePath(base, directFile)
      const headers: Record<string, string> = {}
      if (
        existingVersion !== undefined &&
        previousTag?.startsWith("etag:")
      ) {
        headers["If-None-Match"] = previousTag.slice(5)
      }
      const response = await fetchFn(assetUrl, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.status === 304) {
        await response.body?.cancel().catch(() => {})
        skipped += 1
        continue
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {})
        if (previousTag !== undefined) {
          db.withTransaction(() => {
            const isDeleted = deletePersonPhoto(
              person.id,
              db,
            )
            deletePersonPhotoSyncTag(person.id, db)
            if (isDeleted) hasRosterVersionChange = true
          })
          removed += 1
        } else {
          skipped += 1
        }
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        failed += 1
        continue
      }
      const rawBytes = await readBoundedBytes(
        response,
        MAX_PHOTO_UPLOAD_BYTES,
      )
      const etag = response.headers.get("etag")?.trim()
      const sourceTag = etag
        ? `etag:${etag}`
        : `sha256:${sha256Prefix(rawBytes)}`
      if (
        existingVersion !== undefined &&
        previousTag === sourceTag
      ) {
        skipped += 1
        continue
      }
      const normalized =
        await normalizePersonPhoto(rawBytes)
      db.withTransaction(() => {
        writePersonPhoto(
          {
            bytes: normalized.bytes,
            height: normalized.height,
            mime: normalized.mime,
            personId: person.id,
            version: normalized.version,
            width: normalized.width,
          },
          db,
        )
        writePersonPhotoSyncTag(
          { personId: person.id, sourceTag },
          db,
        )
      })
      if (normalized.version !== existingVersion) {
        hasRosterVersionChange = true
      }
      updated += 1
    } catch (error) {
      console.log(
        `[person-photo-sync] failed for ${person.id}: ${errMessage(error)}`,
      )
      failed += 1
    }
  }

  if (hasRosterVersionChange) {
    bumpPeopleVersion(db)
  }

  return {
    checked,
    failed,
    isConfigured: true,
    isManifestUsed,
    removed,
    skipped,
    updated,
  }
}

/**
 * Start non-blocking startup sync and periodic polling when `QUEUEPILOT_AVATAR_BASE_URL` is set.
 * Called from `index.ts` only — never from `buildServer()` — so tests start no background timers.
 */
export function startPersonPhotoSync(): {
  stop: () => void
} {
  const rawBase = avatarBaseUrl()
  if (!rawBase) return { stop: () => {} }
  const parsed = parseAvatarBaseUrl(rawBase)
  if (!parsed) {
    console.log(
      "[person-photo-sync] QUEUEPILOT_AVATAR_BASE_URL is not a valid credential-free HTTP(S) URL; disabled",
    )
    return { stop: () => {} }
  }

  const runOnce = () => {
    void syncPersonPhotos()
      .then((summary) => {
        if (
          summary.updated > 0 ||
          summary.removed > 0 ||
          summary.failed > 0
        ) {
          console.log(
            `[person-photo-sync] checked=${summary.checked} updated=${summary.updated} skipped=${summary.skipped} removed=${summary.removed} failed=${summary.failed}`,
          )
        }
      })
      .catch((error: unknown) => {
        console.log(
          `[person-photo-sync] sync error: ${errMessage(error)}`,
        )
      })
  }

  runOnce()
  const intervalSeconds = avatarSyncIntervalSeconds()
  if (intervalSeconds <= 0) return { stop: () => {} }

  const timer = setInterval(runOnce, intervalSeconds * 1000)
  timer.unref()
  return {
    stop: () => {
      clearInterval(timer)
    },
  }
}
