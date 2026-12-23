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
  /^\/api\/(play|control|tonight\/pick|board-games\/pick|board-games\/[^/]+\/boxes\/[^/]+\/art|tv-lock\/pin)$/

/** How many writes this page has started, ever, and the ones with no answer yet. */
let writes = 0
const openWrites = new Set<Promise<void>>()

/**
 * How long a write may stay without an answer before the page stops waiting for it. A write
 * whose connection hangs must not keep the posters off the page for good.
 */
const LONGEST_WRITE_MS = 30_000

export const isWriting = () => openWrites.size > 0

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
  const isMidWrite = isWriting()

  return {
    isOutdated: () => isMidWrite || writes !== writesBefore,
  }
}

/**
 * Ask until the answer is one this page has not written past. Without a write it asks once and
 * waits for nothing else. It asks again after a write that overtook the answer, so the page always
 * gets its full answer. While a write is open it does not ask, because it could not use the answer.
 */
export async function askUntilCurrent<T>(
  ask: () => Promise<T>,
): Promise<T> {
  for (;;) {
    while (isWriting()) await Promise.all(openWrites)

    const read = markRead()
    const answer = await ask()

    if (!read.isOutdated()) return answer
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
    let resolve = () => {}
    const ended = new Promise<void>((settle) => {
      resolve = settle
    })
    const end = () => {
      clearTimeout(timer)
      openWrites.delete(ended)
      resolve()
    }
    const timer = setTimeout(end, LONGEST_WRITE_MS)
    // An answer after all, when nobody waited for it any more. The file moved now, and not when
    // the write began, so it counts once again.
    const onAnswer = () => {
      if (!openWrites.has(ended)) writes += 1

      end()
    }
    openWrites.add(ended)
    void call.then(onAnswer, onAnswer)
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

  // The body first. A connection that breaks in the middle of it must not leave the tag of an
  // answer nobody read, because the next read would then get `304` for it.
  const answer = (await res.json()) as T
  const tag = res.headers.get("ETag")

  if (tag) etags.set(url, tag)
  else etags.delete(url)

  return answer
}

/**
 * Poster URL. The `?v=2` cache-buster is part of the 480x720 transcode decision
 * (`2026-07-21-shelf-ui-conventions`) — bump it if the proxy's size changes.
 */
export const thumbUrl = (ratingKey: string | number) =>
  `/api/thumb/${ratingKey}?v=2`
