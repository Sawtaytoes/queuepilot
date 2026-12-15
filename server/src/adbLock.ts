// One device's adb commands run one at a time, and a guarded press stays next to its guard.
//
// Every adb call used to be `spawnSync`, which froze the whole server for its duration (a
// `uiautomator dump` is ~1.9 s, an `input` ~700 ms) but, as a side effect, also made every
// stretch of adb work between two timer sleeps ATOMIC: a "read the screen, then press" pair
// could never have another request's key event land between the read and the press. Now
// that `run()` is asynchronous, this lock keeps that guarantee per device without blocking
// the event loop.
//
// The model, which reproduces the old one exactly:
//
// * An adb OPERATION (switchTo, a guarded press, a start) holds its device's lock from the
//   moment it starts.
// * It RELEASES the lock while it sleeps (`pauseAdbLock`) or waits on something that is not
//   adb (`outsideAdbLock`, e.g. a plex.tv fetch), because those are exactly the points where
//   the old synchronous code let other work run. It takes the lock back, in FIFO order,
//   before its next adb command.
// * The lock is RE-ENTRANT within one async call chain, so an operation that calls another
//   (switchTo -> pickerReady -> run) never waits on itself.
// * Different devices have different locks: one TV's slow dump never delays another TV.
//
// The key is `adbTarget()` in the caller's device scope, the same address `run()` sends to.
import { AsyncLocalStorage } from "node:async_hooks"
import { adbTarget } from "./deviceScope.js"

interface Gate {
  isLocked: boolean
  waiters: (() => void)[]
}

/** One acquisition, shared by everything in the async chain that took it. */
interface Hold {
  key: string
  isHeld: boolean
}

const gates = new Map<string, Gate>()
const holds = new AsyncLocalStorage<Map<string, Hold>>()

async function acquire(key: string): Promise<void> {
  let gate = gates.get(key)
  if (!gate) {
    gate = { isLocked: false, waiters: [] }
    gates.set(key, gate)
  }
  if (!gate.isLocked) {
    gate.isLocked = true
    return
  }
  const queued = gate
  // `release()` hands the lock straight to the next waiter, so it is never seen unlocked.
  await new Promise<void>((resolve) => {
    queued.waiters.push(resolve)
  })
}

function release(key: string): void {
  const gate = gates.get(key)
  if (!gate) return
  const next = gate.waiters.shift()
  if (next) {
    next()
    return
  }
  gate.isLocked = false
  gates.delete(key)
}

/** The hold this async chain has on `key`'s lock, if it is holding it right now. */
function currentHold(key: string): Hold | null {
  const hold = holds.getStore()?.get(key)
  return hold?.isHeld ? hold : null
}

/**
 * Run `work` holding the current device's adb lock. Re-entrant: inside another holder for the
 * same device it just runs. With no adb target there is nothing to serialize (every command
 * returns null), so it just runs.
 */
export async function withAdbLock<T>(
  work: () => Promise<T> | T,
): Promise<T> {
  const key = adbTarget()
  if (!key || currentHold(key)) return work()
  await acquire(key)
  const hold: Hold = { key, isHeld: true }
  const scope = new Map(holds.getStore() ?? [])
  scope.set(key, hold)
  try {
    return await holds.run(scope, work)
  } finally {
    // A continuation that outlives this call (fire-and-forget) must not count as a holder.
    if (hold.isHeld) {
      hold.isHeld = false
      release(key)
    }
  }
}

/**
 * Await `work` with every adb lock this chain holds released, then take them back.
 *
 * For waits that are not adb: a sleep, or a network read. The old synchronous code let other
 * requests run at exactly these points, so holding the lock through them would make a second
 * request wait for a timer it has nothing to do with.
 */
export async function outsideAdbLock<T>(
  work: () => Promise<T>,
): Promise<T> {
  const held = [
    ...(holds.getStore()?.values() ?? []),
  ].filter((hold) => hold.isHeld)
  for (const hold of held) {
    hold.isHeld = false
    release(hold.key)
  }
  try {
    return await work()
  } finally {
    for (const hold of held) {
      await acquire(hold.key)
      hold.isHeld = true
    }
  }
}

/** Sleep `ms` with this chain's adb locks released. */
export function pauseAdbLock(ms: number): Promise<void> {
  return outsideAdbLock(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }),
  )
}
