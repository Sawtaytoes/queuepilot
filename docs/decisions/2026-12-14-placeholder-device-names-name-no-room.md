# Placeholder device names name no room

- **Status:** Accepted
- **Date:** 2026-12-14
- **Type:** privacy / naming convention
- **Supersedes:** [A room name is household detail, so device names are placeholders](2026-12-14-a-room-name-is-household-detail-so-device-names-are-placeholders.md), in part: its placeholder table
- **Superseded by:** —

## Context

The earlier record of the same day made a real room household detail and chose
`Living Room TV`, `Living Room Player`, and `living_room` entity ids as placeholders. A generic
room name is not safe as a placeholder, because a common room name may be a real one. The
tree also held room names from before that record: in a second test player name, a fixture
id, a design doc, a card reader's description, and a decision record about a speaker.

## Decision

A placeholder never names a room. The rule that a real room is household detail stands.

| Kind | Placeholder |
| --- | --- |
| The player device name (`SHIELD_CLIENT_NAME`, `SHIELD_CAST_NAME`, sidecar `CAST_NAME`, an e2e device) | **Android TV** |
| A test player name, and a second, different one | **Test Player**, **Other Player** |
| A Home Assistant entity id in a doc | `example_` ids: `media_player.example_tv`, `media_player.example_avr`, `select.example_remote_activity` |
| A room in prose | "the theater", "a room", or "another room" |
| A fixture id for a third player | a neutral id such as `port-three` |

## Why

- A placeholder exists so that a reader learns nothing about the household. A real room's
  name, however common, can still describe the house.
- `Android TV` names the platform the player runs on, which is true of every deployment
  this app supports. It names no place.

## How to apply

- Use the table above for new fixtures, tests, and docs.
- Generic prose such as "someone's living room" in a code comment describes no house and
  may stay.

## Evidence

- The earlier placeholders were checked against the household's room list on 2026-12-14.
  The result is kept in the private project notes, not here.
- Every placeholder from the earlier record, and every older room-named fixture, device
  name, and doc line found by a grep of the tree, now uses this table.
