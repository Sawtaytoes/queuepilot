# A running game is timed on the server and ends only when somebody says so

- **Status:** Accepted
- **Date:** 2026-12-23
- **Type:** Data model / product behavior
- **Supersedes:** —
- **Superseded by:** —

## Decision

1. **The server holds the start time.** "Start game" asks who is playing and stores the game, the
   people, and the time. Each page counts from there, so the time is the same after a reload, on
   another device, and after a server restart. A device with a wrong clock shows the right time too,
   and the end times on offer are in the server's time.
2. **"End game" logs one play** with those people, the end time, and the time played. It uses the
   same function as "We played this" (`logBoardGamePlay`). A second End for the same game gives the
   same play back and logs nothing more.
3. **Only a person ends a game.** The app never logs a play because much time has passed. After 4
   hours of play, or twice the longest time on the box when that is more, the page says how long the
   game has been running and asks when it ended. The server refuses an End without a time then.
4. **The end time can be corrected.** It must be after the start and not in the future. The play
   gets the corrected time, and only the pauses before it are taken off.
5. **Pause stops the clock**, and Resume lets it run on. The time played leaves the pauses out. A
   game that is ended while it is paused ended when it was paused.
6. **Cancel logs nothing.** It asks first, because the time cannot come back.
7. **One game runs at a time.** A second Start is refused, and the page names the running game and
   offers to end it. Nothing is replaced or ended for the person who presses Start.
8. **Each change names the game it means.** A page that slept still shows a game that ended long
   ago. Its buttons cannot end or cancel the game that somebody started since.
9. **"Knows the rules" keeps
   [its decision](2026-08-25-a-play-cannot-be-logged-without-answering-who-played.md).** The End
   route renews a record and never makes one. The page then does what it does after "We played this":
   it marks the people at the table, shows that, and offers Change and Undo.
10. **A running game is a play that is not over.** Its id becomes the id of the play. A merge moves
    it to the combined game, and a split gives it back, also when it ended in between. A game that
    was started on the combined game stays there. An import never deletes a game that is running.
11. **A play that nobody timed has no duration, and that is not zero.** The average play time of a
    game is the average of its timed plays, and the page says how many those are.
12. **Other apps read the running game** from one route and one live event, as described in
    [the API page](../running-game-api.md). It gives the number of people and no names, because a
    display in a room can show it to anybody.

## Context

The owner asked on 2026-11-22 to time a game while it is played, to keep track of plays and time.
The play log knew when a game was played and by whom, and not how long it took.

## Why

- **A guess would be wrong and nobody would see it.** A play of 14 hours that the app logged by
  itself would spoil the average and the date. A timer that asks is visible until somebody answers.
- **Starting a second game could have ended the first one.** That would log a play with an end time
  that nobody chose. Refusing costs one press.
- **Several games at once** would need a choice of game on each display and each button. Nobody asked
  for it. The table allows one row, so two pages that press Start together cannot make two.
- **4 hours, or twice the box** leaves a long game alone and finds a forgotten short one on the same
  evening. The time on a box is often too low, so a single multiple of it would ask too early.

## Limits

- The people are chosen at the start and cannot be changed at the end. A guest without a profile is
  not counted, as in the rest of the play log.
- A logged play cannot be edited, as before.
- In the night when the clocks go back, one hour comes twice. An end time in that hour is the one that
  lies in the game, and the later one when both do. The page shows the play time before it is saved.
- Marking the game played from a queue tile, or with "We played this", while the timer runs logs a
  play of its own. The timer runs on until somebody ends or cancels it.
- An older version of the server does not know the timer. A merge of the running game on that
  version removes the timer. It removes no play, and it keeps the durations.

## Evidence

- `server/src/store/db/boardgameRunning.test.ts`: each case above, an older database file, and a
  restart.
- `server/src/routes/runningGameRoutes.test.ts`: the routes and the live event through the whole API.
- `server/src/store/db/boardgameMerge.test.ts` and `boardgameImportRecords.test.ts`: a running game
  and the durations through merges, splits, and imports.
- `e2e/running-game-test.ts`: the pages, on two devices, with a reload and a server restart.
