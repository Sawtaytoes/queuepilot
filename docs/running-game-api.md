# The running board game: API for displays

What is being played now, for a TV app or a household display. The rules behind it are in
[the decision](decisions/2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so.md).

Fields are only added here. None is renamed, removed, or given another meaning.

## Read it

`GET /api/board-games/plays/running`

```json
{
  "running": {
    "playId": "3f0c5f0e-7f3a-4a53-9f0b-1f4f1f0f8a11",
    "gameId": "harbour-lantern",
    "title": "Harbour Lantern",
    "coverUrl": "/api/board-games/images/harbour-lantern.jpg",
    "startedAt": "2026-02-01T19:00:00.000Z",
    "pausedAt": null,
    "pauses": [
      {
        "startedAt": "2026-02-01T19:30:00.000Z",
        "endedAt": "2026-02-01T19:40:00.000Z"
      }
    ],
    "playedSeconds": 3000,
    "peopleCount": 3,
    "forgottenAfterSeconds": 14400
  },
  "serverTime": "2026-02-01T20:00:00.000Z"
}
```

When no game is running, the answer is `{"running": null, "serverTime": "…"}` with status 200.

| Field | Meaning |
| --- | --- |
| `playId` | The id of this sitting. The logged play gets the same id. A new game has a new one |
| `gameId` | The game. It can change while the game runs, when somebody merges or splits it |
| `title` | The name to show. It can change too |
| `coverUrl` | A path on this server, or `null` when the game has no picture |
| `startedAt` | When somebody pressed Start |
| `pausedAt` | When the game was paused, or `null` while the clock runs |
| `pauses` | Each pause since the start, oldest first. `endedAt` is `null` for a pause that is not over |
| `playedSeconds` | The time played at `serverTime`, without the pauses. Whole seconds |
| `peopleCount` | How many people were named at the start. `0` means that nobody was named. It never says who |
| `forgottenAfterSeconds` | When `playedSeconds` is more than this, somebody probably forgot to press End |
| `serverTime` | The server's time for this answer |

Each time is ISO 8601 in UTC.

## Show the time

Take `playedSeconds` and, while `pausedAt` is `null`, add the seconds since the answer arrived,
measured on the display's own clock. Do not compute it from `startedAt` and the display's clock. A
display whose clock is wrong would then show a wrong time.

When the time is more than `forgottenAfterSeconds`, do not show a running clock as if the game were
still on the table. Ask for the end time, as the web app does, or show nothing.

## Hear about a change

`GET /api/events` is the live channel (server-sent events). The event `board-game` carries the same
JSON as the route:

- once when the connection opens, also after a lost connection, so a display needs no other read;
- after each start, pause, resume, end, and cancel;
- when a merge, a new picture, or the collection sync can have changed the title, the cover, or the
  game.

No event comes each second. An event can say what the display knows already.

## Change it

The web app uses these. Each answers with the state above, or with `{"error": "…"}`.

| Request | Body | Refused |
| --- | --- | --- |
| `POST /api/board-games/plays/running` | `{gameId, personIds}` | 409 while another game runs |
| `POST /api/board-games/plays/running/<playId>/pause` | — | 409 when that game is not running any more |
| `POST /api/board-games/plays/running/<playId>/resume` | — | the same |
| `POST /api/board-games/plays/running/<playId>/end` | `{endedAt?}`, ISO 8601 with its time zone | the same, and 400 for an end time before the start or in the future, or for none after `forgottenAfterSeconds` |
| `DELETE /api/board-games/plays/running/<playId>` | — | 409 when that game is not running any more |

End also answers with `play`, the play it logged, and `knownHow`, the "Knows the rules" records of
the game. A second End for the same `playId` gives the same play.
