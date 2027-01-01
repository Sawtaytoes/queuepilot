# Plex sees one TV as one client

- **Status:** Accepted
- **Date:** 2026-12-31
- **Type:** Native TV / Plex
- **Supersedes:** -
- **Superseded by:** -

## Decision

The server reports a QueuePilot TV sitting to Plex (`/:/timeline`) with the TV app's own install
identifier, `X-QueuePilot-Device`, as `X-Plex-Client-Identifier`. The app already gives Plex that
identifier when it plays from the library. So one TV is one Plex client for every start.

The session keeps it as `NativePlan.plexClientId`, also through a refill. An app that sends no
identifier keeps the old one, `queuepilot-native-<session id>`, which lasts one sitting.

## Context

The identifier was made from the session id, so Plex saw a new device at every start. Home
Assistant's Plex integration makes one media player per client. It had made 39 for QueuePilot TV,
most of which played once. A remote control, a wall display, or an automation that follows one
media player could never follow QueuePilot TV, and showed nothing while it played.

## Why

- **The app's identifier, not the player's registry id.** The app already plays from the library
  under its own, so both kinds of playback are one client. The server also cannot always tell
  which player a TV is.
- **Not a name.** Plex and its clients key on the identifier. A device name can change, and two
  TVs can share one.

## Consequences

- Clearing the app's data or reinstalling it makes a new install identifier, and so a new client.
- Two sittings on one TV replace each other in Plex's Now Playing, as in any other Plex app.

## Evidence

`server/src/nativeTv.test.ts`, "tells Plex each TV is one client, sitting after sitting".
