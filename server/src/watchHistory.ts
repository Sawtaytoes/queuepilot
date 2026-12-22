import type { EntryValue, Start } from "./types.js"

export type WatchHistorySource = "provider" | "queue"

/** Tolerant read rule for hand-edited YAML. Anything unknown keeps the safe provider default. */
export function normalizeWatchHistory(
  value: unknown,
): WatchHistorySource | null {
  const source = String(value ?? "")
    .trim()
    .toLowerCase()
  return source === "provider" || source === "queue"
    ? source
    : null
}

/** The entry's explicit source. `start.history` is the compatibility read for the first model. */
export function storedEntryWatchHistory(
  value: EntryValue,
): WatchHistorySource | null {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    return null
  const direct = normalizeWatchHistory(value.watch_history)
  if (direct) return direct
  return normalizeWatchHistory(
    (value.start as Start | null | undefined)?.history,
  )
}

/** Entry override, then queue default, then the product default: provider history. */
export function effectiveWatchHistory(
  value: EntryValue,
  queueDefault: unknown,
): WatchHistorySource {
  return (
    storedEntryWatchHistory(value) ??
    normalizeWatchHistory(queueDefault) ??
    "provider"
  )
}

/**
 * `watch_history_profiles` — the Plex Home profiles whose plays made outside QueuePilot count
 * toward a queue's own watch history
 * (decision 2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles).
 *
 * An INCLUSIVE list of names, spelled the way `requires_profile` spells one. Tolerant read:
 * a lone string is one name, blanks and repeats drop, and anything else reads as no list at
 * all, which is the setting switched off. Never null — an empty list is off.
 */
export function normalizeWatchHistoryProfiles(
  value: unknown,
): string[] {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : []
  const names: string[] = []
  for (const item of items) {
    if (
      typeof item !== "string" &&
      typeof item !== "number"
    )
      continue
    const name = String(item).trim()
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}
