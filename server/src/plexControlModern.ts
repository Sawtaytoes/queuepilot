// Plex's new Android TV UI keeps Home, menus, picker and player in MainActivity.
// Activity changes no longer prove navigation: inspect resource IDs and focus.
import {
  ADB_MAX_PRESSES,
  ADB_PICKER_WAIT_SECONDS,
} from "./env.js"
import { isCancelled } from "./errors.js"
import type { CancelFlag } from "./types.js"

type Node = Record<string, string>
const ACCOUNT = "primary-navigation-account"
const SWITCH = "secondary-navigation-account-switch-user"
const TILE = /^switch-user-item-(\d+)$/
export const PLEX_SETUP_REQUIRED =
  "Plex setup required: finish this profile’s onboarding on the TV, then scan again."

export function isModernPlexOnboarding(
  nodes: Node[],
): boolean {
  return (
    nodes.some((node) =>
      node["resource-id"]?.startsWith(
        "whats-new-onboarding-",
      ),
    ) ||
    (nodes.some(
      (node) =>
        node["resource-id"] === "screen-all-libraries",
    ) &&
      nodes.some(
        (node) => node["content-desc"] === "Continue",
      ))
  )
}

/**
 * The new Plex UI's one activity, by its own name or by a launcher alias.
 *
 * Plex 2026.23.1 (seen on 2026-11-28) declares about twenty launcher aliases for
 * `tv.plex.app.MainActivity`, one per app icon (`.MainActivityDefault`, `.MainActivityNeon`, …).
 * A launch through the launcher or a `plex://` link focuses the ALIAS, so the window reports
 * `com.plexapp.android/.MainActivityDefault`. Matching only the target class sent every start
 * to the legacy picker walk, which looks for activities this Plex no longer has.
 */
const MODERN_PLEX_ACTIVITY =
  /^com\.plexapp\.android\/(?:tv\.plex\.app\.MainActivity|(?:com\.plexapp\.android)?\.MainActivity[A-Za-z]*)$/

export function isModernPlexActivity(
  activity: string | null | undefined,
): boolean {
  return MODERN_PLEX_ACTIVITY.test(activity ?? "")
}

function decode(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

function tiles(nodes: Node[]): Node[] {
  return nodes.filter(
    (node) =>
      TILE.test(node["resource-id"] || "") &&
      node["content-desc"]?.trim(),
  )
}

export function modernSelectedProfile(
  nodes: Node[],
): string | null {
  const focused = tiles(nodes).filter(
    (node) => node.focused === "true",
  )
  return focused.length === 1
    ? decode(focused[0]?.["content-desc"] || "").trim() ||
        null
    : null
}

// Count visible, enabled focus stops in the primary rail, rather than guessing a
// fixed menu order. Headers and separators occupy child indices but take no focus.
function accountDistance(
  nodes: Node[],
  focused: Node,
): number | null {
  const stops = nodes
    .filter(
      (node) =>
        node["resource-id"]?.startsWith(
          "primary-navigation-",
        ) &&
        node.focusable === "true" &&
        node.enabled !== "false",
    )
    .map((node) => {
      const bounds = node.bounds?.match(
        /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/,
      )
      return bounds
        ? {
            node,
            left: Number(bounds[1]),
            top: Number(bounds[2]),
            right: Number(bounds[3]),
          }
        : null
    })
  if (stops.some((stop) => !stop)) return null
  const ordered = stops
    .filter((stop) => stop != null)
    .sort((left, right) => left.top - right.top)
  const account = ordered.findIndex(
    ({ node }) => node["resource-id"] === ACCOUNT,
  )
  const current = ordered.findIndex(
    ({ node }) => node === focused,
  )
  if (account < 0 || current <= account) return null
  const path = ordered.slice(account, current + 1)
  if (
    path.some(
      (stop, index) =>
        stop.left !== path[0]?.left ||
        stop.right !== path[0]?.right ||
        (index > 0 && stop.top === path[index - 1]?.top),
    )
  )
    return null
  return current - account
}

/** A value, or a promise of it: adb answers asynchronously, a test stub may answer at once. */
type Awaitable<T> = T | Promise<T>

export interface ModernPlexIo {
  foreground(): Awaitable<string | null>
  dump(): Awaitable<string | null>
  parse(xml: string | null): Node[]
  press(key: string, count?: number): Promise<boolean>
  sameProfile(
    current: string,
    target: string,
  ): Promise<boolean>
  offset(
    current: string,
    target: string,
  ): Promise<number | null>
  playerActive?(): Awaitable<boolean>
  sleep?(ms: number): Promise<void>
}

export function createModernPlexControl(
  io: ModernPlexIo,
  options: {
    maxPresses?: number
    waitSeconds?: number
  } = {},
) {
  const maxPresses = options.maxPresses ?? ADB_MAX_PRESSES
  const waitMs =
    (options.waitSeconds ?? ADB_PICKER_WAIT_SECONDS) * 1000
  const sleep =
    io.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))

  async function read(): Promise<Node[] | null> {
    if (!isModernPlexActivity(await io.foreground()))
      return null
    const xml = await io.dump()
    // A human may leave Plex while uiautomator waits for an idle window.
    if (
      !xml ||
      !isModernPlexActivity(await io.foreground())
    )
      return null
    return io.parse(xml)
  }

  async function isPickerForeground(): Promise<boolean> {
    const nodes = await read()
    return nodes != null && tiles(nodes).length > 0
  }

  async function selectedProfile(): Promise<string | null> {
    const nodes = await read()
    return nodes ? modernSelectedProfile(nodes) : null
  }

  async function isOnboardingForeground(): Promise<boolean> {
    const nodes = await read()
    return nodes != null && isModernPlexOnboarding(nodes)
  }

  async function profileScreen(): Promise<{
    // eslint-disable-next-line @typescript-eslint/naming-convention -- returned as `adb.profileScreen()`, which an e2e stub writes by name
    onboarding: boolean
    // eslint-disable-next-line @typescript-eslint/naming-convention -- returned as `adb.profileScreen()`, which an e2e stub writes by name
    picker: boolean
  }> {
    const nodes = await read()
    return {
      onboarding:
        nodes != null && isModernPlexOnboarding(nodes),
      picker: nodes != null && tiles(nodes).length > 0,
    }
  }

  async function guardedPress(
    key: string,
    cancel: CancelFlag | null,
    guard: (nodes: Node[]) => Awaitable<boolean>,
    justRead: Node[] | null = null,
    count = 1,
  ): Promise<boolean> {
    if (isCancelled(cancel)) return false
    // Menu decisions are synchronous with their dump. Reuse that fresh tree instead of
    // waiting for a second idle-window dump; account alias lookups still require a re-read.
    const nodes = justRead ?? (await read())
    if (!isModernPlexActivity(await io.foreground()))
      return false
    if (
      !nodes ||
      !(await guard(nodes)) ||
      isCancelled(cancel)
    )
      return false
    return io.press(key, count)
  }

  async function openPicker(
    cancel: CancelFlag | null = null,
  ): Promise<Node[] | null> {
    const deadline = Date.now() + waitMs
    let presses = 0
    let backs = 0
    let homeBacks = 0
    while (Date.now() < deadline && presses < maxPresses) {
      if (isCancelled(cancel)) return null
      const nodes = await read()
      if (!nodes) return null
      if (isModernPlexOnboarding(nodes)) return null
      if (tiles(nodes).length) {
        const selected = modernSelectedProfile(nodes)
        if (selected) return nodes
        // On a fresh launch React Native can expose the picker before assigning focus.
        // Acquire it with a direction key; CENTER still requires a named focused tile.
        if (
          !(await guardedPress(
            "KEYCODE_DPAD_LEFT",
            cancel,
            (live) =>
              tiles(live).length > 0 &&
              !modernSelectedProfile(live),
            nodes,
          ))
        )
          return null
        presses += 1
        await sleep(350)
        continue
      }
      const focus = nodes.find(
        (node) => node.focused === "true",
      )
      const id = focus?.["resource-id"] || ""
      let key: string
      let count = 1
      if (id === SWITCH) key = "KEYCODE_DPAD_CENTER"
      else if (id === ACCOUNT) key = "KEYCODE_DPAD_RIGHT"
      else if (
        id.startsWith("primary-navigation-") ||
        id.startsWith("secondary-navigation-account-")
      ) {
        key = "KEYCODE_DPAD_UP"
        if (focus && id.startsWith("primary-navigation-"))
          count = Math.min(
            accountDistance(nodes, focus) ?? 1,
            maxPresses - presses,
          )
      } else if (
        nodes.some(
          (node) => node["resource-id"] === "screen-home",
        )
      ) {
        // Back from the player can leave focus in the narrow, collapsed navigation rail.
        const rightEdge = Number(
          focus?.bounds?.match(
            /^\[\d+,\d+\]\[(\d+),\d+\]$/,
          )?.[1],
        )
        if (rightEdge > 0 && rightEdge <= 32)
          key = "KEYCODE_DPAD_RIGHT"
        else if (
          focus &&
          !id.startsWith("secondary-navigation-") &&
          homeBacks < 1
        ) {
          // One BACK from any Home row tile opens the rail on Home, whatever the row and
          // column. LEFT costs a press and a dump per column, and a batched LEFT is not a
          // substitute: the row drops arrows that arrive while it scrolls (8 sent, 3 moved).
          // Only one BACK: a second one on Home could leave Plex, so a miss falls back to LEFT.
          key = "KEYCODE_BACK"
          homeBacks += 1
        } else key = "KEYCODE_DPAD_LEFT"
      } else if (
        (await io.playerActive?.()) &&
        nodes.every(
          (node) =>
            !node.text &&
            !node["content-desc"] &&
            (!node["resource-id"] ||
              [
                "android:id/content",
                "com.plexapp.android:id/action_bar_root",
              ].includes(node["resource-id"])),
        )
      ) {
        // Protected video exposes only blank root nodes. The active Plex media session
        // identifies this screen; a PIN/onboarding/unknown dialog has visible controls.
        key = "KEYCODE_MEDIA_STOP"
      } else if (
        nodes.some((node) =>
          node["resource-id"]?.startsWith("screen-"),
        ) &&
        backs < 3
      ) {
        key = "KEYCODE_BACK"
        backs += 1
      } else {
        // Unknown screens (including onboarding/PIN dialogs) receive no input.
        return null
      }
      console.log(
        `[adb] modern menu focus '${id || "content"}': ${count} ${key}`,
      )
      if (
        !(await guardedPress(
          key,
          cancel,
          async (live) =>
            !tiles(live).length &&
            (key !== "KEYCODE_MEDIA_STOP" ||
              (await io.playerActive?.()) === true) &&
            live.find((node) => node.focused === "true")?.[
              "resource-id"
            ] === focus?.["resource-id"],
          nodes,
          count,
        ))
      )
        return null
      presses += count
      await sleep(350)
    }
    return null
  }

  async function summonPicker(
    cancel: CancelFlag | null = null,
  ): Promise<[string | null, boolean]> {
    const nodes = await openPicker(cancel)
    const name = nodes && modernSelectedProfile(nodes)
    return [name, name != null]
  }

  async function switchTo(
    target: string,
    cancel: CancelFlag | null = null,
  ): Promise<[boolean, string]> {
    const deadline = Date.now() + waitMs
    let nodes = await openPicker(cancel)
    if (!nodes) {
      const live = await read()
      return [
        false,
        live && isModernPlexOnboarding(live)
          ? PLEX_SETUP_REQUIRED
          : "could not open the modern Plex profile picker",
      ]
    }
    for (
      let presses = 0;
      presses <= maxPresses && Date.now() < deadline;
    ) {
      if (isCancelled(cancel))
        return [false, "cancelled by a newer scan"]
      const current = nodes && modernSelectedProfile(nodes)
      if (!nodes || !current)
        return [
          false,
          "the modern Plex picker lost its focused profile",
        ]
      if (await io.sameProfile(current, target)) {
        // Re-read the exact tile before CENTER; a remembered profile is never proof.
        if (
          !(await guardedPress(
            "KEYCODE_DPAD_CENTER",
            cancel,
            (live) =>
              modernSelectedProfile(live) === current,
          ))
        )
          return [
            false,
            "profile selection changed before commit",
          ]
        const commitDeadline = Math.min(
          deadline,
          Date.now() + 8000,
        )
        while (Date.now() < commitDeadline) {
          if (isCancelled(cancel))
            return [false, "cancelled by a newer scan"]
          const live = await read()
          if (live && isModernPlexOnboarding(live))
            return [false, PLEX_SETUP_REQUIRED]
          // Require a signed-in navigation screen, not merely disappearance of the tiles.
          // A PIN prompt, launcher, unreadable dump or onboarding is not a successful pick.
          if (
            live &&
            !tiles(live).length &&
            live.some(
              (node) =>
                node["resource-id"] === "screen-home" ||
                node["resource-id"] ===
                  "primary-navigation-home",
            )
          ) {
            console.log(
              `[adb] modern picker committed '${current}'; signed-in navigation is visible`,
            )
            return [
              true,
              `selected '${current}' on the modern picker`,
            ]
          }
          await sleep(350)
        }
        return [
          false,
          `Plex did not accept '${current}' into its signed-in navigation`,
        ]
      }
      if (presses === maxPresses) break
      const focused = tiles(nodes).find(
        (node) => node.focused === "true",
      )
      const currentIndex = Number(
        focused?.["resource-id"]?.match(TILE)?.[1],
      )
      let step: number | null = null
      let targetTile: Node | null = null
      for (const tile of tiles(nodes)) {
        if (
          await io.sameProfile(
            decode(tile["content-desc"] || "").trim(),
            target,
          )
        ) {
          targetTile = tile
          step =
            Number(tile["resource-id"]?.match(TILE)?.[1]) -
            currentIndex
          break
        }
      }
      // Off-screen targets use the Home roster only as a direction hint and move one slot.
      // A visible target gives a measured distance; send those arrows in one input call.
      // Read back after every batch and still re-read the exact tile before CENTER.
      step ??= await io.offset(current, target)
      if (!step)
        return [
          false,
          `'${target}' is not reachable in the modern Plex picker`,
        ]
      const key =
        step > 0
          ? "KEYCODE_DPAD_RIGHT"
          : "KEYCODE_DPAD_LEFT"
      const count = targetTile
        ? Math.min(Math.abs(step), maxPresses - presses)
        : 1
      if (
        !(await guardedPress(
          key,
          cancel,
          (live) =>
            modernSelectedProfile(live) === current &&
            tiles(live).find(
              (tile) => tile.focused === "true",
            )?.["resource-id"] ===
              focused?.["resource-id"] &&
            (!targetTile ||
              tiles(live).some(
                (tile) =>
                  tile["resource-id"] ===
                    targetTile["resource-id"] &&
                  tile["content-desc"] ===
                    targetTile["content-desc"],
              )),
          null,
          count,
        ))
      )
        return [
          false,
          "the modern Plex picker changed before navigation",
        ]
      console.log(
        `[adb] modern picker from '${current}' toward '${target}': ${count} ${key}`,
      )
      presses += count
      await sleep(350)
      nodes = await read()
      if (nodes && modernSelectedProfile(nodes) === current)
        return [
          false,
          `the modern Plex picker did not move from '${current}'`,
        ]
    }
    return [
      false,
      `modern Plex profile switch exceeded its bounded navigation budget for '${target}'`,
    ]
  }

  return {
    isPickerForeground,
    isOnboardingForeground,
    profileScreen,
    selectedProfile,
    summonPicker,
    switchTo,
  }
}
