/** No queue may have this id, because a start that says it is refused. */
export const RESERVED_SET_ID = "auto"

/**
 * The queue a start names, or null when it names none.
 *
 * `auto` used to mean "whichever queue fits the profile Plex is signed into". Nothing on this
 * side can read that profile while the player is idle, so a start that says it, or that says
 * nothing, is refused rather than guessed
 * (decision `2026-12-22-a-start-names-its-queue-and-set-auto-is-refused`).
 */
export function namedSet(set: unknown): string | null {
  // A template can turn an id made of digits into a number. No other type names a queue.
  const id =
    typeof set === "string" ||
    (typeof set === "number" && set)
      ? String(set).trim()
      : ""

  return id === "" || id === RESERVED_SET_ID ? null : id
}

/** What a start that names no queue is answered, on the state topic and by `/api/play`. */
export const NO_QUEUE_NAMED =
  "This start names no queue. Set 'auto' no longer picks one from the Plex profile, so give the card or button a queue's set id."
