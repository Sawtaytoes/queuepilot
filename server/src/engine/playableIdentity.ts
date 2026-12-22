/**
 * What makes two lineup picks the same playable item: one file on one server, played over the
 * same window. A Plex rating key is unique only inside one server, and two sections of one film
 * are two lines a queue may hold on purpose (decision `2026-09-01-an-entry-can-carry-an-id-…`).
 */
export function playableIdentity(item: {
  ratingKey: string | number
  plexServer?: string | null
  sectionStartMs?: number | null
  sectionEndMs?: number | null
}): string {
  return [
    item.plexServer ?? "",
    String(item.ratingKey),
    item.sectionStartMs ?? "",
    item.sectionEndMs ?? "",
  ].join("\n")
}
