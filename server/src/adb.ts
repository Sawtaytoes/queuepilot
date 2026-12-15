// Public ADB control seam. Older Android TV Plex keeps its original adapter;
// the single-activity Plex UI uses a separate, accessibility-driven adapter.
// Transport, wake/launch and profile aliases are shared, not UI navigation.
import * as legacy from "./adbLegacy.js"
import { pauseAdbLock, withAdbLock } from "./adbLock.js"
import {
  adbTarget,
  deviceOperationCancelled,
  withDevice,
} from "./deviceScope.js"
import { ADB_ENABLED, PLAYBACK_MODE } from "./env.js"
import {
  createModernPlexControl,
  isModernPlexActivity,
  modernSelectedProfile,
} from "./plexControlModern.js"
import {
  modernQueueLink,
  plexOwnsMediaButtons,
} from "./plexPlaybackModern.js"
import type { CancelFlag, Device } from "./types.js"

export * from "./adbLegacy.js"

const modern = createModernPlexControl({
  foreground: legacy.foregroundActivity,
  dump: () =>
    legacy.run([
      "shell",
      "uiautomator dump /sdcard/queuepilot-ui.xml >/dev/null && cat /sdcard/queuepilot-ui.xml",
    ]),
  parse: legacy.parseUiNodes,
  // The modern adapter owns its settling delay; the transport sends one bounded batch.
  press: (key, count = 1) => legacy.press([key, count]),
  sameProfile: legacy.sameProfile,
  playerActive: async () =>
    plexOwnsMediaButtons(
      await legacy.run(["shell", "dumpsys media_session"]),
    ),
  offset: async (current, target) =>
    legacy.offsetBetween(
      await legacy.profileOrder(),
      current,
      target,
    ),
  // Its settling waits release the device's adb lock, as every adb sleep does (adbLock.ts).
  sleep: pauseAdbLock,
})

async function usesModernUi(): Promise<boolean> {
  return isModernPlexActivity(
    await legacy.foregroundActivity(),
  )
}

/** The QueuePilot TV app's package (tvAppStart.ts starts queues in it). */
export const TV_APP_PACKAGE =
  "dev.queuepilot.player.prototype"

/** Whether QueuePilot TV's player owns the media buttons, from `dumpsys media_session`. */
export function tvAppOwnsMediaButtons(
  dump: string | null,
): boolean {
  return (dump || "")
    .split("\n")
    .some((line) =>
      line
        .trim()
        .startsWith(
          `Media button session is ${TV_APP_PACKAGE}/`,
        ),
    )
}

/** Whether `device` is the one player ADB is configured for (null: that player). */
function isAdbPlayer(
  target: string,
  device: Device | null,
): boolean {
  // ADB is configured for one physical player. Never send another player's command here.
  if (!device) return true
  if (device.mode !== "client" || !device.uri) return false
  try {
    return (
      new URL(device.uri).hostname === target.split(":")[0]
    )
  } catch {
    return false
  }
}

/**
 * The ADB target a web-app command for `device` reaches, in the caller's device scope, or null
 * when the command is for another player. With Cast as the default, an untargeted command is
 * for the Cast receiver, which can be another TV than the Shield ADB reaches.
 */
export function tvAppPlayerTarget(
  device: Device | null,
): string | null {
  // The registry's default entry is the env-default Shield, which an untargeted start reaches
  // through ADB_TARGET even when the entry has no Companion URI.
  if (device?.default)
    return withDevice(null, () => tvAppPlayerTarget(null))
  const target = ADB_ENABLED ? adbTarget() : null
  if (
    !target ||
    (!device && PLAYBACK_MODE !== "client") ||
    !isAdbPlayer(target, device)
  )
    return null
  return target
}

/**
 * The web app's transport for a queue that QueuePilot TV plays: a card start hands the queue to
 * the TV app, so Plex is not playing it and Companion cannot stop it. Null when QueuePilot TV
 * is not in front on this player, so the caller controls Plex as before. Stop presses Home: the
 * app pauses a sitting and keeps it to resume, and cancels a start still preparing or asking for
 * the TV PIN, so nothing starts behind a dark TV (a media key could reach no player then). The
 * app moves to its next item from its own controls only.
 */
export function tvAppPlayerCommand(
  verb: "stop" | "pause" | "play" | "skipNext",
  device: Device | null = null,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string } | null> {
  if (device?.default)
    return withDevice(null, () =>
      tvAppPlayerCommand(verb, null),
    )
  if (!tvAppPlayerTarget(device))
    return Promise.resolve(null)
  // The foreground and media-session reads guard the key; nothing may press between them.
  return withAdbLock(() => tvAppPlayerCommandLocked(verb))
}

async function tvAppPlayerCommandLocked(
  verb: "stop" | "pause" | "play" | "skipNext",
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string } | null> {
  if (!(await legacy.connect())) return null
  if (
    !((await legacy.foregroundActivity()) || "").startsWith(
      `${TV_APP_PACKAGE}/`,
    )
  )
    return null
  if (verb === "skipNext")
    return {
      ok: false,
      error:
        "QueuePilot TV moves to its next item from its own controls",
    }
  // A media key reaches the app that owns the media buttons. QueuePilot TV owns them only while
  // it has a player; at its Home or its PIN prompt the key would reach the app played before.
  if (
    verb !== "stop" &&
    !tvAppOwnsMediaButtons(
      await legacy.run(["shell", "dumpsys media_session"]),
    )
  )
    return {
      ok: false,
      error: "QueuePilot TV is not playing anything",
    }
  const output = await legacy.run([
    "shell",
    `input keyevent ${{ stop: "KEYCODE_HOME", pause: "KEYCODE_MEDIA_PAUSE", play: "KEYCODE_MEDIA_PLAY" }[verb]}`,
  ])
  return output != null && !/Error:|Exception/.test(output)
    ? { ok: true }
    : {
        ok: false,
        error: "QueuePilot TV media control failed",
      }
}

export function usesModernPlayback(
  device: Device | null = null,
): Promise<boolean> {
  const target = ADB_ENABLED ? adbTarget() : null
  if (!target) return Promise.resolve(false)
  return withAdbLock(
    async () =>
      (await legacy.connect()) &&
      (await usesModernUi()) &&
      isAdbPlayer(target, device),
  )
}

export function playModernQueue(
  serverId: string,
  // Null when Plex built the playQueue without an id; `modernQueueLink` refuses it.
  queueId: string | number | null,
  offsetMs: number,
  ratingKey: string,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  return withAdbLock(() =>
    playModernQueueLocked(
      serverId,
      queueId,
      offsetMs,
      ratingKey,
    ),
  )
}

async function playModernQueueLocked(
  serverId: string,
  queueId: string | number | null,
  offsetMs: number,
  ratingKey: string,
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  if (deviceOperationCancelled())
    return {
      ok: false,
      error: "playback operation was replaced",
    }
  if (!(await usesModernPlayback()))
    return {
      ok: false,
      error: "new Plex UI is not foreground",
    }
  if (await modern.isOnboardingForeground())
    return {
      ok: false,
      error: "Plex profile setup is required on the TV",
    }
  const link = modernQueueLink(
    serverId,
    queueId,
    offsetMs,
    ratingKey,
  )
  // A new scan can keep the same account while replacing a running queue. The video
  // route applies its queue/offset on mount, so leave the current player first.
  if (
    plexOwnsMediaButtons(
      await legacy.run(["shell", "dumpsys media_session"]),
    )
  ) {
    const stopped = await modernPlayerCommand("stop")
    if (!stopped.ok) return stopped
    await pauseAdbLock(350)
    if (!(await usesModernPlayback()))
      return {
        ok: false,
        error:
          "Plex left foreground before starting the queue",
      }
  }
  // Link contains only validated identifiers, digits and percent-encoded URI data.
  if (deviceOperationCancelled())
    return {
      ok: false,
      error: "playback operation was replaced",
    }
  const output = await legacy.run([
    "shell",
    `am start -a android.intent.action.VIEW -p com.plexapp.android -d '${link}'`,
  ])
  return output != null && !/Error:|Exception/.test(output)
    ? { ok: true }
    : {
        ok: false,
        error: "Plex rejected the playback deep link",
      }
}

export function modernPlayerCommand(
  verb: "stop" | "pause" | "play" | "skipNext",
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  // The media-session read and the foreground check guard the key; nothing may press between.
  return withAdbLock(() => modernPlayerCommandLocked(verb))
}

async function modernPlayerCommandLocked(
  verb: "stop" | "pause" | "play" | "skipNext",
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches the device-command result that test mocks build without types
): Promise<{ ok: boolean; error?: string }> {
  if (deviceOperationCancelled())
    return {
      ok: false,
      error: "playback operation was replaced",
    }
  const dump = await legacy.run([
    "shell",
    "dumpsys media_session",
  ])
  if (
    !(await usesModernPlayback()) ||
    !plexOwnsMediaButtons(dump)
  ) {
    return {
      ok: false,
      error: "Plex does not own the active player controls",
    }
  }
  // cmd media_session dispatch sends an unattributed event which crashes Media3 on
  // some Android TV builds. Input injects the same attributed event as a real remote.
  const key = {
    stop: "KEYCODE_MEDIA_STOP",
    pause: "KEYCODE_MEDIA_PAUSE",
    play: "KEYCODE_MEDIA_PLAY",
    skipNext: "KEYCODE_MEDIA_NEXT",
  }[verb]
  const output = await legacy.run([
    "shell",
    `input keyevent ${key}`,
  ])
  return output != null && !/Error:|Exception/.test(output)
    ? { ok: true }
    : { ok: false, error: "Plex media control failed" }
}

// Each of these reads the foreground and then the screen; the lock keeps the pair together.

export function isPickerForeground(): Promise<boolean> {
  return withAdbLock(async () =>
    (await usesModernUi())
      ? modern.isPickerForeground()
      : legacy.isPickerForeground(),
  )
}

export function isOnboardingForeground(): Promise<boolean> {
  return withAdbLock(
    async () =>
      (await usesModernUi()) &&
      (await modern.isOnboardingForeground()),
  )
}

export function profileScreen(): Promise<{
  // eslint-disable-next-line @typescript-eslint/naming-convention -- an e2e stub writes this field by name
  onboarding: boolean
  // eslint-disable-next-line @typescript-eslint/naming-convention -- an e2e stub writes this field by name
  picker: boolean
}> {
  return withAdbLock(async () =>
    (await usesModernUi())
      ? modern.profileScreen()
      : {
          onboarding: false,
          picker: await legacy.isPickerForeground(),
        },
  )
}

export function selectedProfileFromXml(
  xml: string | null | undefined,
): string | null {
  return (
    modernSelectedProfile(legacy.parseUiNodes(xml)) ??
    legacy.selectedProfileFromXml(xml)
  )
}

export function selectedProfile(): Promise<string | null> {
  return withAdbLock(async () =>
    (await usesModernUi())
      ? modern.selectedProfile()
      : legacy.selectedProfile(),
  )
}

export function pickerReady(
  known: string | null = null,
): Promise<[boolean, string | null]> {
  return withAdbLock(async () => {
    if (!(await usesModernUi()))
      return legacy.pickerReady(known)
    const name = await modern.selectedProfile()
    return [name != null, name]
  })
}

export function summonPicker(
  cancel: CancelFlag | null = null,
  knownCurrent: string | null = null,
): Promise<[string | null, boolean]> {
  return withAdbLock(async () =>
    (await usesModernUi())
      ? modern.summonPicker(cancel)
      : legacy.summonPicker(cancel, knownCurrent),
  )
}

export function switchTo(
  target: string,
  cancel: CancelFlag | null = null,
  knownCurrent: string | null = null,
): Promise<[boolean, string]> {
  if (!ADB_ENABLED)
    return legacy.switchTo(target, cancel, knownCurrent)
  return withAdbLock(async () => {
    if (!(await legacy.connect()))
      return legacy.switchTo(target, cancel, knownCurrent)
    if (!(await usesModernUi()))
      return legacy.switchTo(target, cancel, knownCurrent)
    console.log(
      `[adb] using the modern Plex control adapter for '${target}'`,
    )
    return modern.switchTo(target, cancel)
  })
}
