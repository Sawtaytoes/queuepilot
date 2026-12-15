# adb runs asynchronously, and one device runs one adb operation at a time

- **Status:** Accepted
- **Date:** 2026-12-15
- **Type:** Performance / reliability / device control
- **Supersedes:** —
- **Superseded by:** —

## Decision

1. **Every adb command runs as an asynchronous child process.** `run()` in
   `server/src/adbLegacy.ts` calls `execFile` and resolves to stdout, or to null on any
   failure, as before. `connect()`, `get-state`, and `disconnect` do the same. The timeout
   (`ADB_TIMEOUT`, or the caller's) still kills the command with SIGTERM, and output is still
   capped (8 MiB for `run()`, 1 MiB for the connection commands). Every function that reads or
   presses over adb now returns a promise, and every caller awaits it.
2. **One device's adb work is serialized by a lock (`server/src/adbLock.ts`).** The lock key is
   the device's adb target, so two TVs never wait for each other. Waiters run in the order they
   asked.
3. **An operation holds its device's lock from its start until it ends, except while it
   sleeps.** An operation is a public adb function: a profile switch, a guarded key press, a
   QueuePilot TV start, a screen read. A sleep (`pauseAdbLock`) and a plex.tv read
   (`outsideAdbLock`) release the lock and take it back before the next command. The lock is
   re-entrant within one async call chain, so an operation that calls another never waits on
   itself.
4. **A command whose operation was replaced while it waited is not sent.** `run()` checks
   `deviceOperationCancelled()` again after it gets the lock.
5. **A request can now arrive while a read runs, so the code checks again after each read that
   guards an input.** A QueuePilot TV start checks for a Stop, a Power Off, or a newer start after
   its `connect`, `isAwake`, and foreground reads, so none of them wakes the Shield or counts as
   a start. A legacy picker walk checks its scan's cancel flag after each dump, before every
   D-pad press and before CENTER. The legacy (non-FSM) profile switch in `session.ts` also runs
   under `withCancellation`, so once a newer scan cancels it, every adb command it sends returns
   null.

## Context

`run()` used `spawnSync`. Its own comment measured a `uiautomator dump` at about 1.9 s and each
`input` call at about 700 ms. For that whole time the server's one thread was blocked, so HTTP
requests, live updates (SSE), and MQTT all stalled. A profile switch makes several dumps and
presses, so one switch could stall the server for many seconds.

## Why

- **The lock reproduces what `spawnSync` guaranteed, and nothing more.** With `spawnSync`, no
  other request could run during an adb command, or between two commands with no sleep between
  them. The code depends on that: a guard read and the press it guards ("the picker is up, the
  selected tile is X, press RIGHT") had no gap for another request's key press. Holding the lock
  from the operation's start keeps every such pair together. Releasing it at each sleep keeps the
  points where another request could run exactly where they were.
- **Why not hold the lock for the whole operation, sleeps included.** A profile switch can take
  up to `ADB_PICKER_WAIT_SECONDS` (45 s). A replaced switch keeps polling until its loop sees the
  cancellation, and holding the lock through those polls would delay the newer start. A Stop
  pressed during a QueuePilot TV start would wait for the start's whole 5 s poll.
- **Why not a lock around each command only.** That keeps two commands from overlapping, but it
  lets another request's key press land between a guard read and its press.
- **Why per device.** `spawnSync` serialized every device together. The adb server handles
  clients for different devices at the same time, and one TV's dump has no reason to delay
  another TV.
- **Why `execFile`.** It has the timeout and output cap `spawnSync` had. Its error message for a
  failed command quotes the whole command line, which can hold a QueuePilot TV ticket, so the
  code never logs that message. It logs the redacted stderr, or `spawn adb ETIMEDOUT`,
  `spawn adb ENOBUFS`, or `spawn adb ENOENT`, as `spawnSync` did.

## Evidence

- `server/src/adbAsync.test.ts` runs a stub `adb` shell script as a real child process:
  - a timer and an HTTP request to a local server are both answered while a 2 s adb command
    runs;
  - the timeout still kills a command and resolves to null with `ETIMEDOUT` in the log;
  - a slow command on one TV does not delay a command on another;
  - three concurrent commands on one TV run one at a time, in order;
  - a HOME press asked for during a pause command runs after the pause key, never between the
    pause command's reads and its key, and a play command asked for next runs after both;
  - a sleep inside an operation lets a waiting command run, and the operation's commands still
    never overlap;
  - a command whose operation was replaced while it waited is never sent.
- `server/src/adbLegacySwitchCancel.test.ts`: a legacy walk cancelled during each of its three
  dumps sends no later press (the re-guard and read-back cases fail without the checks).
- `server/src/tvAppStart.test.ts`: a Stop while `connect` or `isAwake` runs wakes nothing, and
  the Stop-during-the-wake tests now wait for the wake key, so they test the wake again.
- `server/src/adbLegacyRedaction.test.ts` keeps the redaction cases, and adds a timeout whose
  `execFile` message holds the secret.
