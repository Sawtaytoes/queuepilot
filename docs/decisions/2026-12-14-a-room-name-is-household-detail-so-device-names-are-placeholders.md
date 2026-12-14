# A room name is household detail, so device names are placeholders

- **Status:** Accepted
- **Date:** 2026-12-14
- **Type:** privacy / naming convention
- **Supersedes:** —
- **Superseded by:** [Placeholder device names name no room](2026-12-14-placeholder-device-names-name-no-room.md), in part: the placeholder table

> Like the record it extends, this record does not repeat the name it removes.

## Context

The 2026-08-17 placeholder record lists people, hosts and IP addresses. It does not list
rooms. The default player device name was built from a real room of the household, and it
appeared in the code defaults, the env template, e2e fixtures and docs.

## Decision

A real room of the household, and a device name built from one, counts as household detail.
It follows the
[people, hosts and IPs placeholder rule](2026-08-17-the-repo-is-public-so-people-hosts-and-ips-are-placeholders.md)
and never appears in code, comments, fixtures, docs, commit messages or PR text.

| Kind | Placeholder | Never |
| --- | --- | --- |
| The player device name (`SHIELD_CLIENT_NAME`, `SHIELD_CAST_NAME`, an e2e device) | **Living Room TV** | the real device name |
| A second, deliberately different player name in a test | **Living Room Player** | a real room |
| A room in prose or a Home Assistant entity id | **living room** (`media_player.living_room_tv`) | a real room or entity id |

The code defaults of `SHIELD_CLIENT_NAME` and `SHIELD_CAST_NAME` (`server/src/env.ts`) and of
`CAST_NAME` (`cast_sidecar/service.py`) are placeholders. A deploy that drives a real device
sets its name in the deployment environment or in `/config/config.yaml`, which the
`env > config.yaml > placeholder` order already reads.

## Why

- A room name says how a house is laid out and which room holds the theater. It is not a
  person, host or address, so the 2026-08-17 table did not cover it.
- A default that names a real device works only for one household. A placeholder makes the
  need to configure the device visible to anyone else.

## How to apply

- Use the placeholders above in new fixtures, tests and docs.
- Before you change a default device name, check that the deployment sets the name
  explicitly, so the running app keeps finding its device.

## Evidence

- A review of a pull request that reformatted one of these lines found the room name in 11
  tracked files. This change replaced every one with the placeholders above.
- The deployment already set both device-name variables in its own environment before the
  defaults changed, so it did not depend on the old default.
- History is not rewritten by this change. The earlier history rewrite process is the place
  for that.
