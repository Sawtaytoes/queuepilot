/**
 * The one fetch wrapper, ported verbatim from `web/app.js`'s `api()`: the server
 * answers `{error}` on a failure, so a non-ok response is turned into a thrown
 * `Error` carrying that message and every call site does its own try/catch with a
 * toast. Keeping that shape means the error strings the user sees are unchanged.
 */
/**
 * COMMANDS, which change no queue: they start or steer something. Starting a television can take
 * many seconds, and no read of the queues waits for it or is out of date because of it.
 */
const COMMANDS =
  /^\/api\/(play|control|tonight\/pick|board-games\/pick|tv-lock\/pin)$/

/** How many writes this page has started, ever, and the ones with no answer yet. */
let writes = 0
const openWrites = new Set<Promise<unknown>>()

/**
 * Mark the moment a question is ASKED. Its answer describes the files as they were then, however
 * late it arrives. `isOutdated()` says whether this page has written since, or was still writing
 * at that moment. Such an answer must not go on screen: it would undo a move that the file kept.
 *
 * A write counts from its CALL, not from its answer. One that is still open is the same race one
 * beat earlier.
 */
export const markRead = () => {
  const writesBefore = writes
  const isWriting = openWrites.size > 0

  return {
    isOutdated: () => isWriting || writes !== writesBefore,
  }
}

/**
 * Ask until the answer is one this page has not written past. Without a write it asks once and
 * waits for nothing else. After one it lets the write end and asks again, so the page always gets
 * its full answer.
 */
export async function askUntilCurrent<T>(
  ask: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const read = markRead()
    const answer = await ask()

    if (!read.isOutdated()) return answer

    await Promise.allSettled(openWrites)
  }
}

export async function api<T = unknown>(
  method: string,
  url: string,
  body?: unknown,
): Promise<T> {
  const call = send<T>(method, url, body)

  if (method !== "GET" && !COMMANDS.test(url)) {
    writes += 1
    const end = () => openWrites.delete(call)
    openWrites.add(call)
    void call.then(end, end)
  }

  return call
}

async function send<T>(
  method: string,
  url: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(url, {
    body: body ? JSON.stringify(body) : undefined,
    headers: body
      ? { "Content-Type": "application/json" }
      : undefined,
    method,
  })

  if (!res.ok) {
    const payload = (await res
      .json()
      .catch(() => ({}))) as { error?: string }

    throw new Error(payload.error || res.statusText)
  }

  return (await res.json()) as T
}

/**
 * A sentinel `api()` returns for a 304 Not Modified, distinct from any real payload.
 * The SSE refresh path checks for it and skips `setState` entirely — no re-render, no
 * CLS, no gesture disruption. See `apiConditional`.
 */
export const NOT_MODIFIED = Symbol("not-modified")

/**
 * `/api/queues` now sends an ETag (`W/"<qmtime>-<smtime>-<generation>"`), so a GET
 * that carries the last-seen tag as `If-None-Match` comes back `304` with an empty
 * body whenever nothing changed — which is the common case for an SSE storm, where a
 * `now-playing` event fires but the queues didn't move. That makes an SSE-triggered
 * refresh nearly free instead of a full 2.7 s (pre-Phase-B) refetch.
 *
 * The last tag per URL lives in module state. A `304` returns `NOT_MODIFIED`; a `200`
 * records its new tag and returns the parsed body. The main `api()` above is left
 * untouched so every other call site is unchanged.
 */
const etags = new Map<string, string>()

/**
 * Forget a URL's tag, because its answer did not go on screen. With the tag kept, the next
 * conditional read says "nothing changed" about something the page never showed.
 */
export const forgetTag = (url: string) => {
  etags.delete(url)
}

export async function apiConditional<T = unknown>(
  url: string,
): Promise<T | typeof NOT_MODIFIED> {
  const prev = etags.get(url)
  const res = await fetch(url, {
    headers: prev ? { "If-None-Match": prev } : undefined,
    method: "GET",
  })

  if (res.status === 304) return NOT_MODIFIED

  if (!res.ok) {
    const payload = (await res
      .json()
      .catch(() => ({}))) as { error?: string }

    throw new Error(payload.error || res.statusText)
  }

  const tag = res.headers.get("ETag")

  if (tag) etags.set(url, tag)
  else etags.delete(url)

  return (await res.json()) as T
}

/**
 * Poster URL. The `?v=2` cache-buster is part of the 480x720 transcode decision
 * (`2026-07-21-shelf-ui-conventions`) — bump it if the proxy's size changes.
 */
export const thumbUrl = (ratingKey: string | number) =>
  `/api/thumb/${ratingKey}?v=2`
