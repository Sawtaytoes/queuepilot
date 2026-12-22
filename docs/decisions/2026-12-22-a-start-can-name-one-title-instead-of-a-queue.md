# A start can name one title instead of a queue

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Playback routing / MQTT API
- **Supersedes:** —
- **Superseded by:** —

## Decision

1. **`queuepilot/cmd/session/start` accepts `rating_key` and `profile` in place of `set`.** The key
   names one Plex movie, show, or episode, which need not be in any queue. `target` works as before.
2. **The start names the profile.** Without one it is refused. Nothing here can read who is signed in
   on an idle player, which is why
   [`set: "auto"` is refused too](2026-12-22-a-start-names-its-queue-and-set-auto-is-refused.md).
   The profile goes through the same gate and the same account check after play as a queue's
   `requires_profile`. A title start always uses the playback driver, whatever `PLAYBACK_FSM` says,
   because the driver is what does both.
3. **The key is 1 to 12 digits, and no `set` or `only` stands beside it.** A request that breaks this
   is refused where a start without a queue is: before the previous start is cancelled.
4. **The title is read before Plex comes forward, and with that profile's own token.** A title the
   profile cannot see is refused, and the screen does not change. When Plex does not recognize the
   profile, or gives it no token, the start is refused too. It never continues with the server
   owner's token, because that would reach past a managed account's library limits. The push asks
   for the token again and stops when it is gone.
5. **What plays:**
   - a movie or an episode, from where the profile stopped;
   - a show, from the profile's first unwatched episode, or from the beginning when all are
     watched. It queues up to 20 episodes in order (`SHOW_EPISODES`), without specials unless the
     show has nothing else.

   Only the first item resumes. A later episode that was started before plays from its beginning.
6. **It keeps no sitting.** After the push, the session holds the player, the profile, and the
   account, and no set, lineup, or playQueue. Advance and top-up have nothing to extend, and the
   completion watcher has no queue to reconcile. Plex records what was watched, as for any play.
7. **It always plays in the Plex app.** QueuePilot TV starts a queue, and a title belongs to none. A
   Cast player is refused: the Cast sidecar plays a start without a queue with the server owner's
   token, and nothing checks the account after a cast. This is refused before the previous start is
   cancelled too.

## Context

A voice assistant can turn "play <title>" into a Plex item with `GET /api/search`, but it had no way
to start that item on the player. Home Assistant's own Plex integration cannot do it with the
current Plex app for Android TV, which ignores its play command. QueuePilot already starts that app
for queues, with the wake, the foreground check, the profile gate, the retry, and the account check.

## Why not something else

- **The profile that is signed in on the player.** The first version of this change did that, with
  the detection that `set: "auto"` used. It finds nothing on an idle player.
- **A temporary queue for each title.** It would write to the saved queues, show in the web app, and
  need a cleanup rule.
- **`set: "title:4821"`.** A set ID is a permanent address that cards carry. A second meaning in the
  same field would make every reader of `set` parse it.

## Known limit

`accountToken()` remembers a failed token request for one minute. After such a failure, title starts
for that managed profile are refused until then.

## Evidence

- `server/src/titleStart.ts` and `startOneTitle()` in `server/src/session.ts`.
- `server/src/titleStart.test.ts`, `server/src/sessionTitleStart.test.ts`,
  `server/src/playbackAccountToken.test.ts`, and the title cases in
  `e2e/nfc-wire-contract-test.ts`, which run on a real broker.
