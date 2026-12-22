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

/** What a stored entry points at. An edit of its weight or its start does not change this. */
const nameOf = (raw: unknown) =>
  isEntry(raw)
    ? String(raw.ratingKey ?? raw.title ?? raw.collection)
    : String(raw)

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

  return (
    same.find((tile) => tile.index === wanted.index) ??
    same[0] ??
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

/** Tiles for stored entries that the server has not resolved for us yet. */
export const unreadTiles = (
  stored: unknown[],
): ChannelMember[] =>
  stored.map((raw, index) => ({
    childCount: null,
    index,
    nextEp: null,
    ratingKey: null,
    raw,
    resolved: false,
    start: null,
    title: isEntry(raw)
      ? String(raw.title ?? nameOf(raw))
      : String(raw),
    type: null,
    year: null,
  }))
