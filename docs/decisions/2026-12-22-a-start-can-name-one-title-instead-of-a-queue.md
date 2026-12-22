# A start can name one title instead of a queue

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Playback routing / MQTT API
- **Supersedes:** —
- **Superseded by:** —

## Decision

1. **`queuepilot/cmd/session/start` accepts `rating_key` in place of `set`.** It names one Plex
   movie, show, or episode, which need not be in any queue. `target` works as before.
2. **The key is 1 to 12 digits, and it stands alone.** A start with `rating_key` and a `set`, a
   `profile`, or an `only` is refused, because each of them asks for something a title start does
   not do. A refusal happens before Plex opens, so what is playing continues.
3. **It plays as the profile signed in on the player,** which it learns as `set: "auto"` does. With
   no profile signed in, it stops with the same message.
4. **The title is read and played with that profile's own token.** A title the profile cannot see
   is refused. When Plex does not recognize the profile or gives it no token, the start is refused
   too. It never continues with the server owner's token, because that would play past a managed
   account's library limits.
5. **What plays:**
   - a movie or an episode, from where the profile stopped;
   - a show, from the profile's first unwatched episode, or from the beginning when all are
     watched. It queues up to 20 episodes in order (`SHOW_EPISODES`), without specials unless the
     show has nothing else.
   Only the first item resumes. A later episode that was started before plays from its beginning.
6. **It keeps no sitting.** After the push, the session holds the player and the account, and no
   set, lineup, or playQueue. Advance and top-up have nothing to extend, and the completion watcher
   has no queue to reconcile. Plex records what was watched, as for any play.
7. **It always plays in Plex.** QueuePilot TV starts a queue, and a title belongs to none.

## Context

A voice assistant can turn "play <title>" into a Plex item with `GET /api/search`, but it had no way
to start that item on the player. Home Assistant's own Plex integration cannot do it with the
current Plex app for Android TV, which ignores its play command. QueuePilot already starts that app
reliably for queues, with the wake, the foreground check, the retry, and the account audit.

## Why not something else

- **A temporary queue for each title.** It would write to the saved queues, show in the web app, and
  need a cleanup rule.
- **`set: "title:4821"`.** A set ID is a permanent address that cards carry. A second meaning in the
  same field would make every reader of `set` parse it.
- **Playing as the owner when the profile is unclear.** It would start more often, but a child's
  profile could then play a title that is hidden from it.

## Known limit

`accountToken()` remembers a failed token request until the server restarts. After such a failure,
title starts for that managed profile are refused until then.

## Evidence

- `server/src/titleStart.ts` and `startOneTitle()` in `server/src/session.ts`.
- `server/src/titleStart.test.ts`, `server/src/sessionTitleStart.test.ts`, and the title cases in
  `e2e/nfc-wire-contract-test.ts`, which run on a real broker.
