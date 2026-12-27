// Drive the Shield's Plex profile picker over ADB, so a gated card can switch itself.
// A line-for-line port of queue_builder/adb.py (D5).
//
// `requires_profile` (and a card's explicit `profile`) blocks a scan until the Shield is
// signed into the right Plex Home profile. Without ADB the only way to satisfy that gate is a
// human walking to the TV and picking the profile. This module closes the loop: read the
// picker, press D-pad toward the target, commit.
//
// **The ADB press is never proof.** `uiautomator dump` reports what is on SCREEN, not who is
// signed IN — those are different questions, and only the PMS log answers the second (see
// profiles.js). So this module's job ends at "I pressed center on the right tile";
// `profiles.waitForProfile({ match })` remains the sole thing that clears a gate. A failure
// here is therefore never fatal — it just falls back to waiting for a human.
//
// Safety, because this injects key events into whatever is on the family TV:
//
// * Off unless `ADB_ENABLED`.
// * Every press batch is guarded by BOTH the foreground activity being Plex's
//   `PickUserActivity` AND a named selected tile being present in the dump. The picker is
//   transient — it vanishes the moment a profile is chosen — and pressing D-pad after that
//   injects into whatever Plex screen came up.
// * The press loop is hard-bounded (`ADB_MAX_PRESSES`) and bails the moment a press stops
//   moving the selection, which is how a non-wrapping end of the list shows up.
//
// Reading the selection: the dump carries several tiles, but only the selected one exposes
// its NAME, as a `com.plexapp.android:id/title_text` TextView. Roughly a dozen nodes carry
// `selected="true"` (it propagates down the selected tile's subtree), so the title_text
// resource-id is the anchor, not the selected attribute alone. The RecyclerView is
// virtualised, so the full profile list is NOT readable from a dump — hence `profileOrder()`
// derives it from plex.tv instead, always verified by read-back.
//
// Speed: `uiautomator dump` costs ~1.9s here and every other adb call is under 50ms, while
// `input` costs ~700ms per invocation regardless of how many keycodes it carries. So the
// whole design is "batch every press into one `input` call, and dump as rarely as possible".
//
// Implementation notes vs Python:
// * CLI is still the `adb` binary, not pure TCP — same trust/auth path as adb.py. It runs
//   through async `execFile`, so a dump no longer freezes HTTP, live updates, and MQTT; each
//   device's commands are serialized by `adbLock.ts`, which also keeps a guard read and the
//   press it guards together, exactly as the old `spawnSync` calls did.
// * Every sleep releases the device's lock (`pauseAdbLock`): those are the points where the old
//   synchronous code let other work run, and they stay the only ones.
// * Pure helpers (order index/offset, XML selection parse) are exported for offline unit tests.

import { execFile } from "node:child_process"
import {
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import {
  outsideAdbLock,
  pauseAdbLock,
  withAdbLock,
} from "./adbLock.js"
import {
  adbTarget,
  deviceOperationCancelled,
} from "./deviceScope.js"
import {
  ADB_BIN,
  ADB_ENABLED,
  ADB_KEY_PATH,
  ADB_MAX_PRESSES,
  ADB_PICKER_WAIT_SECONDS,
  ADB_PLEX_LAUNCH_WAIT_SECONDS,
  ADB_PROFILE_ORDER,
  ADB_PROFILE_ORDER_CACHE,
  ADB_PROFILE_ORDER_TTL,
  ADB_RESTART_TO_PICKER,
  ADB_TIMEOUT,
} from "./env.js"
import { errMessage, isCancelled } from "./errors.js"
import type { CancelFlag } from "./types.js"

const PICKER_ACTIVITY = "PickUserActivity"
const HOME_ACTIVITY = "HomeActivityTV"
const MODAL_ACTIVITY = "ListDualPaneModalActivity"
const PLEX_PKG = "com.plexapp.android"
export const TITLE_ID = `${PLEX_PKG}:id/title_text`
const DUMP_PATH = "/sdcard/queuepilot-ui.xml"

// How many BACK presses to spend getting from a player/detail screen to Home.
// Mutable so integration/unit tests can zero them (mirrors adb.py module-level knobs).
export const MAX_BACKS = 3
// The recycler animates the scroll; read back too fast and you sample mid-flight. Kept short
// because the ~1.9s dump that usually follows is itself far more settling time than the UI needs.
export const SETTLE = 0.35
// HomeActivityTV goes foreground before its hubs can take a D-pad press. Hold still this long
// before walking the sidebar, or the presses land on a screen that is still rendering.
export const HOME_SETTLE = 2.0
// How long to let the panel come up after a WAKEUP before re-reading the foreground.
export const WAKE_SETTLE = 1.0
// Attempts at Plex's own Switch-user route before falling back to a force-stop.
export const MAX_MENU_TRIES = 2

/**
 * One picker slot's aliases. `profileOrder()` returns a list of these — see its comment for
 * why the picker and plex.tv disagree on what to call the owner.
 */
type AliasGroup = string[]

/** What `asGroups()` accepts: the alias-group form, or the pre-alias flat list of names. */
type OrderLike =
  | readonly (string | readonly string[])[]
  | null
  | undefined

/** A key to press, or `[code, n]` to repeat it n times. */
type Keycode = string | [string, number]

/** `press()`'s optional trailing options object. */
interface PressOptions {
  /** Seconds to hold still after the batch lands, for when the NEXT thing is another press. */
  settle?: number
}

// Releases the device's adb lock while it waits; see adbLock.ts.
const sleep = (seconds: number): Promise<void> =>
  pauseAdbLock(seconds * 1000)

// isCancelled now comes from ./errors.js — it is the same isSet-then-is_set probe this
// module inlined (see CancelFlag in types.ts), so the duck-typing lives in one place.

// --- adb env / run ------------------------------------------------------------ //

function envForAdb(): NodeJS.ProcessEnv {
  // Point adb at the key the Shield already trusts.
  //
  // A key adb generates itself would be unauthorized, and accepting it needs an on-TV
  // prompt nobody is there to answer — so the authorized private key is mounted at
  // ADB_KEY_PATH instead.
  //
  // Getting adb to actually READ it takes all three of these. adb 1.0.41 (Debian trixie)
  // ignores ANDROID_USER_HOME and derives its key dir from $HOME — which is unset for the
  // container's 568:568 user, so it tries to mkdir '//.android' and dies before it ever
  // connects. HOME is therefore the load-bearing one; the other two cover newer adb
  // builds and a key kept somewhere other than <HOME>/.android.
  //
  // No filtering of undefined values: execFile's `env` option is typed `NodeJS.ProcessEnv`
  // (= `Dict<string>`, i.e. `string | undefined` per key), which is exactly what a
  // `process.env` spread is. Stripping the undefined entries would be a behaviour change for
  // nothing — Node already drops them when it builds the child's environment.
  const env: NodeJS.ProcessEnv = { ...process.env }
  const key = ADB_KEY_PATH
  if (key && existsSync(key)) {
    const keyDir = path.dirname(key)
    env.HOME = path.dirname(keyDir)
    env.ANDROID_USER_HOME = keyDir
    env.ADB_VENDOR_KEYS = key
  }
  return env
}

/** What one adb process did, in the shape `spawnSync` used to report it. */
interface AdbResult {
  /** The exit code; null when the process was killed or never ran. */
  status: number | null
  stdout: string
  stderr: string
  /** Set when adb did not finish on its own: it timed out, overflowed, or could not start. */
  error?: Error
}

// execFile's own message for a failed command quotes the WHOLE command line, which can carry
// a secret, so it is never logged. These name the failure the way spawnSync's did.
const failureMessage = (code: string): string =>
  `spawn ${ADB_BIN} ${code}`

/**
 * Run the adb binary WITHOUT blocking the event loop.
 *
 * `timeoutMs` kills it with SIGTERM, as spawnSync's `timeout` did, and `maxBuffer` bounds what
 * it may print. Every failure of the process is folded into the result; only a synchronous throw
 * from `execFile` itself (bad arguments) rejects, and every caller catches that.
 */
function execAdb(
  argv: string[],
  timeoutMs: number,
  maxBuffer = 1024 * 1024,
): Promise<AdbResult> {
  return new Promise((resolve) => {
    execFile(
      ADB_BIN,
      argv,
      {
        encoding: "utf8",
        env: envForAdb(),
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "")
        const err = String(stderr ?? "")
        if (!error) {
          resolve({ status: 0, stdout: out, stderr: err })
          return
        }
        if (
          error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ) {
          resolve({
            status: null,
            stdout: out,
            stderr: err,
            error: new Error(failureMessage("ENOBUFS")),
          })
          return
        }
        if (error.killed) {
          resolve({
            status: null,
            stdout: out,
            stderr: err,
            error: new Error(failureMessage("ETIMEDOUT")),
          })
          return
        }
        if (typeof error.code === "number") {
          resolve({
            status: error.code,
            stdout: out,
            stderr: err,
          })
          return
        }
        if (error.code == null) {
          // Killed by a signal nobody here sent: spawnSync reported that as status null.
          resolve({
            status: null,
            stdout: out,
            stderr: err,
          })
          return
        }
        // Could not start at all (ENOENT, EACCES): Node's message names only the binary.
        resolve({
          status: null,
          stdout: out,
          stderr: err,
          error: new Error(failureMessage(error.code)),
        })
      },
    )
  })
}

/**
 * Run an adb command. Resolves to stdout on success, null on any failure.
 *
 * Asynchronous, so a ~1.9 s dump no longer stalls HTTP, live updates, or MQTT. Commands for
 * one device still run one at a time and in the order they were asked for (`adbLock.ts`).
 */
export function run(
  args: string[],
  timeoutSec: number | null = null,
  // What the log shows for `args`: a caller that sends a secret passes a redacted copy.
  shownArgs: string[] = args,
): Promise<string | null> {
  return withAdbLock(async () => {
    const target = adbTarget()
    // Checked after the lock, too: an operation replaced while it queued sends nothing.
    if (!target || deviceOperationCancelled()) return null
    // Whole milliseconds: a fractional timeout is refused (ERR_OUT_OF_RANGE).
    const timeoutMs = Math.max(
      1,
      Math.round(
        (timeoutSec == null ? ADB_TIMEOUT : timeoutSec) *
          1000,
      ),
    )
    const shown = shownArgs.join(" ")
    // adb, or the shell on the device, may echo the command in its error output, so each
    // argument the log hides is hidden there too, before the output is shortened.
    const hidden = args.filter(
      (arg, index) => arg && arg !== shownArgs[index],
    )
    const redact = (text: string): string =>
      hidden.reduce(
        (redacted, arg) =>
          redacted.split(arg).join("<redacted>"),
        text,
      )
    try {
      const result = await execAdb(
        ["-s", target, ...args],
        timeoutMs,
        // maxBuffer: uiautomator dumps can be a few hundred KB.
        8 * 1024 * 1024,
      )
      if (result.error) {
        // A timeout (ETIMEDOUT), an overflow (ENOBUFS), or adb that could not start.
        console.log(
          `[adb] ${shown}: ${redact(result.error.message)}`,
        )
        return null
      }
      if (result.status !== 0) {
        const err = redact(result.stderr.trim()).slice(
          0,
          200,
        )
        console.log(
          `[adb] ${shown}: rc=${result.status} ${err}`,
        )
        return null
      }
      return result.stdout
    } catch (error) {
      console.log(
        `[adb] ${shown}: ${redact(errMessage(error))}`,
      )
      return null
    }
  })
}

/**
 * `get-state`'s answer, INCLUDING the words that arrive on a non-zero exit.
 *
 * `run()` cannot do this job: it maps rc != 0 to null, and `unauthorized` / `offline` both
 * exit non-zero. Those two are precisely what `connect()` has to tell apart from a Shield
 * that is off or off the network, so this reads stdout and stderr itself.
 *
 * Resolves to null only when adb could not be run at all.
 */
async function deviceState(): Promise<string | null> {
  const target = adbTarget()
  if (!target || deviceOperationCancelled()) return null
  try {
    const result = await execAdb(
      ["-s", target, "get-state"],
      ADB_TIMEOUT * 1000,
    )
    if (result.error) return null
    const text =
      `${result.stdout} ${result.stderr}`.toLowerCase()
    if (/\bunauthorized\b/.test(text)) return "unauthorized"
    if (/\boffline\b/.test(text)) return "offline"
    return result.stdout.trim() || null
  } catch (error) {
    console.log(
      `[adb] get-state ${adbTarget()}: ${errMessage(error)}`,
    )
    return null
  }
}

/**
 * `adb connect` then `get-state`. Null when adb itself could not run.
 *
 * `target` is `adbTarget()`, which `connect()` has already checked.
 */
async function connectOnce(
  target: string,
): Promise<string | null> {
  try {
    await execAdb(["connect", target], ADB_TIMEOUT * 1000)
  } catch (error) {
    console.log(
      `[adb] connect ${adbTarget()}: ${errMessage(error)}`,
    )
    return null
  }
  return deviceState()
}

/** Idempotent — 'already connected' is success. Resolves true if the device is up. */
export function connect(): Promise<boolean> {
  return withAdbLock(async () => {
    const target = adbTarget()
    if (!target || deviceOperationCancelled()) return false
    let state = await connectOnce(target)
    if (state === "device") return true

    // A WEDGED connection record, and the reason this retry exists. When the Shield reboots
    // (or its adbd restarts) the server keeps an entry for the target in `unauthorized` or
    // `offline`. `adb connect` is idempotent against that entry — it reports "already
    // connected" and never re-handshakes — so the wedge outlives every later attempt for the
    // whole life of the container. Observed 2026-08-22: 49 consecutive `device unauthorized`
    // failures, every profile-gated play dead, with a key the Shield still trusted. An
    // explicit disconnect is the only thing that drops the record and forces a new handshake.
    if (state === "unauthorized" || state === "offline") {
      console.log(
        `[adb] ${adbTarget()} is ${state}; dropping the stale record and re-handshaking`,
      )
      await disconnect()
      state = await connectOnce(target)
    }

    if (state !== "device")
      console.log(
        `[adb] ${adbTarget()} is ${state ?? "unreachable"}`,
      )
    return state === "device"
  })
}

/**
 * Forget the server's connection record for the target.
 *
 * Only `connect()` calls this, and only to clear a wedge. Do not call it to "tidy up" after
 * a command: the next call would pay a full handshake, and a disconnect during a picker walk
 * would strand it.
 */
async function disconnect(): Promise<void> {
  const target = adbTarget()
  if (!target || deviceOperationCancelled()) return
  try {
    await execAdb(
      ["disconnect", target],
      ADB_TIMEOUT * 1000,
    )
  } catch (error) {
    console.log(
      `[adb] disconnect ${adbTarget()}: ${errMessage(error)}`,
    )
  }
}

/**
 * The focused window's component, e.g. 'com.plexapp.android/...PickUserActivity'. `timeoutSec`
 * bounds the read (the adb default otherwise).
 */
export async function foregroundActivity(
  timeoutSec: number | null = null,
): Promise<string | null> {
  // No `grep -m1`: closing the pipe early makes dumpsys fail with a broken pipe, which
  // would surface as a command failure. Let it finish and take the first match here.
  const out = await run(
    ["shell", "dumpsys window | grep mCurrentFocus"],
    timeoutSec,
  )
  if (!out) return null
  const match = out.match(/(\S+\/\S+)\}/)
  return match ? (match[1] ?? null) : null
}

/**
 * Is Plex's profile picker the focused window right now? One ~50 ms `dumpsys` read.
 *
 * The picker is Plex — `foregroundActivity()` reports the package — but it is not a Plex that
 * will play: a Companion push that lands on it opens the player over the picker, and on a
 * cold room start that player was torn down five seconds later. The screen outranks any
 * remembered profile observation: a true "signed in as X" and a picker on screen are not
 * exclusive, which is exactly what the 2026-09-23 cold-start scan showed.
 */
export async function isPickerForeground(): Promise<boolean> {
  const act = (await foregroundActivity()) || ""
  return act.includes(PICKER_ACTIVITY)
}

/**
 * True if the Shield's display is awake, false if dozing/asleep, null if unreadable.
 *
 * Reads `dumpsys power` wakefulness (Awake / Dozing / Asleep / Dreaming) so ensurePlexOpen
 * can decide whether a WAKEUP must precede the Plex launch. A null (unreadable) is treated by
 * the caller as "not known-awake", i.e. wake to be safe.
 */
export async function isAwake(): Promise<boolean | null> {
  const out = await run([
    "shell",
    "dumpsys power | grep mWakefulness",
  ])
  if (!out) return null
  const match = out.match(/mWakefulness=(\w+)/)
  if (!match) return null
  return (match[1] ?? "").trim().toLowerCase() === "awake"
}

/**
 * Foreground the Shield's Plex app via its `plex://` deep link if it isn't already up.
 *
 * Unlike restartToPicker() this NEVER force-stops: if Plex is already foreground (playing
 * or on Home) it is left untouched, so a running movie is never interrupted. Best-effort —
 * returns true if Plex is (now) foreground, false if ADB is unreachable or Plex didn't come
 * up in time (the caller still tries; HA may have launched it).
 */
export function ensurePlexOpen(
  wait: number | null = null,
): Promise<boolean> {
  return withAdbLock(() => ensurePlexOpenLocked(wait))
}

async function ensurePlexOpenLocked(
  wait: number | null,
): Promise<boolean> {
  if (!(await connect())) return false
  let act = (await foregroundActivity()) || ""
  if (act.includes(PLEX_PKG)) return true
  // device_on transition: a dozing / screen-off Shield reports a null or screensaver
  // foreground, and `am start plex://` on a SLEEPING device does not bring Plex forward —
  // the launch queues behind the dream. WAKEUP is safe to send blind (it cannot select or
  // dismiss anything) and restores whatever was up behind the screensaver, so wake FIRST when
  // the device isn't already awake, then re-read (the wake alone may have brought Plex back).
  if ((await isAwake()) !== true || !act) {
    console.log(
      `[adb] Shield not awake (foreground '${act || "unknown"}'); sending WAKEUP`,
    )
    await press("KEYCODE_WAKEUP")
    await sleep(WAKE_SETTLE)
    act = (await foregroundActivity()) || ""
    if (act.includes(PLEX_PKG)) {
      console.log(
        "[adb] Plex is foreground after waking the Shield",
      )
      return true
    }
  }
  console.log(
    `[adb] Plex not foreground (on '${act || "unknown"}'); launching via plex://`,
  )
  if (
    (await run([
      "shell",
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      "plex://",
    ])) === null
  ) {
    return false
  }
  const waitS =
    wait == null ? ADB_PLEX_LAUNCH_WAIT_SECONDS : wait
  const deadline = Date.now() + waitS * 1000
  while (Date.now() < deadline) {
    if (deviceOperationCancelled()) return false
    if (
      ((await foregroundActivity()) || "").includes(
        PLEX_PKG,
      )
    ) {
      console.log("[adb] Plex is foreground")
      return true
    }
    await sleep(0.5)
  }
  console.log(
    "[adb] Plex did not reach the foreground in time",
  )
  return false
}

// --- UI dump / selection ------------------------------------------------------ //

/**
 * Parse attribute bags out of every `<node ...>` in a uiautomator dump.
 * No external XML dependency — the dump is a flat attribute soup we only need attrs from.
 */
export function parseUiNodes(
  xml: string | null | undefined,
): Record<string, string>[] {
  if (!xml) return []
  const cleaned = String(xml).replace(/\r/g, "").trim()
  const nodes: Record<string, string>[] = []
  const re = /<node\b([^>]*)\/?>/g
  for (const match of cleaned.matchAll(re)) {
    const attrs: Record<string, string> = {}
    const attrRe = /([\w:.-]+)="([^"]*)"/g
    for (const am of (match[1] ?? "").matchAll(attrRe)) {
      attrs[am[1] ?? ""] = am[2] ?? ""
    }
    nodes.push(attrs)
  }
  return nodes
}

/**
 * The NAME on the currently-highlighted picker tile from a dump string, or null.
 * Exported so unit tests can feed recorded fixtures without a device.
 */
export function selectedProfileFromXml(
  xml: string | null | undefined,
): string | null {
  for (const node of parseUiNodes(xml)) {
    const text = (node.text || "").trim()
    if (
      node["resource-id"] === TITLE_ID &&
      node.selected === "true" &&
      text
    ) {
      return text
    }
  }
  return null
}

function dumpXml(): Promise<string | null> {
  // Dump and cat are one shell invocation to save a round trip; `--compressed` is not
  // faster and drops the title_text nodes we need, so don't reach for it.
  return run([
    "shell",
    `uiautomator dump ${DUMP_PATH} >/dev/null && cat ${DUMP_PATH}`,
  ])
}

/** The NAME on the currently-highlighted picker tile, or null if not on the picker. */
export async function selectedProfile(): Promise<
  string | null
> {
  const xml = await dumpXml()
  if (!xml) return null
  try {
    return selectedProfileFromXml(xml)
  } catch (error) {
    console.log(
      `[adb] unparseable uiautomator dump: ${errMessage(error)}`,
    )
    return null
  }
}

/**
 * (isReady, selectedName). Both conditions must hold before ANY press.
 *
 * `known` skips the ~1.9s dump by trusting a caller-supplied guess at the selection
 * (see profiles.LAST_SEEN). Safe only because every caller reads back after pressing.
 */
export function pickerReady(
  known: string | null = null,
): Promise<[boolean, string | null]> {
  // The foreground read and the dump are one guard; nothing may press between them.
  return withAdbLock(async () => {
    const act = await foregroundActivity()
    if (
      !act?.includes(PLEX_PKG) ||
      !act.includes(PICKER_ACTIVITY)
    ) {
      return [false, null]
    }
    if (known) return [true, known]
    const name = await selectedProfile()
    return [name != null, name]
  })
}

/**
 * Send key events in ONE `input` call. Pass `[code, n]` to repeat a code n times.
 *
 * `settle` is only needed when the NEXT thing done is another press that depends on the
 * UI having caught up. When a ~1.9s dump follows, that is already far more settling than
 * the UI needs, so the default is not to sleep at all.
 */
export async function press(
  ...keycodes: (Keycode | PressOptions)[]
): Promise<boolean> {
  // Optional trailing options object: press('X', { settle: 0.35 }) or press(['X', 2], { settle }).
  let settle = 0
  let codes: (Keycode | PressOptions)[] = keycodes
  const last = keycodes.length
    ? keycodes[keycodes.length - 1]
    : undefined
  if (
    keycodes.length &&
    typeof last === "object" &&
    !Array.isArray(last)
  ) {
    const opts: PressOptions = last || {}
    settle = opts.settle || 0
    codes = keycodes.slice(0, -1)
  }
  const keys: string[] = []
  for (const keySpec of codes) {
    if (Array.isArray(keySpec)) {
      const [code, repeatCount] = keySpec
      for (
        let innerIteration = 0;
        innerIteration < repeatCount;
        innerIteration++
      )
        keys.push(code)
    } else if (typeof keySpec === "string") {
      keys.push(keySpec)
    }
    // An options object anywhere but last was never reachable: the loop below would have
    // pushed it into an `input keyevent` argv. Dropped here rather than stringified.
  }
  if (!keys.length) return true
  if (
    (await run(["shell", "input", "keyevent", ...keys])) ===
    null
  )
    return false
  if (settle) await sleep(settle)
  return true
}

// --- profile order (alias groups) -------------------------------------------- //

const ORDER: { titles: AliasGroup[] | null; at: number } = {
  titles: null,
  at: 0,
}

/** Test seam: drop the in-memory order cache (env override still wins). */
export function _resetOrderCache(): void {
  ORDER.titles = null
  ORDER.at = 0
}

/**
 * Normalise an order to alias GROUPS, accepting the old flat list of names.
 *
 * A cache written before aliases existed (or a hand-set ADB_PROFILE_ORDER env) is a
 * flat ["Bob Smith", ...]; both forms have to keep working.
 */
export function asGroups(order: OrderLike): AliasGroup[] {
  return (order || []).map((group) =>
    typeof group === "string" ? [group] : [...group],
  )
}

/** Position of the picker slot `name` refers to, by any alias, or null. */
export function indexOfName(
  order: readonly AliasGroup[],
  name: string | null | undefined,
): number | null {
  // The null guard is new but not a behaviour change: no alias group holds a null, so a
  // null/undefined `name` already fell through every `includes()` to the same null.
  if (name == null) return null
  for (let index = 0; index < order.length; index++) {
    if ((order[index] ?? []).includes(name)) return index
  }
  return null
}

/**
 * Signed press count from current to target given an order, or null if either is unknown.
 * Pure — used by unit tests and by `_offset` after `profileOrder()` resolves.
 */
export function offsetBetween(
  order: readonly AliasGroup[],
  current: string | null | undefined,
  target: string | null | undefined,
): number | null {
  const iCur = indexOfName(order, current)
  const iTgt = indexOfName(order, target)
  if (iCur == null || iTgt == null) return null
  return iTgt - iCur
}

/**
 * Do two names refer to the same picker slot under `order`? Falls back to string equality.
 * Pure helper for offline tests (no network / cache).
 */
export function sameProfileInOrder(
  order: readonly AliasGroup[],
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const ia = indexOfName(order, left)
  const ib = indexOfName(order, right)
  return ia != null && ia === ib
}

/** One plex.tv Home user as `plex.js homeUsers()` reports it (that module is still JS). */
interface HomeUserRow {
  name?: string | null
  title?: string | null
  friendlyName?: string | null
  username?: string | null
}

async function fetchHomeUserNames(): Promise<AliasGroup[]> {
  // Local import: adb must stay importable without a Plex reachable (mirrors adb.py).
  const plex = await import("./plex.js")
  // `homeUserNames` is the alias-group form the Python port had and plex.js has never
  // exported. The probe stays — it is the preferred source the moment that lands — but it
  // has to be reached for off a widened view, because the module's real type has no such
  // member and TS would (correctly) call the branch dead.
  const maybe = plex as {
    homeUserNames?: () => Promise<AliasGroup[]>
  }
  if (typeof maybe.homeUserNames === "function") {
    return await maybe.homeUserNames()
  }
  // Derive alias groups from the UI-facing homeUsers() shape. plex.tv title / friendlyName /
  // username all land as aliases so the owner ('sawtaytoes' vs display title) matches.
  if (typeof plex.homeUsers !== "function") {
    throw new Error(
      "plex.homeUsers / homeUserNames unavailable",
    )
  }
  const users: HomeUserRow[] = await plex.homeUsers()
  const out: AliasGroup[] = []
  for (const user of users || []) {
    const names: string[] = []
    for (const name of [
      user.name,
      user.title,
      user.friendlyName,
      user.username,
    ]) {
      if (name && !names.includes(name)) names.push(name)
    }
    if (names.length) out.push(names)
  }
  return out
}

/**
 * Picker order, newest-first by source: manual override > plex.tv > disk cache.
 *
 * Returns a list of ALIAS GROUPS — one group per picker slot, in picker order — because the
 * picker and plex.tv disagree on what to call the owner. Match with `indexOfName`, never `in`.
 *
 * Returns [] if every source fails — callers must treat that as "cannot compute a direction"
 * rather than guessing.
 */
export async function profileOrder(): Promise<
  AliasGroup[]
> {
  if (ADB_PROFILE_ORDER?.length) {
    return asGroups(ADB_PROFILE_ORDER)
  }
  const now = Date.now() / 1000
  if (
    ORDER.titles &&
    now - ORDER.at < ADB_PROFILE_ORDER_TTL
  ) {
    return ORDER.titles
  }
  let names: AliasGroup[] = []
  try {
    // A plex.tv read, not adb: let other device work run while it is in flight, as it could
    // when every adb call was synchronous.
    names = await outsideAdbLock(fetchHomeUserNames)
  } catch (error) {
    console.log(
      `[adb] plex.tv home users unavailable (${errMessage(error)}); using cached order`,
    )
    names = []
  }
  if (names?.length) {
    ORDER.titles = names
    ORDER.at = now
    try {
      writeFileSync(
        ADB_PROFILE_ORDER_CACHE,
        JSON.stringify(names),
      )
    } catch (error) {
      console.log(
        `[adb] could not cache the picker order: ${errMessage(error)}`,
      )
    }
    return names
  }
  if (ORDER.titles) return ORDER.titles
  try {
    const cached = asGroups(
      JSON.parse(
        readFileSync(ADB_PROFILE_ORDER_CACHE, "utf8"),
      ) as OrderLike,
    )
    if (cached.length) {
      ORDER.titles = cached
      return cached
    }
  } catch {
    /* missing / corrupt cache */
  }
  return []
}

/**
 * Do two names refer to the same picker slot? Falls back to string equality.
 *
 * The gate's `requires_profile` is the PMS log's string and the dump reads the picker
 * tile's; for the owner those differ ('sawtaytoes' vs 'Bob Smith'), so comparing them
 * with === would leave switchTo pressing forever, never satisfied.
 */
export async function sameProfile(
  left: string | null | undefined,
  right: string | null | undefined,
): Promise<boolean> {
  if (left === right) return true
  if (!left || !right) return false
  const order = await profileOrder()
  return sameProfileInOrder(order, left, right)
}

async function offset(
  current: string | null | undefined,
  target: string | null | undefined,
): Promise<number | null> {
  // Fast path only. The list is NOT assumed to wrap — a shorter wrap-around route is never
  // taken, because whether the picker wraps at the ends is unverified.
  const order = await profileOrder()
  return offsetBetween(order, current, target)
}

async function waitActivity(
  fragment: string,
  timeout = 8.0,
  poll = 0.2,
): Promise<boolean> {
  const deadline = Date.now() + timeout * 1000
  while (Date.now() < deadline) {
    const act = (await foregroundActivity()) || ""
    if (act.includes(fragment)) return true
    await sleep(poll)
  }
  return false
}

/**
 * Did the profile picker go away? The inverse of `waitActivity` — polls the foreground
 * activity until it is no longer the picker.
 *
 * Short timeout on purpose: accepting a profile is a local UI transition, not a network
 * round trip, so a picker still up after a couple of seconds is a picker that rejected the
 * pick. A LONGER wait here would just delay the error.
 */
async function pickerGone(
  timeout = 3.0,
  poll = 0.2,
): Promise<boolean> {
  const deadline = Date.now() + timeout * 1000
  while (Date.now() < deadline) {
    const act = (await foregroundActivity()) || ""
    if (!act.includes(PICKER_ACTIVITY)) return true
    await sleep(poll)
  }
  return false
}

/**
 * Walk Plex's own "Switch user" path back to the picker. Returns true on success.
 *
 * Verified 2026-07-26: LEFT (open sidebar) -> UP to the pinned user -> CENTER ->
 * ListDualPaneModalActivity -> CENTER on "Switch user" -> PickUserActivity.
 */
export function pickerViaMenu(
  attempt = 1,
): Promise<boolean> {
  return withAdbLock(() => pickerViaMenuLocked(attempt))
}

async function pickerViaMenuLocked(
  attempt: number,
): Promise<boolean> {
  console.log(
    `[adb] signed in with no picker; trying Plex's own Switch-user path ` +
      `(attempt ${attempt}/${MAX_MENU_TRIES})`,
  )
  // A previous attempt may have left the sidebar half-open or focus somewhere odd, and
  // this walk assumes it starts on the hubs. BACK returns to a known state; on a clean
  // first attempt there is nothing to undo, so only retries pay for it.
  if (
    attempt > 1 &&
    !(await press("KEYCODE_BACK", { settle: SETTLE }))
  )
    return false
  // Sidebar open + walk to the pinned user entry, in one `input` call. Extra LEFTs are
  // harmless (focus stops at the sidebar) and UP saturates at the top entry.
  if (
    !(await press(
      ["KEYCODE_DPAD_LEFT", 2],
      ["KEYCODE_DPAD_UP", 10],
      { settle: SETTLE },
    ))
  ) {
    return false
  }
  if (!(await press("KEYCODE_DPAD_CENTER"))) return false
  if (!(await waitActivity(MODAL_ACTIVITY))) {
    console.log("[adb] the user modal did not open")
    return false
  }
  // "Switch user" is the modal's first and focused entry. Deliberately NOT verified by
  // text: that costs a ~1.9s dump, and landing on the picker below proves it anyway.
  if (!(await press("KEYCODE_DPAD_CENTER"))) return false
  return waitActivity(PICKER_ACTIVITY)
}

/**
 * Last resort: cold-start Plex so the picker comes back. Returns true if issued.
 *
 * This is the ONE place ADB launches Plex after a force-stop. Only reached when the in-app
 * route above failed, because a force-stop kills whatever Plex was playing.
 */
export function restartToPicker(): Promise<boolean> {
  return withAdbLock(restartToPickerLocked)
}

async function restartToPickerLocked(): Promise<boolean> {
  console.log(
    "[adb] falling back to force-stopping Plex to get the picker back",
  )
  if (
    (await run(["shell", "am", "force-stop", PLEX_PKG])) ===
    null
  )
    return false
  await sleep(1.0)
  if (
    (await run([
      "shell",
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      "plex://",
    ])) === null
  ) {
    return false
  }
  return true
}

/**
 * Get the picker on screen. Returns [selectedName, verified], or [null, false].
 *
 * `verified` is false when the name is the caller's `knownCurrent` hint rather than a
 * real dump. switchTo MUST NOT commit on an unverified name — see the guard there.
 *
 * **This does not launch Plex** — that stays the HA script's `plex://` app link. Escalates
 * gently: picker already up > wake a dozing Shield > Plex's own Switch-user menu once it is
 * on Home > force-stop and relaunch.
 */
export function summonPicker(
  cancel: CancelFlag | null = null,
  knownCurrent: string | null = null,
): Promise<[string | null, boolean]> {
  return withAdbLock(() =>
    summonPickerLocked(cancel, knownCurrent),
  )
}

async function summonPickerLocked(
  cancel: CancelFlag | null,
  knownCurrent: string | null,
): Promise<[string | null, boolean]> {
  const deadline =
    Date.now() + ADB_PICKER_WAIT_SECONDS * 1000
  let hasWoken = false
  let menuTries = 0
  let homeSince: number | null = null
  let backs = 0
  let otherSince = Date.now()
  while (Date.now() < deadline) {
    if (isCancelled(cancel)) return [null, false]
    const [isReady, name] = await pickerReady(knownCurrent)
    if (isReady) return [name, knownCurrent == null]
    const act = (await foregroundActivity()) || ""
    // The reads above no longer stop the server: a newer scan may have cancelled this one.
    if (isCancelled(cancel)) return [null, false]
    if (!act.includes(PLEX_PKG)) {
      // A dozing Shield reports the screensaver, not Plex. WAKEUP is not a navigation
      // press — it cannot select or dismiss anything — so it is safe to send blind.
      if (!hasWoken) {
        console.log(
          `[adb] not on Plex (on '${act}'); waking the Shield`,
        )
        await press("KEYCODE_WAKEUP")
        hasWoken = true
      }
      await sleep(0.4)
      continue
    }
    if (act.includes(HOME_ACTIVITY)) {
      otherSince = Date.now()
      if (homeSince == null) homeSince = Date.now()
      // Signed in already: no picker will ever appear on its own. Drive Plex's own
      // Switch-user route — and give it more than one shot before force-stopping.
      if (
        menuTries < MAX_MENU_TRIES &&
        Date.now() - homeSince >= HOME_SETTLE * 1000
      ) {
        menuTries += 1
        if (await pickerViaMenu(menuTries)) {
          // Trust the hint here rather than paying a dump: this is the moment the picker
          // has just animated open, which is exactly when uiautomator blocks longest
          // waiting for an idle window (~3.9s).
          if (knownCurrent) {
            console.log(
              `[adb] assuming picker opened on '${knownCurrent}' (will verify by read-back)`,
            )
            return [knownCurrent, false]
          }
          return [await selectedProfile(), true]
        }
      } else if (menuTries < MAX_MENU_TRIES) {
        await sleep(0.4) // still settling — come back for the next attempt
        continue
      } else if (ADB_RESTART_TO_PICKER) {
        if (await restartToPicker()) {
          return [
            await waitForPicker(deadline, cancel),
            true,
          ]
        }
        return [null, false]
      } else {
        return [null, false]
      }
    }
    // On Plex but on neither the picker nor Home: a splash still loading, a detail page,
    // or — the case that actually bites — a PLAYER. Give a splash a moment to resolve on
    // its own, then back out toward Home, which is where the Switch-user route starts.
    if (
      Date.now() - otherSince > 3000 &&
      backs < MAX_BACKS
    ) {
      backs += 1
      const short = act.includes(".")
        ? act.split(".").pop()
        : act
      console.log(
        `[adb] on '${short}'; backing out toward Home (${backs}/${MAX_BACKS})`,
      )
      await press("KEYCODE_BACK", { settle: 1.2 })
      otherSince = Date.now()
      continue
    }
    await sleep(0.4)
  }
  console.log(
    `[adb] gave up waiting for the picker after ${ADB_PICKER_WAIT_SECONDS}s`,
  )
  return [null, false]
}

/**
 * Poll until the picker is up. Returns the selected name, or null.
 *
 * `deadline` is an absolute ms timestamp (Date.now()-based), matching the Python's monotonic
 * deadline object identity — callers pass the same budget they already started.
 */
export function waitForPicker(
  deadline: number,
  cancel: CancelFlag | null = null,
  knownCurrent: string | null = null,
): Promise<string | null> {
  return withAdbLock(async () => {
    while (Date.now() < deadline) {
      if (isCancelled(cancel)) return null
      const [isReady, name] =
        await pickerReady(knownCurrent)
      if (isReady) return name
      await sleep(0.4)
    }
    return null
  })
}

/**
 * Best-effort: drive the picker to `target` and commit. Returns [ok, detail].
 *
 * ok=true means "pressed center on a tile reading `target`" — NOT that the Shield is signed
 * in as them. The caller must still confirm via the PMS log.
 */
export function switchTo(
  target: string,
  cancel: CancelFlag | null = null,
  knownCurrent: string | null = null,
): Promise<[boolean, string]> {
  if (!ADB_ENABLED)
    return Promise.resolve([false, "ADB_ENABLED is off"])
  return withAdbLock(() =>
    switchToLocked(target, cancel, knownCurrent),
  )
}

async function switchToLocked(
  target: string,
  cancel: CancelFlag | null,
  knownCurrent: string | null,
): Promise<[boolean, string]> {
  if (!(await connect()))
    return [false, `cannot reach ${adbTarget()} over adb`]

  const deadline =
    Date.now() + ADB_PICKER_WAIT_SECONDS * 1000

  async function resummon(
    why: string,
  ): Promise<[string | null, boolean]> {
    // Losing the picker mid-switch is usually transient — go get it again.
    if (Date.now() >= deadline) return [null, false]
    console.log(`[adb] ${why}; re-summoning the picker`)
    return summonPicker(cancel) // no hint: re-read for real
  }

  let [current, isVerified] = await summonPicker(
    cancel,
    knownCurrent,
  )
  if (current == null) {
    return [
      false,
      "could not get the Plex profile picker on screen " +
        "(not signed in and no picker, or the Plex UI changed)",
    ]
  }
  console.log(
    `[adb] picker is up, on '${current}', want '${target}'`,
  )

  let presses = 0

  while (true) {
    // Checked before the read-back that can break straight to the commit: a newer scan can
    // cancel this one while a dump runs, now that a dump no longer stops the server.
    if (isCancelled(cancel))
      return [false, "cancelled by a newer scan"]
    if (Date.now() >= deadline) {
      return [
        false,
        `ran out of time after ${presses} presses, last on '${current}' wanting '${target}'`,
      ]
    }
    if (await sameProfile(current, target)) {
      if (isVerified) break
      // The hint said we are already there, so the press loop below — and with it every
      // read-back — would be skipped entirely, and CENTER would commit whoever is REALLY
      // highlighted. That is how a stale LAST_SEEN signed the Shield into the wrong profile
      // while this reported "ok". One dump is the price of the fast path being allowed to
      // be wrong.
      const live = await selectedProfile()
      if (live == null) {
        ;[current, isVerified] = await resummon(
          "the picker went before the selection was confirmed",
        )
        if (current == null) {
          return [
            false,
            "the picker went away before the selection could be confirmed, and did not come back",
          ]
        }
        continue
      }
      if (live !== current) {
        console.log(
          `[adb] hint said '${current}', picker is really on '${live}'`,
        )
      }
      current = live
      isVerified = true
      continue
    }
    if (isCancelled(cancel))
      return [false, "cancelled by a newer scan"]
    if (presses >= ADB_MAX_PRESSES) {
      return [
        false,
        `gave up after ${presses} presses, stuck on '${current}' ` +
          `(is '${target}' still a Plex Home user?)`,
      ]
    }

    const step = await offset(current, target)
    if (step == null) {
      const order = await profileOrder()
      if (!order.length) {
        return [
          false,
          "no picker order available - plex.tv is unreachable and " +
            `nothing is cached at ${ADB_PROFILE_ORDER_CACHE}`,
        ]
      }
      return [
        false,
        `'${current}' or '${target}' is not in the picker order ` +
          "(a Home user was added or removed?)",
      ]
    }

    // Re-guard immediately before pressing: the picker may have been dismissed by a human
    // between the read-back and now.
    const [isReady, live] = await pickerReady()
    if (!isReady) {
      ;[current, isVerified] = await resummon(
        "the picker went away mid-switch",
      )
      if (current == null) {
        return [
          false,
          "the picker went away mid-switch and did not come back",
        ]
      }
      continue
    }
    if (live !== current) {
      current = live
      isVerified = true
      continue
    }
    if (isCancelled(cancel))
      return [false, "cancelled by a newer scan"]

    const pressCount = Math.min(
      Math.abs(step),
      ADB_MAX_PRESSES - presses,
    )
    const keycode =
      step > 0 ? "KEYCODE_DPAD_RIGHT" : "KEYCODE_DPAD_LEFT"
    if (!(await press([keycode, pressCount])))
      return [false, "a D-pad press failed"]
    presses += pressCount

    const moved = await selectedProfile()
    if (moved == null) {
      // Presses already landed, so where the selection ended up is now unknown — re-read
      // rather than assume, and let the loop re-derive the offset.
      ;[current, isVerified] = await resummon(
        "the picker went away after pressing",
      )
      if (current == null) {
        return [
          false,
          "the picker went away mid-switch and did not come back",
        ]
      }
      continue
    }
    if (moved === current) {
      // Pressed, nothing moved: an end of a non-wrapping list, or a changed UI.
      return [
        false,
        `'${current}' did not move after ${pressCount} x ${keycode} ` +
          "(end of the list, or the Plex UI changed)",
      ]
    }
    console.log(
      `[adb] ${pressCount} x ${keycode}: '${current}' -> '${moved}'`,
    )
    current = moved
    isVerified = true
  }

  // Commit. The loop only exits on a VERIFIED read-back showing `target` moments ago, so the
  // right tile WAS highlighted — but that is a statement about the picker, not about Plex.
  // `sameProfile()` may have waited on plex.tv since that read-back, so check once more.
  if (isCancelled(cancel))
    return [false, "cancelled by a newer scan"]
  if (!(await press("KEYCODE_DPAD_CENTER")))
    return [false, "the commit press failed"]

  // Then confirm the commit was ACCEPTED, by waiting for the picker to go away.
  //
  // This used to return `true` on the keypress alone, reasoning that re-verifying would cost
  // another ~1.9s dump "to learn what we just learned". It would not have: the dump says which
  // tile is lit, and the question after CENTER is a different one — did Plex act on it? A PIN
  // prompt, a pick that does not take, or a picker that re-renders all leave the right tile lit
  // and the sign-in unchanged, and every one of them returned success here. That is how a
  // Younger Kids pool played under the owner's account on 2026-08-18 while this reported ok.
  //
  // The picker closing is NOT proof of WHICH profile Plex signed into — nothing on the device
  // can prove that (non-root ADB cannot read Plex's app data). It is only proof that the commit
  // registered at all, which is strictly more than a keypress proves. The account itself is
  // settled after playback starts, by playback.verifyAccount() reading /status/sessions.
  // (docs/decisions/2026-08-21-the-profile-gate-verifies-the-account-plex-is-playing-as.md)
  if (!(await pickerGone())) {
    return [
      false,
      `pressed CENTER on '${current}' but the picker is still up — Plex did not accept the ` +
        "pick (a profile PIN, or the Plex UI changed)",
    ]
  }
  console.log(
    `[adb] committed '${current}' after ${presses} presses; picker dismissed`,
  )
  return [true, `selected '${current}' on the picker`]
}
