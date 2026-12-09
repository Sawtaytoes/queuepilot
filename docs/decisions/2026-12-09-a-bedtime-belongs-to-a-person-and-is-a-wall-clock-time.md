# A bedtime belongs to a person, and is a wall-clock time in the server's time zone

- **Status:** Accepted
- **Date:** 2026-12-09
- **Type:** Data model / API / UI / native TV
- **Supersedes:** None
- **Superseded by:** None

## Decision

1. **A person may have one bedtime.** `people.bedtime` is a wall-clock time of day, `HH:MM`
   (24-hour), or NULL for none. Most people have none. A CHECK constraint refuses anything else.
   It is additive, so `SCHEMA_VERSION` does not move, and `addMissingColumns()` adds it to an
   older file.
2. **It is display data, and never a control.** The TV guide shows it for the people being
   watched for. Nothing on the server reads it to decide anything, and it never blocks, delays,
   or locks playback.
3. **The time zone is the server's.** A bedtime is read on the server's wall clock (`TZ`, the
   same clock the season window and the seasonal reset read). `GET /api/native/queues` and
   `GET /api/native/guide` return that zone as a top-level IANA name, `timeZone`, so a TV can
   place `20:30` on its own time scale without guessing. A wall-clock time does not move across
   a daylight-saving change; a stored instant or offset would.
4. **The owner sets it in the web app.** People, then **Edit people**, then a person's
   **Bedtime** button. The panel has hour, minute (five-minute steps), and AM/PM pickers,
   **Save bedtime**, and **No bedtime**. Nothing is written until Save. The row's button names the
   bedtime ("Bedtime 8:30 PM").
5. **The API.** `PATCH /api/people/:id` takes `{displayName?, bedtime?}`, at least one.
   `bedtime` is `"HH:MM"` (`8:30` is read as `08:30`), or `null` or `""` to clear it; any other
   value is a 400 and stores nothing. An absent key leaves the field alone, so a rename never
   clears a bedtime. `GET /api/people` projects `bedtime` beside the four fields it already
   served, and each person in the native `people` array carries `bedtime` too.
6. **No group label for a shared bedtime.** When several people who share one bedtime are
   watched for together, the TV shows one flag and joins their names ("Ada and Grace"). The
   server does not store a label such as "Kids" for a bedtime.

## Context

The owner chose the TV-guide direction for QueuePilot TV on 2026-12-02. One item of that
choice is that a bedtime belongs to people, not to the TV: only some people have one, the guide
may show it when one of them is watching, and it never stops an adult from playing past it. The
revised mockup draws one amber flag per bedtime on the ruler, a notch on each row whose people
include that person, and a line such as "Runs 1 h 31 min past Ada's bedtime". The TV needs
the data from the server, and the owner needs a place to enter it.

## Why

- **A person, not a TV or a queue.** The bedtime follows the person to every TV and every queue
  they are on, so it is one fact in one place.
- **Wall-clock text, not an instant.** "8:30 PM" means 8:30 PM every night. An instant would be
  wrong the day after it was written, and an offset would be wrong for half of the year.
- **The server's zone.** The server is the household's clock already, and returning the zone
  name lets a TV that is set to another zone still draw the bedtime where it belongs.
- **Names, not a label.** A label is a second fact that can disagree with the first: if one
  person's bedtime changes, a "Kids" label would still claim all of them. Joined names are
  always right, need no editor, and say exactly whose bedtime the flag is. The flag is short
  enough for two or three first names.
- **Pickers, not `<input type="time">`.** A native time input paints as the OS widget, which
  this app does not use, for the same reason the season window uses pickers instead of a date
  input.

## Evidence

- Server: `server/src/bedtime.ts`, `store/schema.sql` (`people.bedtime`),
  `store/db/people.ts` (`upsertPerson` keeps a bedtime when the key is absent),
  `routes/peopleRoutes.ts`, `nativeTv.ts`.
- Web: `web/src/components/PersonBedtimePanel.tsx`, `web/src/lib/bedtime.ts`.
- Tests: `server/src/bedtime.test.ts`, `store/db/people.test.ts`, `store/db/open.test.ts`
  (an older file gains the column), `routes/peopleBedtimeRoutes.test.ts`, `nativeTv.test.ts`,
  `web/src/lib/bedtime.test.ts`, and the browser gate `e2e/person-bedtime-ui-test.ts`.
