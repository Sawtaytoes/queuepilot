# A start names its queue, and `set: "auto"` is refused

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Playback routing / correctness
- **Supersedes:** in part,
  [2026-07-29](2026-07-29-drop-set-auto-from-ui-every-play-explicit.md) *(the clause that left the
  server's `set: "auto"` path in place)*. It also closes the follow-up about that path in
  [2026-08-21](2026-08-21-the-profile-gate-verifies-the-account-plex-is-playing-as.md) and
  [2026-10-12](2026-10-12-a-profile-observation-expires-and-a-gated-push-is-audited.md).
- **Superseded by:** —

## Decision

**A start says which queue to play. One that does not is refused.**

1. `set: "auto"`, an empty `set`, and a missing `set` get the same answer on
   `queuepilot/cmd/session/start` and on `POST /api/play`: an error that says the start names no
   queue and that the card or button needs a queue's set id.
2. The refusal comes before the previous start is cancelled, before Plex is opened, and before
   any player is asked anything. A sitting that is playing goes on playing. The error is added to
   what the state topic already says about that sitting. While another start is on its way the
   error is in the log only, because the retained state then belongs to that start: it can be the
   only record of the player a Stop must reach.
3. The code that chose a queue from a profile is removed: the auto branch of `startSession`,
   `routing.channelFor()`, `routing.route()`, `profiles.setForProfile()`, the `PROFILE_SET_MAP`
   setting, and the `behavior: "rewatch"` hint that only that branch read.
4. No new queue gets the id `auto`. One that had it could not be started from a card.
5. The profile gate on a NAMED queue does not change. `requires_profile`, a card's own `profile`,
   and the account check after play all work as before.

## Context

`set: "auto"` meant "play what fits the profile Plex is signed into". The web app stopped
offering it on 2026-07-29, and every card names its queue. The server path stayed for two remote
control buttons in a home automation.

The path asked Plex for a live session on the player, and then waited up to
`PROFILE_WAIT_SECONDS` for a line in the Plex server's log. On a player that is idle, which is
when somebody starts something, there is no session. The log line cannot match either where the
player reaches Plex through a reverse proxy, because the line then carries the proxy's address.
So a press opened Plex over whatever was on the screen, waited two minutes, and failed.

## Why

- **Repair needs a signal that does not exist.** Android does not give Plex's signed-in profile
  to a shell that is not root, plex.tv updates a device only when it plays, and a log line from
  the proxy's address also matches QueuePilot's own requests. A detector keyed on that address
  would agree with whatever was asked last.
- **A guess here files watch history under the wrong person.** That has happened twice on named
  queues, and both times it took days to notice.
- **Refusing is better than ignoring.** A card that does nothing has no screen of its own. The
  error is on the state topic, and it says what to change.
- **Refusing first is better than refusing late.** The old path cancelled the sitting's pending
  start and opened Plex before it knew whether it had an answer.

## Evidence

- Read on 2026-12-22 from the live home automation: no card sends `auto`. Two remote control
  buttons are still mapped to it, and both have never been pressed: their helper entities keep
  the time of the last press across a restart, and they have none.
- `server/src/sessionTvApp.test.ts` — `auto`, an empty set and no set touch no player, and the
  sitting that was playing is still there. A start on its way keeps its player on the topic and
  finishes.
- `server/src/routes/playbackRoutes.test.ts` — the same three are a 400, and nothing is published.
- `e2e/session-profile-gate-test.ts` — a start that names no queue does not play even when a
  profile is known, and it reads no profile. The named gates pass unchanged.
- `e2e/nfc-wire-contract-test.ts` — the refusal reaches the state topic over a real broker.
- `e2e/binding-parity.ts` — the recorded bindings still hold; the set that `auto` chose is now an
  input to that check, not a result.
