# The Now playing bar shows a QueuePilot TV sitting

- **Status:** Accepted
- **Date:** 2026-12-22
- **Type:** Native TV / web UI / device control
- **Supersedes:** In part:
  - [A card start plays in QueuePilot TV when the Shield has it, and in Plex otherwise](2026-11-28-a-card-start-plays-in-queuepilot-tv-when-the-shield-has-it-and-plex-otherwise.md),
    item 4: "it does not yet show a QueuePilot TV sitting".
- **Superseded by:** —

## Decision

1. **The TV's own playback events fill the bar.** `nativeEvent` gives each event it accepts to
   `server/src/nativeNowPlaying.ts` before it asks Plex anything, so a Plex failure hides nothing.
   The payload is the one Plex telemetry uses, with `app: "queuepilot-tv"`.
2. **A sitting is keyed by its player.** A start's ticket names the player it was sent to, and the
   session keeps it (`NativePlan.playerId`). A sitting that a person starts on the TV has no
   ticket. The server knows that TV from the last ticketed start its install answered
   (`installId`). A TV that no start ever reached is shown for no player.
3. **The bar shows the selected player, as before.** On that player, a QueuePilot TV sitting comes
   before Plex telemetry, with its own queue.
4. **A start shows before anything plays**: `starting` from the dispatch, and `awaiting-pin` while
   the TV asks for the TV PIN, until the start's ticket expires. Only Stop and Power Off work then.
5. **The bar lets a sitting go.** Any of these hides it:
   - no event for 60 seconds (the TV sends one every 10);
   - 30 minutes without playing;
   - Stop or Power Off, also when the stop itself failed;
   - another start that changes playback on that player;
   - Plex beginning to play on that player while the sitting is not playing.

   A sitting hidden by one of the last four returns when it plays again, and not before.
6. **Next and the scrubber are off for it.** The TV app moves between items and seeks from its own
   controls (2026-11-28 record).
7. **It is display state only.** It is in memory, it is not published on MQTT, and it never
   reaches `mqttc`'s now-playing listeners. `finished.ts` writes watched state from those, for a
   Plex sitting, and the native events already write their own.

## Context

A sitting in QueuePilot TV has no Plex session telemetry, so the bar never showed it. The bar is
the only caller of `POST /api/control`, so Pause, Stop, and Power Off were not offered from the web
app, though the server could already send them to that TV.

## Why

- **Silence alone is not enough.** The TV app keeps its player when a person presses Home, and it
  goes on reporting "paused" every 10 seconds for as long as Android keeps the app. Stop is Home.
  With only a silence limit, a stopped sitting would stay in the bar all evening.
- **The change to playing, not playing itself, gives the TV to Plex.** Plex is still reported as
  playing for a moment after a card start hands the TV over.
- **30 minutes** is a judgment: longer than a break in a film, and shorter than an evening.

## Evidence

Tests, with fixture data: `server/src/nativeNowPlaying.test.ts` (each rule above),
`nativeTv.test.ts` (the ticket, the PIN, a TV known by its install), `sseSitting.test.ts`,
`playbackRoutes.test.ts`, `sessionTvApp.test.ts`, and `e2e/native-now-playing-test.ts` (the bar
and its controls in a browser, for a second player, in the four windows).
