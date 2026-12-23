import { listPeople } from "../store/db/people.js"

/**
 * Who is at the table, out of a request body, or why the body is refused.
 *
 * `personIds` is REQUIRED and must be an array. A field with a default is a field a caller can keep
 * forgetting, and that is how every old play came to name nobody
 * (decision `2026-08-25-a-play-cannot-be-logged-without-answering-who-played`). A person id that
 * resolves to nobody would write a row no screen can ever paint beside a name.
 */
export const parseTablePeople = (
  personIds: unknown,
): { personIds: string[] } | { error: string } => {
  if (!Array.isArray(personIds))
    return {
      error:
        "personIds[] required — say [] for a table nobody named",
    }
  const ids = personIds.map(String)
  const roster = new Set(
    listPeople().map((person) => person.id),
  )
  const unknown = ids.filter((id) => !roster.has(id))
  return unknown.length > 0
    ? {
        error: `not on the roster: ${unknown.join(", ")}`,
      }
    : { personIds: ids }
}
