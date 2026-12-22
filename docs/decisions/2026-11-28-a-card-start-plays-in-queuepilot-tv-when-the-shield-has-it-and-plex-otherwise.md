# A card start plays in QueuePilot TV when the Shield has it, and in Plex otherwise

- **Status:** Accepted
- **Date:** 2026-11-28
- **Type:** Playback routing / native TV / device control
- **Supersedes:** —
- **Superseded by:** In part (item 4, the Now playing bar): [The Now playing bar shows a QueuePilot TV sitting](2026-12-22-the-now-playing-bar-shows-a-queuepilot-tv-sitting.md)

## Decision

1. **A named Plex queue's start plays in QueuePilot TV when the target Shield can take it.**
   An NFC card, the chooser, and the remote all publish `session/start`. Before the server opens
   Plex, `tvAppStart.routeStart()` decides the app, in this order:
   - `set: "auto"` stays on Plex: it reads the profile Plex is signed into. A web
     "play this entry" (`only`) also stays on Plex, and so does a queue set to power the room
     off when done: that announcement comes from the Plex sitting (`finished.ts`), which a
     QueuePilot TV start does not have. A queue with an `audio_language` stays on Plex too:
     the Plex path selects that audio stream before it plays, and QueuePilot TV does not yet.
   - The start must go to a Plex client player. A start whose player is a Cast receiver, or
     whose default playback mode is Cast, stays on Plex: the receiver can be another TV than
     the Shield ADB reaches. A start sent to another player than that Shield stays on Plex,
     because the capability check below asks the start's own player.
   - Every provider of the queue must be of kind `plex`, as `authorizeQueue` requires. The kind
     decides, not the provider id: a provider under another id that is of kind `plex` qualifies.
     QueuePilot TV plays no other kind.
   - The Shield must answer `cmd package resolve-activity` for the action
     `dev.queuepilot.player.action.START_QUEUE` in the package `dev.queuepilot.player.prototype`.
     An older build of the app does not declare the action, so it is never sent a start that it
     would treat as a plain launch. The action must resolve to the activity-alias
     `dev.queuepilot.player.TicketedRemoteStart`, which requires `android.permission.DUMP`, so
     only the ADB shell and the system can start a queue. A build with that entry also marks its
     Plex requests (item 7) and sends the start ticket back (item 3); the check also asks for the
     category `dev.queuepilot.player.category.START_TICKET`, which only that build declares.
     Earlier previews declared the action on `MainActivity` (no mark) or on an alias named
     `RemoteStart` (no ticket), so a Shield that resolves to either stays on Plex. The launch
     names `TicketedRemoteStart` itself (item 2), which those previews do not have, so a build
     installed between the check and the launch refuses the intent instead of taking it.
   - The native API's own check must accept the queue: `authorizeQueue(id, null)`, the same
     function `POST /api/native/sessions` runs, with no device so the TV PIN is left to the TV.
     A queue it refuses (a binding that does not match its profile, a disabled queue) stays on
     Plex, and the log names the reason.
   - The card's `profile`, when it names one, must be the profile `authorizeQueue` plays the
     queue as, by title or username. Plex plays an ungated queue as the card's profile, and
     QueuePilot TV cannot, so that start stays on Plex.
   The checks run cheapest first: the request, then one ADB read, then the native check.
2. **The remote start is an explicit intent with the queue id and a one-time ticket, and nothing
   else.** The server wakes the Shield if it sleeps, then sends
   `am start -a dev.queuepilot.player.action.START_QUEUE -c android.intent.category.DEFAULT
   -c dev.queuepilot.player.category.START_TICKET -n
   dev.queuepilot.player.prototype/dev.queuepilot.player.TicketedRemoteStart --es
   dev.queuepilot.player.extra.QUEUE_ID <id> --es dev.queuepilot.player.extra.START_TICKET <ticket>
   --activity-clear-top --activity-single-top`, and waits up to 5 seconds for the app to be in
   front. Only an id of letters, digits, `_`, and `-` is sent, because `adb shell` joins its
   arguments into one remote shell line. A start cancelled or replaced while the Shield wakes
   sends no intent. The intent names the `TicketedRemoteStart` entry itself, so it can only reach the entry
   that the capability check found, even if the app changed while the Shield woke. The ticket
   is a random UUID that grants nothing by itself; the log of a failed command shows `<ticket>`
   in its place, and an intent Android refuses uses the ticket up.
3. **The app keeps every native check.** It starts the queue with
   `POST /api/native/remote-starts` `{setId, ticket}`, which creates the same native session as
   `POST /api/native/sessions` with its own household-device Plex token, exactly as a press on a
   queue card does. Only the server that sent the ticket accepts it, for that queue, within ten
   minutes. A request claims the ticket before any wait, so two requests with one ticket start
   one session; a refusal such as the TV PIN's 423 returns it for the retry, and a session uses
   it up. The ticket is bound to the profile routing approved, by its Plex account and its name:
   if the queue is rebound to another profile before the TV posts it or while the server waits
   on Plex for it, if another account now holds that profile's title, or if the queue is set to
   a Plex-only setting (power off when done, an audio language), the start is refused. So is a
   start whose queue's settings changed in any other way while it was made (its provider, a
   profile binding, its rules), since its access and draw used the old ones. A queue
   deleted, disabled, or out of season meanwhile is unavailable, and one locked on the TV
   meanwhile, or whose unlock ended with a new PIN, asks for the TV PIN. The server asks before the
   seasonal reset (after authorization's Plex calls), again after the draw before the queue's
   history is written, and last before the session is written, each time with the queue's
   settings, lock, and availability as saved then. A refusal writes no session. A seasonal reset
   or a history write that began before the refusal stays: that write is the same reconciliation with Plex's
   watched state that a playback report runs without playing anything. When the app is not in front five seconds after the intent, the server withdraws a
   ticket the TV has never posted and reports the start as failed, so a slow launch never plays
   it later; a ticket the TV has posted, including one waiting for the TV PIN, counts as started.
   A start that a newer start replaces before the TV posts its ticket is refused the same way,
   at once, even when the newer start fails before it reaches the TV. The TV app is connected to one QueuePilot server in its Settings, which need not be the
   one that read the card. Another server refuses the ticket (409, `isForeignStart`), and a server
   without the route answers 404, so whatever its version it never plays its own queue of the
   same id or writes its history; the TV says the start was refused. A start the person makes on
   the TV uses `POST /api/native/sessions` with no ticket, as before. A remote start of a rewatch
   queue also leaves out the film the queue last started playing on that TV, as the Plex path does with
   `SESSION.lastMovieRk`, so a second scan does not start the film that is still playing; when
   that film is the only one left, it plays again. The TV names that film itself: a remote start
   made while a sitting plays sends `onScreen` (the session id and item index on screen), and the
   server uses it only when that session is a live rewatch of the same queue on the same TV.
   Otherwise the server uses the film that TV first reported playing, so a start the TV
   discarded, a film skipped before it played, a report sent again, and another TV's late report
   never count, and a lost report still leaves the on-screen film out. A TV that sends no device
   id cannot be told apart from another, so its starts leave nothing out. The TV names the film
   it last played, not one still buffering, and a start that replaces a start still pending
   names the same film. A start the person makes on the TV, such
   as its Resume card, draws as before. A queue
   locked on the TV asks for the TV PIN on the screen. The intent carries no token or unlock, so
   a remote start can do nothing that a person with the remote cannot.
4. **The server keeps no sitting for a QueuePilot TV start.** It clears `SESSION` (no set,
   profile, playQueue, or lineup) and disarms the resume and section watchers,
   so advance, top-up, and the Plex completion watcher have nothing to extend or announce. The
   app owns and continues the queue. The state payload's `playback` is
   `{isDispatched: true, app: "queuepilot-tv", queue: <id>}`, never `played`, because the app may
   still ask for the TV PIN. The web app shows "Sent to QueuePilot TV", and
   `sensor.queuepilot_status` reads `sent`. The web app's Stop, Pause, and Play, and the stop
   before a power-off, still reach the queue: while QueuePilot TV is in front on the ADB player,
   they go to it as remote keys instead of to Plex. Stop is Home, which pauses a sitting the app
   keeps to resume and cancels a start still preparing or asking for the TV PIN, so nothing
   starts behind a dark TV. Pause and Play are media keys, sent only while QueuePilot TV's
   player owns the media buttons; at its Home or PIN prompt they are refused, because the key
   would reach the app played before. With Cast as the default playback mode, an untargeted
   command is for the Cast receiver and never goes to QueuePilot TV. Stop and Power Off also stop
   a start on the Shield they reach that began before the press, from its routing check on: it
   sends no intent, the server refuses its ticket from then on (a TV PIN retry among them), and
   a session being made for it is not handed to the TV, and a Shield asleep is not woken. A
   press for another player, including one on another port of the same host, stops no start on
   this Shield. A press that names no player stops every start on its way: it is for the sitting
   being started, and the state it would read the player from can still name the last sitting's
   player. The registry's default entry is the ADB Shield, also when it has no Companion
   URI. Next is refused, because
   the app moves to its next item from its own controls. Only these buttons go to QueuePilot TV. The
   server's own commands are about a Plex sitting and stay on Plex: the stop after a
   wrong-account check and the stop-at advance. `SESSION.device` keeps the player the start was
   sent to, from before the dispatch, and the state publishes it (`deviceId`), so these reach that TV, also when it is not the default player. The web
   app's Now playing bar, which sends them, shows only a sitting with Plex session telemetry,
   so it does not yet show a QueuePilot TV sitting; the TV's own controls and remote control
   it. Showing it in the web app is follow-up work.
5. **A refused QueuePilot TV start is a stated error, never a quiet switch to Plex.** It names
   the queue and the reason.
6. **Every other start opens Plex and takes the Plex path, as before.** This includes the
   profile gate and the picker walk. `TV_APP_START=false` sends every start to Plex.
7. **The Plex log checks skip QueuePilot TV's requests.** `set: "auto"` (when Plex's own session
   names no account) and the log-based gate (`PLAYBACK_FSM=false`) read the Plex server's log
   for requests from the Shield's address. The log line names the profile but not the app. So
   QueuePilot TV adds `queuepilot-client=tv` to the query of every request that it sends a Plex
   server, the Plex server logs that query, and `profiles.profileOfLine()` skips a line whose
   request target carries it as a top-level parameter. A mark inside another parameter's value,
   such as an artwork request's nested address, does not count. The builds with the
   `TicketedRemoteStart` entry (item 1) mark their requests, so every QueuePilot TV that this server
   starts is skipped.
   An older build that a person starts with the remote still reads as Plex. That gap existed
   before this record, and it closes as the Shields update.
   Closing QueuePilot TV before the watch was tried and rejected. Android gives no moment when
   the app has surely saved its resume position and surely makes no further request, and a
   failed close either kills a viewer's app or blocks every `auto` card.

## Context

A card, chooser, or remote start could only drive Plex over ADB, even on a Shield where
QueuePilot TV plays the queue natively. Plex 2026.23.1 also broke the Plex profile switch (see the
next paragraph), so every start of a profile-gated queue failed with a "the Shield did not switch
to it" error. The owner chose that starts work with both apps: QueuePilot TV first, and a working
Plex route.

The same day's Plex fix: Plex 2026.23.1 focuses a launcher alias of `tv.plex.app.MainActivity`
(`.MainActivityDefault`, and one alias per app icon), so `isModernPlexActivity()` now accepts
`com.plexapp.android/.MainActivity<Name>` as the new UI. Before, the alias fell to the legacy
adapter, which looks for `HomeActivityTV` and `PickUserActivity`, activities this Plex does not
have.

## Why

QueuePilot TV already plays each queue as the queue's own profile with no profile switch
(2026-10-23 record), so a card that starts there needs no picker walk at all. Asking Android
whether the installed build declares the start action detects the capability itself, rather than
a version number that a side-loaded or rolled-back build could contradict. Sending only the id
and a one-time ticket keeps the server out of the app's authorization (the ticket grants
nothing; it ties the TV's session to the server that sent the start): the device token and the PIN stay where the
2026-10-23 record put them. Keeping `auto`, single entries, other providers, and disagreeing
cards on Plex keeps each start's history where it went before.

## Evidence

Owner direction, 2026-11-28, recorded in the private project notes. Tests, with fixture data:

- `server/src/tvAppStart.test.ts`: the routing rule, the Shield check, the native check, the
  intent, a sleeping Shield, a start cancelled during the wake, and ids a shell would read.
- `server/src/sessionTvApp.test.ts`: a routed start never opens Plex, builds a lineup, or
  leaves a sitting; a refused start is an error; and each Plex path opens Plex as before.
- `server/src/profilesTvApp.test.ts`: a marked line never reads as a profile, and a watch
  that sees a QueuePilot TV request arrive after it starts returns the Plex app's profile.
- `server/src/adbAdapters.test.ts`: the Plex launcher aliases.
- queuepilot-player: `PlexClientMarkTest`, and `tools/smoke.py` checks that every request the
  fixture Plex server receives carries the mark.
- `e2e/nfc-wire-contract-test.ts`: the sensor state that the published template gives each
  kind of state payload, read by a reader that refuses a malformed template.
