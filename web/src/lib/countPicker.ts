/**
 * Shared count-picker math: which numbers are presets, what a missing override
 * actually means, and whether a stored value is "this entry is different".
 *
 * The set owns a default (`episodes:` / `volumes:` on the queue). An entry that
 * says nothing follows that default — it must not render as 1 just because 1 is
 * the engine floor. A stored `1` is a real override when the set default is 2.
 */

/** The two numbers that always sit in the list, even when the default is neither. */
export const COUNT_PRESET_COMMON = [1, 2] as const

/**
 * A LINEUP's common answers, which are not an entry's.
 *
 * `length` counts whole items in one sitting, so 1 and 2 are not on the map at all: 12 is the
 * app default (four hours of half-hour shows, but only half an hour of shorts), 24 doubles it,
 * and 60 is what the Shorts card was set to by hand the night it ran dry. The env default
 * joins the list on its own when it is none of these, so it can still wear the Default chip.
 */
export const LINEUP_PRESET_COMMON = [12, 24, 60] as const

/**
 * An ORDERED queue's common answers. It counts ENTRIES, not items, so the numbers are small:
 * 1 is what every queue does today (the entry at the top, whole), and 8 is the owner's own
 * example of "play a few and stop". The kind's default joins the list when it is neither.
 */
export const SET_LENGTH_PRESETS = [1, 8] as const

/**
 * The common answers plus the current default when it is some other number (so a default of 3
 * is pickable rather than hiding behind Custom…).
 *
 * `common` is a parameter and not a constant because the picker is reused for counts that
 * live on different scales — an entry's batch and a channel's lineup — and offering "1 or 2
 * items in this evening's lineup" would be a control whose presets nobody can use.
 */
export function countPickerPresets(
  defaultValue?: number,
  common: readonly number[] = COUNT_PRESET_COMMON,
): number[] {
  const nums = new Set<number>(common)
  if (
    defaultValue != null &&
    Number.isInteger(defaultValue) &&
    defaultValue >= 1
  ) {
    nums.add(defaultValue)
  }
  return [...nums].sort((left, right) => left - right)
}

/**
 * A preset list as one string, so a hook can depend on the list's CONTENTS rather than on its
 * identity: a caller passing an inline `[12, 24, 60]` hands a fresh array every render.
 */
export function countPresetKey(
  presets: readonly number[],
): string {
  return presets.join()
}

/** The preset list that `countPresetKey` was made from. */
export function countPresetsFromKey(key: string): number[] {
  return key === "" ? [] : key.split(",").map(Number)
}

export function isCountPreset(
  value: number,
  defaultValue?: number,
  common: readonly number[] = COUNT_PRESET_COMMON,
): boolean {
  return countPickerPresets(defaultValue, common).includes(
    value,
  )
}

/** What actually queues: the entry's override, else the set, else the engine floor. */
export function effectiveCount(
  override: number | null | undefined,
  setDefault: number | null | undefined,
): number {
  return override ?? setDefault ?? 1
}

/** A stored number is an override, including 1 against a set default of 2. */
export function isCountOverride(
  override: number | null | undefined,
): override is number {
  return override != null
}

/**
 * Default playback length for a Picks queue's lane (`add_as`), matching the server's
 * `defaultFor`: priority plays 1 entry per sitting; random fills one lineup window.
 */
export function picksDefaultLength(
  addAs: "priority" | "random",
  lineupLength: number,
): number {
  return addAs === "random" ? lineupLength : 1
}

/**
 * Default playback length for a Rules pool's behavior, matching the server's `defaultFor`:
 * rewatch plays 1 item per sitting; progress fills one lineup window.
 */
export function rulesDefaultLength(
  behavior: "progress" | "rewatch",
  lineupLength: number,
): number {
  return behavior === "rewatch" ? 1 : lineupLength
}

/**
 * Move the modal's playback length to the new kind/behavior default only when it was still
 * following the old default. An explicit override (`8`, `"infinite"`, or a custom count) stays.
 */
export function followDefaultLength(
  current: number | "infinite",
  previousDefault: number,
  nextDefault: number,
): number | "infinite" {
  return current === previousDefault ? nextDefault : current
}
