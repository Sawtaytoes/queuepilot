# Native Plex TV sessions

Native TV players use `/api/native` for a Plex-only queue catalog, the existing people
filter, engine-selected playback plans, and durable progress. Queue selection calls the
same provider `buckets` implementation used by other playback transports. It preserves
entry batches, profile binding, source server identities, section windows, completion
policy, and lead windows. It never calls the ADB, Companion or room-control transport.

## Who may use a queue, and whom it plays as

Decision: `docs/decisions/2026-10-23-the-native-tv-plays-each-queue-as-its-own-profile-and-locks-queues-with-a-pin.md`.

- **The TV is a household device.** `X-Plex-Profile-Token` must verify at plex.tv as the server
  owner or a member of the owner's Plex Home (`nativeVerifiedProfile`). Any other account is
  403. It does NOT have to be the queue's profile, and it is never used for a queue's grants.
- **Every queue plays as its own profile.** `queuePlayAs()` (`server/src/nativeAccess.ts`):
  `requires_profile`, else the routing binding, else the server owner. The server mints that
  profile's token with the owner's Home-user switch and uses it for item reads, the playback
  grants it hands the TV, timelines, scrobbles, and watched marks. A named profile that is not
  in the Plex Home is a stated refusal, never the owner's history.
- **Library browsing, search, title screens, and single-title playback are not queue routes.**
  The TV does those with the profile the viewer chose and its own token, directly against Plex.
- **TV PIN lock.** A queue with `is_locked_on_tv` (the "Locked on TV" switch in the queue's
  settings) needs the household TV PIN while one is set (web Settings, `/api/tv-lock`). Send
  `X-QueuePilot-Device: <stable install id>` on every native request and
  `X-QueuePilot-Unlock: <token>` once unlocked. Without a valid unlock, every route of a
  locked queue answers **423** `{error, isLocked: true}`. With no PIN set, nothing is locked.
- `POST /api/native/unlock`, body `{pin}`, headers `X-Plex-Profile-Token` and
  `X-QueuePilot-Device` → `{unlockToken, expiresAt}`. The unlock is valid for four hours, for
  that device and that household account only. Wrong PIN: 403 `{error, attemptsLeft}`. The
  fifth wrong PIN in a row, and every attempt for 60 seconds after it from any device: 429
  `{error, retryAfterSeconds}` with `Retry-After`. No PIN set: 409. No device header: 400.
  Changing or clearing the PIN revokes every unlock. The PIN is stored only as a salted
  scrypt hash (`native_tv_pin`).
- The web side: `GET /api/tv-lock` → `{hasPin}`, `PUT /api/tv-lock/pin {pin}` (4–8 digits),
  `DELETE /api/tv-lock/pin`. It is outside `/native` on purpose.

## Routes

- `GET /api/native/queues?people=<comma-separated-person-ids>` returns EVERY Plex queue and a
  projected roster. Each queue carries `audience` (the web's audience line), `playsAs` (the
  profile name it plays as, for display only), and `isLocked`. There is no `requiredProfile`
  and no profile filtering. Empty selection means no people filter. Required/optional members and group
  minimums use `queueMatchesSelection`; selecting people does not pick a playback profile.
  Each queue's `title` is the one the web Queues page prints: `queueTitle` and
  `queueListNumbers` from `shared/queueTitle.ts`, numbered over the whole registry before
  the people filter, so a typed name is kept verbatim and a nameless queue reads
  "Movies & Shows", "Movies & Shows 2", ….
  A superseded legacy Rules tier (`isSupersededTier`) is not listed, exactly as no web picker
  lists it; its id still plays through `POST /api/native/sessions`.
- Both `/native/queues` and `/native/guide` list every person in `people`
  (`{id, displayName, avatar, bedtime}`) and return `timeZone`, the server's IANA time zone.
  `bedtime` is a wall-clock `HH:MM` (24-hour) on that zone's clock, or null for none. It is
  display only: the guide shows it for the people being watched for, and it never blocks,
  delays, or locks playback. The TV places it on its own time scale; when several people who
  share a bedtime are watched for, it draws one flag and joins their names. Older servers omit
  both fields. Decision: `docs/decisions/2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time.md`.
- `GET /api/native/people/:id/avatar` returns the person's QueuePilot photo when one is set
  ([person photos](person-photos.md)). Otherwise it returns an image from the person's
  explicitly linked Plex account when unambiguous. Missing artwork returns 404. Image
  redirects are restricted to HTTPS Plex image hosts and Gravatar; credentials are not
  forwarded.
- `POST /api/native/remote-starts`, body `{setId, ticket, start?, onScreen?}`: the same session
  for a card or chooser start. `onScreen` is `{sessionId, index}`, the item the TV last saw playing,
  whether or not its report reached the server; a rewatch queue leaves that film out when the session is a live rewatch of the same
  queue on the same TV, even if the TV's playing report never arrived. `ticket` is the one-time ticket the server sent the TV with the queue id
  (`tvAppStart.ts`). It is accepted only by the server that sent it, for that queue, within ten
  minutes; a request claims it before any wait, a refusal (the TV PIN's 423 among them) returns
  it, and the last check before a session is written uses it up (a Stop after that check finds
  no start to refuse, and no refused start leaves a session behind). A start that a newer start replaced before the TV posted its
  ticket is refused the same way, and so is any ticket after the web app's Stop or Power Off for
  that TV, a TV PIN retry among them. Those refusals are 409 with `isForeignStart: true`. A
  start that would play as another profile than it was approved for (the queue was rebound
  meanwhile, including while the server waits on Plex, or another Plex account now holds that
  profile's title), one whose queue now has a setting only Plex carries out, or one stopped
  before its session is made, is refused with 409 and only `error`; so is one whose queue's
  settings changed in any other way (its provider, a profile binding, its rules) since the
  server read them for this request. A queue deleted, disabled,
  or out of season meanwhile is unavailable (403 with `error`), and one locked on the TV
  meanwhile, or whose unlock ended with a new PIN, asks for the TV PIN (423). The server asks
  before the seasonal reset (after authorization's Plex calls), after the draw before the queue's
  history is written, and before it writes the session, with the queue's settings, lock, and
  availability as saved then. A refusal writes no session; a seasonal reset or a history write
  that began before the refusal stays (the same reconciliation with Plex's watched state that a playback
  report runs). A server
  without this route answers 404, so a TV connected to another QueuePilot server never plays that
  server's queue of the same id.
- `POST /api/native/sessions`, body `{setId, start?}`, requires `X-Plex-Profile-Token` from Plex PIN
  authorization. Plex verifies the actual account UUID belongs to the household. The session
  plays as the queue's own profile (`profileName`, `profileUuid` in the plan). The response contains ordered media identities, resume/section positions, the
  home server identity, a random `sessionKey`, and `grants: [{serverId, baseUrl, token}]` — the
  QUEUE PROFILE's server-scoped Plex grant for each server the plan's items live on, so a TV
  signed in as another (possibly restricted) profile streams the items as the queue's profile.
  Grants are in the response only: never stored in `native_tv_sessions` and never returned by
  `GET /api/native/sessions/:id`; `continue` returns fresh ones with the next window. No
  owner token and no profile switch token is ever returned. `languages` carries the queue
  profile's plex.tv language settings (`defaultAudioLanguage`, `autoSelectAudio`,
  `defaultSubtitleLanguage`, `autoSelectSubtitle`: 0 manual, 1 with foreign audio, 2 always),
  read with that profile's own proof, or null when plex.tv does not answer. The TV applies them
  only when Plex marks no audio or subtitle stream `selected`, since it holds no plex.tv token for
  another profile. Like `grants`, they are in the response only.
  `start` = `{entryKey, ratingKey, plexServer?, mode: "continue" | "only"}` (Picks queues only)
  begins at a picked item: `continue` plays it, the rest of its entry that is not watched, then
  the engine's lineup; `only` plays it alone and does not refill. Nothing before the pick is
  marked or skipped, and no lead window is spent.
- `POST /api/native/sessions/:id/events` requires `X-Native-Session-Key`, which is the whole
  authorization: after a service restart the server mints the queue profile's grant again
  itself, and the lock is not asked again mid-sitting. Events identify an
  event ID, increasing sequence, current item index, state, position and duration. Retries of
  a committed event are idempotent. The server sends a scoped Plex timeline and uses the
  existing completion reconciliation for QueuePilot-owned progress. Plex judges completion;
  the client does not invent a watched percentage. Authored section boundaries remain distinct.
  **A refusal is marked.** When QueuePilot itself refuses the event for good, the answer is
  `{error, isSessionRefusal: true}`: 403 (a wrong session key, or an expired or unknown session), 409 (a
  stale or out-of-order event), or 400 (an unknown state, an invalid position, an item outside
  the session, or a section end without a boundary). Sending that event again changes nothing.
  Any other failure has no `isSessionRefusal`, whatever its status: a Plex or plex.tv failure can
  end, and a reverse proxy's `403 {"error": "Forbidden"}` is not QueuePilot's answer. Send those
  events again. Every session plan (`/native/sessions`, `/native/remote-starts`, `continue`, and
  `GET /native/sessions/:id`) carries `hasSessionRefusalField: true`, which says that this
  server marks its refusals. A plan without it came from an older server, where only
  the status and `error` tell.
  Each accepted event also fills the web app's Now playing bar for the session's player
  (`nativeNowPlaying.ts`). Decision: `docs/decisions/2026-12-22-the-now-playing-bar-shows-a-queuepilot-tv-sitting.md`.
- `POST /api/native/sessions/:id/continue` requires the same key. After the current plan is
  finished, the engine can produce the next window within the sitting's playback length.
  Previously handed-over identities are excluded. Exhaustion returns `{complete:true}`.

### Full queue, history, watched marks, and adds

Same headers, same checks as a session (`authorizeQueue()` in
`server/src/nativeAccess.ts`): a household device, plus the TV PIN for a locked queue. A stated
refusal is 400/404/409 with `{error}`, a locked queue is 423; anything else is 403. Decision: `docs/decisions/2026-10-22-the-native-full-queue-history-and-watched-api.md`.

- `GET /api/native/queues/:setId/full` →
  `{setId, kind: "picks"|"rules", layout: "grid"|"list", isWholeQueue, isLineupShuffled, isRestartPending,
  lineup: {count, endPosition}, isTruncated, entries: [{entryKey, title, type, lane,
  watchHistory, isShuffled, isUnresolved, items: [{position, ratingKey, serverId, plexServer,
  title, type, show, season, episode, isSpecial, durationMs, year, state:
  "watched"|"in_progress"|"unwatched", offsetMs, section: {startMs, endMs}|null, lineupIndex,
  isNext, canMarkWatched, artwork: {thumb, parentThumb, grandparentThumb, art}}]}]}`.
  `layout` is `grid` only when movies outnumber episodes. The lineup is the first window a
  plain start plays (2000 items, then `max_items`), and a lineup item is never dropped by the
  2000-item cap. A lineup item that no listed copy holds is added to one `type: "lineup"`
  group with `entryKey: null`, which offers no start. The lineup is drawn under the
  queue's one seed, which every TV, the guide, and the next start share until a sitting drawn
  under it starts playing. So a start plays the same lineup unless the queue or its history
  changed (`nativeLineup.ts`). A seasonal reset that
  is due runs before the draw, as at a start. `isRestartPending` is true when nothing is lined up
  and the queue restarts when it runs out, so the next start begins a new round. A lineup
  item's `section` is the window the engine stamped on it.
  `endPosition` is the flattened position of the last lineup item. Artwork paths are relative to `serverId`. A Rules queue
  returns one `type: "lineup"` entry holding its lineup (`isWholeQueue: false`).
  `year` is the release year from the same Plex metadata read as the artwork (the episode's air
  date's year when Plex has no `year`), or null. It was added on 2026-12-08; older servers omit it.
- `GET /api/native/guide?people=<comma-separated-person-ids>` → the TV guide's Home in one call:
  `{queues: [{...every field of a /native/queues queue, guide: {kind: "picks"|"rules",
  isLineupShuffled, isRestartPending, sitting: {playbackLength, unit: "entries"|"items", count,
  end: "length"|"queue"|"infinite"|"more"}, items: [...full-queue item fields, entryKey]} | null,
  error: string | null}], people, timeZone}`. The queues, their order, and the people rule are exactly
  `/native/queues`'s. Each row's `items` are what a plain start plays first, in play order: the
  same first window and the same seed as the full queue (`nativeLineup.ts`), so the full
  queue lists the row, and a plain start plays it, unless the queue or its history changed.
  `playbackLength` is the queue's Playback Length
  (null for infinite); `unit` says whether it counts whole entries (an ordered Picks queue) or
  items. `end` is how the sitting ends after the listed items: `length` (the Playback Length
  is reached: "Stops after this movie", "Stops after N episodes"), `queue` (the queue has
  nothing more: "Queue ends after N episodes"), `infinite` ("Keeps playing until you stop"),
  or `more` (the Playback Length is longer than one draw, or `max_items` cut the draw, and the
  queue holds more, or a `restart_when_exhausted` queue would start a new round with queue-owned
  items, so QueuePilot adds items as the sitting plays, up to `playbackLength`). An
  ordered queue whose draw stops the sitting with fewer entries than its length says `queue`
  when nothing is left after it. A queue-owned item's `state` and `offsetMs` come from the
  queue's own ledger, as a start resumes it, and it has `canMarkWatched: true`; any other guide
  item has `canMarkWatched: false`. An empty row is
  `count: 0, end: "queue"`; with `isRestartPending` the next start begins a new round. One
  queue that fails (locked, unavailable, Plex failed) gets `guide: null` and its `error`, and
  the other rows stand. Each queue is read as its own profile, three at a time. A seasonal
  reset that is due runs before the draw. There is no count of items left after the sitting:
  only a whole listing gives it, and that is what made the full queue too slow for Home.
  Decision: `docs/decisions/2026-12-08-the-tv-guide-reads-every-sitting-in-one-call.md`.
- `GET /api/native/guide/:setId` → one queue's guide row: `{id, guide, error}`, where `guide`
  and `error` are exactly what `/native/guide` gives that queue. A queue that is locked,
  unavailable, or unknown, or whose Plex read failed, is `200` with `guide: null` and its
  `error`; a caller outside the household is `403`. The draw runs under the queue's one seed,
  as the whole guide's does. **This is how a TV should fill Home** (no released TV calls either
  guide route yet): read `/native/queues?people=` and draw every queue's title and faces at
  once, then ask for each queue's row in screen order, three at a time, the visible rows
  first. The first row then appears after one queue's draw instead of after every queue's.
  When the TV asks for the same queue's row again, it shows only the newest request's answer:
  an older answer that arrives late can predate a play or an edit, so a start might not play
  it. The whole guide stays for TVs that call it.
  Decision: `docs/decisions/2026-12-08-the-tv-guide-fills-its-rows-one-queue-at-a-time.md`.
- `GET /api/native/history?days=30` (1–365) →
  `{profile: {uuid, name}, hiddenLockedQueues, sittingGapMinutes: 75, since, queues: [{setId, title,
  lastWatchedAt, sittings: [{startedAt, endedAt, items: [{setId, entryKey, ratingKey,
  plexServer, title, show, season, episode, type, startedAt, endedAt, state:
  "finished"|"partial", positionMs, durationMs, source: "native-tv"|"queue-ledger",
  isTimeApproximate}]}]}]}`. Times are epoch ms. A sitting is one queue's plays cut by a gap
  over 75 minutes. Only native TV plays and queue-ledger completions count; see the decision
  for exactly what that leaves out. Every queue's plays are included, whichever profile it
  plays as; `profile` names the signed-in account and does not filter. A locked queue is left
  out unless this device holds an unlock, and `hiddenLockedQueues` counts what was left out.
- `POST /api/native/queues/:setId/watched`, body `{entryKey, ratingKey, plexServer?,
  isWatched}` → `{entryKey, ratingKey, state}`. Queue-owned (`watch_history: queue`) items
  only; a Plex-history entry is 409 because QueuePilot never writes Plex's watched state.
- `POST /api/native/queues/:setId/items`, body `{ratingKey, plexServer?}` →
  `{added, key, duplicateOf?, title}`. Adds a movie or show to the top of a Picks queue,
  through the web route's own `addQueueItem()` (shared-server check,
  duplicate guard, write). The item is read through the queue profile's grant first: 404 when
  it cannot see it, 400 unless it is a movie or a show. `plexServer` may be the home server's
  own id. A Rules queue is 409. Decision:
  `docs/decisions/2026-10-23-the-native-tv-adds-a-title-to-a-picks-queue-it-plays-as.md`.

Sessions and event receipts live in the book of record. Only a hash of the capability key
is stored; Plex proof and server tokens are not persisted in these tables. Session access
expires after 24 hours. The native client encrypts pending progress locally and retries it
in order. Expired or invalid grants cannot authorize new history writes. They require review
rather than silently acquiring owner privileges.

The player independently resolves each server through the selected Plex account and streams
with that server's scoped credential. A queue may cross granted Plex servers. Unsupported
files still require future transcode negotiation; this API does not claim faithful ASS,
HDR conversion, Dolby Vision or passthrough support. Native playback never powers a room down.

The schema adds native session/event tables at version 9. `native_tv_events.recorded_at`
(epoch ms, nullable) arrives through the additive column check; older rows stay NULL. Back up the book of record before
upgrading; rolling back to a pre-9 image requires its corresponding database backup or the
existing YAML rollback path.

Cloud authorization, direct server grants, metadata and timeline requests use an explicit
certificate-verifying TLS dispatcher, independent of legacy process TLS settings. Relay
connections and public cleartext HTTP are excluded. The server verifies each granted
server identity before using its scoped token. Runtime credentials are kept in memory.
A plex.tv read (who is in the Home, which servers a token reaches, whom a token belongs to)
is kept in memory for one minute and shared by the requests that ask it, so a guide's rows
do not ask plex.tv the same question in a burst. Only a success is kept. A profile switch
still in flight is shared, and its token is kept for ten minutes, as before.
