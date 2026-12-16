# Person photos can sync from an external avatar service

- **Status:** Accepted
- **Date:** 2026-12-16
- **Type:** Product / storage / API
- **Supersedes:** In part, [A person's photo is QueuePilot's own, and it is a row in the book of record](2026-10-22-a-person-photo-is-a-row-in-the-book-of-record.md) (allows `person_photos` to be populated from an external avatar service when configured)
- **Superseded by:** —

## Decision

1. **Optional external pull via `QUEUEPILOT_AVATAR_BASE_URL`.** When set to a credential-free HTTP(S) URL (such as `https://avatars.example.com`), QueuePilot periodically pulls person portraits from that service into `person_photos` in `/config/queuepilot.sqlite` on startup, every `QUEUEPILOT_AVATAR_SYNC_INTERVAL_SECONDS` (default 600 seconds; `0` disables the timer), and on `POST /api/people/sync-photos`. When unset, QueuePilot's built-in photo upload workflow is unchanged.
2. **Every synced photo still passes through `normalizePersonPhoto`.** Downloaded bytes are validated by magic bytes (JPEG, PNG, or WebP), capped at `MAX_PHOTO_UPLOAD_BYTES`, center-cropped to 512 x 512, and re-encoded as EXIF/GPS-free WebP before being written to `person_photos`.
3. **Manifest-first with direct fallback and watermark tracking.** Sync reads `<base>/manifest.json` first (`{ avatars: { "<person-id>": { file, version } } }`) and downloads only entries whose version changed; if `manifest.json` answers 404, sync falls back to `<base>/<person-id>.webp` with `If-None-Match`. An additive table `person_photo_sync (person_id, source_tag, synced_at)` records the last imported upstream tag so repeated ticks never re-encode unchanged portraits, and so removing an avatar upstream only deletes synced photos (leaving locally uploaded ones alone). When configured, the external service is authoritative for every person it lists; uploading or removing a photo via `PUT`/`DELETE /api/people/:id/photo` clears that person's sync watermark so an upstream removal never deletes a locally uploaded photo. Transient network or 5xx errors never delete cached photos.
4. **No schema version bump and no client changes.** `person_photo_sync` is additive (`SCHEMA_VERSION` stays 9). `/api/people/:id/photo?v=<version>` and `/api/native/people/:id/avatar` keep serving from `person_photos`, so the web UI, native TV player, and downstream proxies need no change. `POST /api/people/sync-photos` is excluded from `undoSnapshot`.

## Context

Households that display family portraits across multiple apps (wall displays, dashboards, game-night helpers, and QueuePilot) benefit from storing canonical portraits in one shared static object store rather than having every other app depend on QueuePilot's uptime. At the same time, QueuePilot TV (`queuepilot-player`) refuses cross-host redirects to arbitrary origins and downstream consumers rely on QueuePilot's versioned `/api/people/:id/photo?v=<hash>` contract.

## Why

- **Pull into `person_photos` rather than redirecting:** Preserves QueuePilot's offline resilience, EXIF/GPS stripping, immutable `?v=` cache busting, and native TV compatibility with zero client changes.
- **Separate watermark table (`person_photo_sync`):** Prevents lossy WebP re-encoding loops across restarts when an external service stores an image whose raw hash differs from `sharp`'s re-encoded output, and separates externally synced rows from locally uploaded overrides.
- **Opt-in by env var:** Self-hosters without a shared avatar store keep the existing built-in upload flow untouched.

## Evidence

- `server/src/personPhotoSync.ts` — manifest sync, direct `<id>.webp` fallback, path-traversal guard, bounded reads, single-flight guard, and `startPersonPhotoSync()`.
- `server/src/personPhotoSync.test.ts` — unit tests covering manifest sync, skip-on-unchanged, outage preservation, update/removal without touching local uploads, and direct `If-None-Match` / 304 / 404 fallback.
- `server/src/routes/personPhotoRoutes.test.ts` — HTTP contract test for `POST /api/people/sync-photos` and `undoSnapshot` exclusion.
