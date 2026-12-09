/**
 * One Plex read per path for the life of one guide row — decision
 * `2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time`.
 *
 * The engine reads Plex one path at a time and keeps no cache of its own (`engine/select.ts`
 * `findCollection`), so one draw can read the same collection list once per entry, and a short
 * row reads the queue's watch history twice: once for the draw and once to tell `queue` from
 * `more`. Measured on a household server, those repeats were up to a fifth of a row's time.
 *
 * A row is a snapshot of one moment, so a repeated read within it gives the answer the first
 * read gave. Each caller gets its own copy, so no caller can change what another one reads. A
 * failed read is not kept, so the next caller asks Plex again, as it did before.
 *
 * Only the guide uses it. A start and a scan read Plex fresh, as they always have.
 */

import type {
  PlexClient,
  PlexMediaContainer,
} from "./types.js"

export function plexReadSnapshot(
  client: PlexClient,
): PlexClient {
  const reads = new Map<
    string,
    Promise<PlexMediaContainer>
  >()
  return {
    container(path, token = null) {
      const key = `${token ?? ""}\n${path}`
      let read = reads.get(key)
      if (!read) {
        const started = Promise.resolve(
          client.container(path, token),
        )
        read = started
        reads.set(key, started)
        started.catch(() => {
          if (reads.get(key) === started) reads.delete(key)
        })
      }
      return read.then((answer) => structuredClone(answer))
    },
    accountToken: (uuid) => client.accountToken(uuid),
  }
}
