# A room that goes off cancels the start on its way to it

- **Status:** Accepted
- **Date:** 2026-12-27
- **Type:** playback routing / MQTT API / device control
- **Supersedes:** -
- **Superseded by:** -

## Decision

QueuePilot listens on `queuepilot/cmd/session/cancel`:

```json
{"target": "tv-two", "older_than_seconds": 2}
```

- It stops the start that is still on its way to that player, in Plex or in QueuePilot TV. The
  start then sends no more commands to the player and publishes no error.
- It never stops, pauses, or changes what already plays.
- Without `target` it stops every start on its way. A `target` the registry does not know stops
  nothing.
- A start younger than `older_than_seconds` stays.
- A retained copy of the message is ignored.

`POST /api/control` with `stop` or `power_off` now stops a Plex start on its way too. It already
stopped one on its way to QueuePilot TV. When the player then refuses the `stop` itself, the answer
says both things: the start was stopped, and what the player said. The player can still be playing
what the start would have replaced.

The session state on `queuepilot/state` always carries `error`. It is `null` when there is none.

## Context

A start in Plex can take a minute: it wakes the player, opens Plex, and changes the profile. A
person turned the room off during such a start. QueuePilot did not know, so it woke the player
again five seconds later and pressed keys on it for 43 seconds.

## Why

- **Only the house knows that the room is off.** A sleeping player looks the same as one that
  must be woken for a start, so QueuePilot cannot work it out from the player.
- **MQTT, not HTTP.** This is another service that tells QueuePilot about the physical room. The
  HTTP rule for transport controls
  ([2026-08-22](2026-08-22-transport-control-is-http-not-mqtt.md)) is about QueuePilot's own
  page, and it stands.
- **An age, not a time.** A change of activity can pass through "off" for a moment, so the
  sender waits before it publishes. A person can start something else during that wait. The age
  keeps that newer start, and it needs no agreement between two clocks.
- **An unknown player stops nothing.** A guess could stop the start in another room.
- **`error` is always there** because a consumer that reads the state as attributes could not
  tell "no error" from "this field was renamed".

## Evidence

- `server/src/sessionTitleStart.test.ts`: a cancel during the lineup read and during the
  handoff, for another player, for a newer start, and when a device command throws.
- `server/src/mqttdCancel.test.ts`: the command on the wire, its refusals, and `error: null`.
- `server/src/routes/playbackRoutes.test.ts`: Stop and Power Off during a Plex start.
