import type { ChannelMember, StartPoint } from "./types"

/**
 * Edits of a rule-based queue's member tiles.
 *
 * Every tile carries its stored entry (`raw`) and its place in the stored list (`index`), so
 * the list to save is always read off the tiles themselves. Reading it from a second copy is
 * what used to delete the wrong member: the copy and the tiles could be one save apart, and an
 * index from one then named a different member in the other.
 */

const isEntry = (
  raw: unknown,
): raw is Record<string, unknown> =>
  Boolean(raw) && typeof raw === "object"

/**
 * What a stored entry points at, whichever way it is written. The same rule as the server's
 * `entryKey`: a library key and a title that is only digits are different things, and so are a
 * collection and a show of the same name. An edit of a weight or a start does not change it.
 */
const nameOf = (raw: unknown) => {
  if (!isEntry(raw)) {
    const text = String(raw).trim()

    return /^\d+$/.test(text)
      ? `key:${text}`
      : `title:${text}`
  }

  if (raw.ratingKey != null)
    return `key:${String(raw.ratingKey)}`

  return raw.collection
    ? `title:Collection: ${String(raw.collection).trim()}`
    : `title:${String(raw.title).trim()}`
}

/** Whether a queue already has this entry. Titles are typed by hand, so case is ignored. */
export const hasMember = (
  tiles: ChannelMember[],
  raw: unknown,
) =>
  tiles.some(
    (tile) =>
      nameOf(tile.raw).toLowerCase() ===
      nameOf(raw).toLowerCase(),
  )

/** A plain stored value as an entry that can carry a weight or a start. */
const asEntry = (raw: unknown): Record<string, unknown> =>
  isEntry(raw)
    ? { ...raw }
    : /^\d+$/.test(String(raw))
      ? { ratingKey: String(raw) }
      : { title: String(raw) }

/** The list to save, in stored order. */
export const storedMembers = (tiles: ChannelMember[]) =>
  [...tiles]
    .sort((left, right) => left.index - right.index)
    .map((tile) => tile.raw)

/**
 * The tile on screen now for one a menu or a dialog was opened on. The grid can have been read
 * again since, so the object and its index can both be old. Null when that member is gone.
 */
export const findTile = (
  tiles: ChannelMember[],
  wanted: ChannelMember,
) => {
  const same = tiles.filter(
    (tile) => nameOf(tile.raw) === nameOf(wanted.raw),
  )
  // The same member twice, told apart by what else is stored with it.
  const stored = JSON.stringify(wanted.raw)
  const equal = same.filter(
    (tile) => JSON.stringify(tile.raw) === stored,
  )
  const candidates = equal.length ? equal : same

  return (
    candidates.find(
      (tile) => tile.index === wanted.index,
    ) ??
    candidates[0] ??
    null
  )
}

export const withoutTile = (
  tiles: ChannelMember[],
  gone: ChannelMember,
) =>
  tiles
    .filter((tile) => tile !== gone)
    .map((tile) =>
      tile.index > gone.index
        ? { ...tile, index: tile.index - 1 }
        : tile,
    )

/** A weight of 1 deletes the key, so an untouched entry keeps its plain shape on disk. */
export const withWeight = (
  tiles: ChannelMember[],
  changed: ChannelMember,
  weight: number,
) => {
  const raw = asEntry(changed.raw)

  if (weight > 1) raw.weight = weight
  else delete raw.weight

  return tiles.map((tile) =>
    tile === changed ? { ...tile, raw, weight } : tile,
  )
}

export const withStart = (
  tiles: ChannelMember[],
  changed: ChannelMember,
  start: StartPoint | null,
) => {
  const raw = asEntry(changed.raw)

  if (start) raw.start = start
  else delete raw.start

  return tiles.map((tile) =>
    tile === changed ? { ...tile, raw, start } : tile,
  )
}
