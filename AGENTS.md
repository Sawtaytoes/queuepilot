# AGENTS.md

## Prefer MCP, APIs, and CLIs over computer use

For service access and routine reads or writes, prefer an available MCP tool, a
supported HTTP API, or the service's CLI over browser or desktop interaction.
Check the project's runbooks, existing tools, and documented endpoints first.
The presence of browser tools is not a reason to choose computer use. A missing
MCP tool or browser login does not prove that an API or CLI is unavailable.

Use computer interaction when the task needs a visual check, a browser test, a
UI-only operation, or authentication that the available programmatic routes
cannot perform. Keep that interaction narrow, then return to MCP/API/CLI calls
for the rest. If no documented route exists, check the app's existing HTTP
requests before assuming repeated clicks are necessary; do not bypass access
controls. State the specific limitation when computer use is required.

This preference does not grant new access, widen credentials or permissions,
replace a more specific service route, or remove required visual verification.

Operational notes for AI agents working in **queuepilot**. What the app is, how it is laid
out and how to run it are in [`README.md`](README.md); every settled decision is in
[`docs/decisions/`](docs/decisions/README.md) (newest first) — **check it before proposing a
change**, a settled decision outranks your default instinct.

## ⚠️ This repo is PUBLIC on GitHub

`Sawtaytoes/queuepilot`. No personal detail of any kind reaches it — not in code, comments,
fixtures, commit messages, PR text or screenshots. People, hosts, IPs, rooms and library
contents are placeholders
([decision](docs/decisions/2026-08-17-the-repo-is-public-so-people-hosts-and-ips-are-placeholders.md);
rooms and device names: [decision](docs/decisions/2026-12-14-a-room-name-is-household-detail-so-device-names-are-placeholders.md),
[placeholders name no room](docs/decisions/2026-12-14-placeholder-device-names-name-no-room.md));
`e2e/fixtures/` is synthetic and is what a screenshot may show. Secrets live in the app env,
never in the tree.

**People, plays and known-how do not change that — they are SCHEMA AND CODE here, DATA in
App-Configs.** The absorb gives this app a people table, a play log and per-person
"knows the rules / knows how to play" claims, which reads like the first household data the
repo has held. It is not: `groups.yaml` has had exactly this posture since groups shipped.
`server/src/groups.ts` is the identity layer and lives here; the file that says who is in the
household lives in `/config` and never enters the tree. The new tables inherit that split
unchanged — `store/schema.sql`, the migration, the queries and the views are public; a name,
a birth year, a Plex or Kavita account and a play row are not.

Two things follow, and both have a cheap way to get wrong:

- **A fixture is invented, never captured.** New people fixtures are **Ada, Grace and
  Linus**; the existing group and queue fixtures keep the cast they already have (Bob, Alice,
  Carol, Dave, Erin) and nothing needs renaming. What is banned is the shortcut of seeding a
  test from the live database because the real data was already there.
  **The EXTENDED cast is Sven, Hedy, Alan, Nadia, Omar and Priya** — six more invented people
  that `e2e/shot-queue-filter.ts` adds over the API. They exist because a defect can be about
  a roster that does not SCALE, and three people cannot show one; a harness that needs a
  household-sized roster uses these six rather than inventing a seventh set of names. They are
  deliberately not in `landing.people-mapping.yaml`: every other landing harness asserts
  against a three-person roster.
- **A screenshot is fixture data, and a PNG is opaque to every grep.** A before/after on a
  people or Tonight PR is captured against fixtures, not against the running household app.
  Nobody notices a real name in an image the way they notice one in a diff, and the repo's
  own images live under `docs/images/` forever.

## People

A **person** is a human. A **group** is a SAVED SET OF PEOPLE — a one-tap shortcut, not a
second kind of thing. The group keeps its wire id, its `/g/<id>` URL, its label and its
`sets:` claim list; what it gained in WP-3 is `group_people`
([decision](docs/decisions/2026-08-23-a-group-is-a-saved-set-of-people-and-the-identity-match-is-manual.md)).
Four things bite here, and three of them bite silently.

- **IDENTITY MATCH IS MANUAL, AND THE IMPORT IS GATED.** `store/migrate/people.ts` writes
  nothing until a mapping file in the config directory carries an explicit `confirmed: true`,
  which the generator (`server/src/tools/people-mapping.ts propose`) writes COMMENTED OUT. A
  confirmed file that fails validation also writes nothing — there is **no partial import**.
  Do not add a flag that skips the gate, and do not add name matching anywhere: every match
  the tool proposes is an EXACT, case-insensitive equality between a Board Game Picker display
  name (or its first word) and a group's label or one of its provider account names. The thing
  a fuzzy match corrupts is `player_known_games` — "can this person start this game without the
  rulebook" — which is a fact a person STATES, which a play may renew and must never invent,
  and which **appears on no screen attached to a name**. The play log it would also corrupt is
  two rows.
- **`group_people` has NO foreign key on `group_id`, and that is not an oversight.**
  `store/db/groups.ts writeDoc()` and the YAML importer both replace the whole `groups` table
  with `DELETE` + `INSERT` on EVERY write, so an `ON DELETE CASCADE` would empty every roster
  the next time anybody renamed a group. Do not "fix" it by adding the constraint.
  `orphanGroupIds()` reports the dangling ids; under `STORE_BACKEND=yaml` the `groups` table is
  empty by design, so every id looks orphaned there and the answer is a thing to look at, never
  a thing to delete. The FK to `people` stays — nothing ever replaces that table wholesale.
- **A group's own `accounts:` is not retired by a person's.** They are UNIONED. A group may
  stand for a provider account no household member holds, and a person may hold one no group
  listed; dropping either half loses sets out of a group with no error.
- **`max_weight: null` is "no ceiling stated", which is NOT 5.** The picker treats them
  differently. Same discipline as `pending.libraries`, where `[]` and absent are different
  answers.

The mapping file's format is documented by example at
`server/src/store/migrate/people-mapping.example.yaml` — the cast there is Ada, Grace and
Linus, and the real file lives in `/config` and never enters this repo. `e2e/people-test.ts`
is the gate: it boots twice over one fixture, once unconfirmed and once confirmed, and compares
the set ids, the group ids, the `requires_profile` membership and the `/g/<id>` status codes as
EXACT STRINGS. A count passes even when every id was replaced.

### A person's photo is QueuePilot's own, and it is a ROW

The owner, 2026-10-22: *"None of my family members have pictures. We should add those to
QueuePilot itself."* A photo is uploaded in the people editor (each row's **Photo** button:
Charcuterie `FileDropZone`, drop, or paste) and stored in `person_photos` in the book of record
([decision](docs/decisions/2026-10-22-a-person-photo-is-a-row-in-the-book-of-record.md)). Five
things bite:

- **The stored bytes are never the uploaded bytes.** `server/src/personPhoto.ts` reads the type
  from the MAGIC BYTES (JPEG, PNG, WebP — nothing else, never SVG), caps the upload at 15 MiB
  and the decode at 100 MP, turns it upright, center-crops it to 512 x 512 and re-encodes WebP.
  sharp writes no metadata unless asked, which is what strips EXIF and GPS — so never add
  `withMetadata()` / `keepExif()` there. `personPhoto.test.ts` proves the strip on a JPEG that
  carries a GPS block.
- **A row, not a file under `/config`, and not `cache.sqlite`.** One backup unit, the cascade
  when a person is removed, and an atomic replace. `cache.sqlite` is deletable by design.
- **`/api/people` carries `photoVersion`, never the bytes.** The web builds
  `/api/people/:id/photo?v=<version>`, which the server answers `immutable`; any other request
  gets `no-cache` + ETag. A null version means "draw initials, do not ask".
- **The TV needs no change.** `GET /api/native/people/:id/avatar` serves the owned photo first
  and falls back to the single Plex Home thumb exactly as before. The player only ever loads
  that URL (`queuepilot-player` `loadQueueAvatar`).
- **Photo writes are not undoable**, and `undoSnapshot.ts` skips them for the board-game
  routes' reason: the photo is a row no snapshot holds. Remove photo is the undo.

Fixture photos for screenshots are the invented drawings in `e2e/fixtures/photos/`; never a
real photograph. `e2e/shot-person-photos.ts` is the before/after harness.

### A person's bedtime is a wall-clock time, and never a control

`people.bedtime` is `HH:MM` (24-hour) in the server's time zone, or NULL. The owner sets it in
the people editor (each row's **Bedtime** button), `PATCH /api/people/:id {bedtime}` writes it,
and `/api/people` and the native `people` array serve it; the native catalog adds `timeZone`
([decision](docs/decisions/2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time.md)).
Two things bite:

- **Nothing may read it to decide anything.** It is shown on the TV guide and that is all. It
  never blocks, delays, or locks playback; do not add a gate, an engine rule, or a lock on it.
- **An absent key leaves it alone.** `upsertPerson()` keeps the stored bedtime unless the
  caller passes `bedtime` (null clears it), so a rename or a re-run of the mapping-file import
  never clears one set in the web app. Do not fold it into the `COALESCE` pattern the other
  fields use: null is a real answer here.

## A queue is people plus an activity

WP-5. A queue is **required people + optional people + one activity**. It is not a name. The
two product records live in a **sibling workspace repo, not on GitHub**, so they are named
rather than linked — a link from here would 404 for anyone reading this on the public repo:

- `agentic:docs/decisions/2026-08-25-a-queue-is-people-plus-an-activity.md` — the data model
- `agentic:docs/decisions/2026-08-25-the-queue-editor-is-two-trays-not-a-sentence-or-a-roster.md`

This repo's own record is
[the play identity is the group's own account](docs/decisions/2026-08-25-a-group-plays-as-its-own-account-not-its-rosters-union.md).
Five things bite here.

- **THERE IS NO QUEUE NAME. Do not add one back.** Every movies queue is called "Movies"; the
  faces on the card are what tell two of them apart. The mockup drew a "Name it for me" / "I
  will name it" switch, a written-name preview and a revert control in all three of its
  options, and none of them ship. `sets.label` is still on disk and is still what a hand-edit
  writes — it is data WP-5 migrated **from**, and the only place it is still read is the
  shelf FILTER, so that typing "manga" keeps finding the queue somebody named that.
- **Type is the ACTIVITY, never a finer content list.** Four values — `watching`, `reading`,
  `video-games`, `board-games` — and Movies & Shows is ONE of them. Anime is not a type: two
  queues under `watching`, told apart by what is in them. A finer list was rejected on a
  specific failure, not on taste: *"the Older Kids queue would show up under both Shows and
  Shorts, but I don't think of it like that in my head."* The activity is DERIVED from the
  provider (`server/src/activity.ts`) and stored only when overridden, so migrating sixteen
  queues wrote no bytes. ⚠️ The derivation falls back to the provider **id** when the kind is
  blank, because `providerKindForSet()` answers `''` for a provider this build has not
  configured — without it, an unset `KAVITA_URL` moves every reading queue to Movies & Shows.
- **A GROUP MUST RESOLVE TO EXACTLY ONE PROVIDER PROFILE.** This is the constraint the whole
  group model protects. A queue keyed on a group signs into one Plex profile no matter which
  of its people turned up, or `requires_profile` has nothing deterministic to gate on. The
  group's **own** `accounts:` wins, because it does not vary with who is there; the roster
  union is the fallback and answers only when it is unanimous. Anything else is `ambiguous`
  and `PUT /api/sets/:id/people` **refuses** it with both candidates named. ⚠️ Do not merge
  this with `people.ts accountsForGroup()` — that one is MEMBERSHIP (every account a group
  stands for, unioned) and this one is IDENTITY (the one account a session signs in as). A
  group legitimately stands for three and plays as one.
- **The household's own rules arrive through the mapping file, never through this repo.**
  "At least one of them" is `group_membership.min_present` plus `group_people.role`, and both
  are written by the owner-confirmed file in `/config` — `min_present:` and
  `optional_people:` are the two keys it gained. `min_present` ABSENT means **all of the
  required roster**, which is what every group written before WP-5 meant; defaulting the
  absence to 1 would quietly loosen all of them at once.
- **The editor is one vertical audience list.** It has three sections — Must be here / Nice to
  have / Everyone else — and "Everyone else" is the ABSENCE of a `queue_people` row, not a
  third role. Every person and group has a visible Must / Nice / Exclude control, so moving a
  row does not depend on drag and drop or a hidden menu. A group keeps its own rule summary
  beside this queue placement. `PersonFace` is Charcuterie's `Avatar`, adapted: it picks the
  person's photo and the color key, and nothing else. It was a hand-rolled stand-in until
  2026-10-22, when the library's `Avatar` (photo with an initials fallback) replaced it.

`queue_people` and `group_people` carry **no foreign key on the parent**, and `queue_people`
cannot carry one at all — `member_id` names a row in `people` OR in `groups`. A person's
deletion therefore calls `forgetMember()` explicitly, and everything else is REPORTED by
`orphanQueueMembers()`. Under `STORE_BACKEND=yaml` those tables are empty by design, so every
member looks orphaned there and the answer is a thing to look at, never a thing to delete.

## UI / Charcuterie

The media queue index uses Charcuterie cards and adaptive columns; parent queues and
filtered views move together. See [the card layout decision](docs/decisions/2026-11-01-media-queues-use-charcuterie-cards.md).
The older single-baseline shelf-heading guidance below is superseded by that record.

- **Every picker is a `Listbox`, never a native `Select`.** `Listbox` for a short list,
  `Combobox` when it is long enough to want typing. Rich options are what `<option>`
  *cannot* do, not the dividing line: a plain list of strings still gets a `Listbox`,
  because the native `<select>` paints as the OS widget and looks wrong on Windows and
  inconsistent everywhere else. Native `Select` is a compatibility hatch this app has never
  needed, and there is not one call site left — do not add the first one, and do not write
  guidance that recommends it. This app settled it on 2026-08-07
  ([decision](docs/decisions/2026-08-07-plex-channels-pickers-are-listbox-not-native-select.md)),
  and it is now the fleet standard as well. The other two records live in **sibling
  workspace repos, not on GitHub** — so they are named rather than linked, because a link
  from here would 404 for anyone reading this on the public repo:
  - `agentic:docs/decisions/2026-08-20-listbox-is-the-picker-in-every-owned-app-and-native-select-is-a-hatch-we-have-never-needed.md`
  - `charcuterie:docs/decisions/2026-08-10-listbox-and-combobox-are-the-default-and-select-is-demoted.md`
    (on `origin/master`)
- **A menu is not a picker, and the picker rule does not reach it.** `Listbox`/`Picker` is
  for a control that HOLDS a value; a list of *actions* is a Charcuterie **`Menu`**. The test
  is the row: a `menuitem` **does** something, an `option` **is** something. The two Add-to
  menus (`PendingView.tsx`, `Toolbar.tsx`) POST an add and keep no selected value, so they
  are `Menu`s — do **not** "finish the picker migration" by converting them
  ([decision](docs/decisions/2026-08-21-an-add-to-menu-is-a-menu-not-a-picker.md)). New
  Picks always insert at the top, so they stay beside the search that added them; neither
  Add-to menu has a separate position control.
  Two consequences: a `Menu` panel **portals to `<body>`**, so
  `#gresults .addtomenu` is wrong by construction and e2e reads `.addtomenu
  [role="menuitem"]` document-wide; and **no linter can catch a hand-rolled menu** — the ban
  below is on a native `<select>`, and a `<div>` full of `<button>`s trips nothing.
  `PlayMenu.tsx` is the one hand-rolled menu left, on purpose, and says why at the top of the
  file.
- **A class name is not a style — never copy one into a view it was not scoped for.** Most
  rules in `app.css` are descendant rules (`.results .addto`, `.tile .exclude`), so the same
  class on a page without that ancestor renders **unstyled** while looking styled in the
  source, in review and in the diff. It reached the owner three times in one screen
  ([decision](docs/decisions/2026-08-21-a-class-name-is-not-a-style.md)). Two rules follow:
  a control that needs a look is a **Charcuterie component**, not a class name plus a hope;
  and a class used by a **shared component** gets a **container-independent** rule, or the
  component only works where it was born. Nothing automated can catch this — Biome sees a
  string, tsc never reads the CSS, and unstyled markup passes axe — so the check is
  `server/node_modules/.bin/tsx e2e/borrowed-class-audit.ts`, which asks the browser whether
  each element matches any rule for each class it wears. It **reports, it is not a CI gate**
  (a state class on an ancestor matches nothing on purpose). The five findings it left open
  on other pages are **all fixed** as of 2026-08-21, by adopting components rather than by
  un-scoping rules. ⚠️ **THE NUMBER IS A FLOOR, NOT A CONSTANT — do not read a difference as a
  regression on its own.** Measured 2026-09-08 over four runs of the same commit: **11, 11, 11,
  13**. The floor of 11 is eight state or ancestor classes (`.editable`, `.modalbtns`,
  `.name-editable`, `.play-view`, `.queue-view` on three bodies, `.rules-shelf`), two of
  Tailwind's own `peer` primitive, and one **`.playbtn`**, which is deliberately a DOM handle
  carrying no rule — `PlayMenu`'s outside-click handler asks `t.closest(".playbtn")`, so the
  class has to exist and must not paint. **`.addanother` is a second one of those** — the queue
  search row's duplicate door, which `SearchDropdown` names in `ignoreSelector` so pressing it
  does not also fire the row's "jump to the one already here". The audit never sees it, because
  it visits routes and the results list is closed on all of them. The two extra pairs in the
  fourth run are `.badge` and `.unresolved` on `/channels`, and they appear only when that route
  paints its data before the audit reads it — the same run reported `flagged=112` there against
  `flagged=2` in its own earlier pass. So compare the CLASS LIST, not the total: a class that
  was never on it is the finding. A new class here needs a reason written down at this line.
  **Read again 2026-12-22, with the rule-based queue's editor open: 24 pairs, and no real case.**
  Four classes joined the list, each with its reason: `.collapsed` is a state class the shelf's own
  children read; `.sharedplex` exists for `#setmodal .sharedplex .libs`; `.showsonly` is read only
  under `body.movies-channel`; and `.lanes-sec` on a Picks shelf takes its muted color from
  `.queue-card-meta` around it. `.playbtn` and `.editable` each count once more, on the
  rule-based queue's page.
  (The earlier figure of 18 at this line was never reproduced and is withdrawn.) ⚠️ Do not trust a zero from it — its first
  draft returned zero on every route, which was a bug (CSS nesting gives every `CSSStyleRule`
  a truthy empty `cssRules`). Confirm the self-test probe fires.
- **A BARE ELEMENT SELECTOR in `app.css` is the same override, aimed at every component at
  once.** `header`, `section`, `article` and `dialog` are landmarks a COMPONENT renders too:
  Charcuterie's `Card` puts its heading in a `<header>`, so `header { position: sticky; top: 0;
  z-index: 10 }` — written for the page header — reached every card on the page. Each
  board-game card's title stuck to the VIEWPORT top and painted over the real header, same
  z-index and later in the DOM, wearing the page header's background, padding and hairline.
  The page header is **`#apphead`** now and every one of its eleven rules is scoped to it. Two
  bare element rules are left on purpose and say so where they sit: `h3` (Tailwind preflight
  strips the UA heading size and three modal `<h3>`s had nothing left) and `button`
  (`font: inherit; cursor: pointer`). Neither sets position, paint or box. **A new one needs
  the same kind of note, or a scope.** `borrowed-class-audit.ts` cannot see this — it asks
  about CLASS names, and an element selector carries none.
- **A control is a Charcuterie component configured by PROPS, not an app class name.** When
  `@charcuterie/ui` ships the thing, use it: a pressable control is a `Button` /
  `ButtonLink` / `IconButton` with `appearance` / `intent` / `size`, a pill is a `Badge`, a
  label over one control is a `Field` and over several a `FieldGroup`. **A `className` on a
  Charcuterie component is a smell** — `app.css` is unlayered and Tailwind's utilities are in
  `@layer utilities`, so *any* app rule outranks the component it lands on. It is never a
  tweak; it is a silent override. `#selbar button` was the third time this bit, and it
  reached two `Picker` triggers and a `Badge` nobody had thought about: the rule was written
  for hand-rolled buttons and a `Picker`'s trigger IS a `<button>`. This is the stronger half
  of the borrowed-class rule above — it binds a class that **does** match too, which is why
  `borrowed-class-audit.ts` cannot see it
  ([decision](docs/decisions/2026-08-21-a-component-configured-by-props-not-a-borrowed-class.md)).
  Three exceptions, and they are the whole list: **app layout** (page scaffolding, grids, the
  gap between two form blocks) is not a component-library concern and may sit on a
  component's outer element when it sets position and spacing only; **a shape the library
  cannot express yet** (the two-part Collection chip) keeps its app class and says why; and a
  **DOM handle** — `data-testid`, or a class used *only* as a selector and carrying no rule,
  which is what `#dyn-lineup` had to become because `FieldGroupProps` forwards nothing but
  `className`. ✅ The two upstream gaps this file used to warn about are **closed** as of
  `@charcuterie/ui@3.7.0`: `FieldProps` and `FieldGroupProps` now spread their rest props,
  and `Checkbox` takes a `description`. They land on different elements and the difference is
  not a preference — `Field` **clones** onto its one child, so its rest props are that
  **control's** (`name`, `placeholder`, `aria-*`, `ref`) and only `className` stays on the
  wrapping `<div>`; `FieldGroup` **wraps**, so its rest props are the **`<fieldset>`'s**
  (`id`, `hidden`, `data-testid`, `ref`). A box that needs a handle on itself — an `id` for a
  shot script, a `hidden` that takes the label with it — is a `FieldGroup`, even when it
  holds one control.
- **An in-app navigation that looks like a control is a `ButtonLink`, and the app injects its
  router.** `@charcuterie/ui` is router-agnostic: `ButtonLink` renders a plain `<a href>`
  unless the app fills the **link seam**, and a plain `<a>` to an in-app path is a **full
  reload** — the SPA boots again and the query cache goes with it. `main.tsx` wraps the tree
  in `RouterLinkProvider link={ReactRouterLink}` (from `@charcuterie/ui/react-router`, an
  optional peer on its own entry point, so the base package never resolves `react-router`),
  and `getIsRoutedHref` still hands another origin, `mailto:` and a `#fragment` back to the
  browser — which is why the Plex and Kavita launchers keep opening a new tab. The header's
  Narrow-View back row was a bare `<a href>` and **did** full-reload; that is what the seam
  fixed. A `<Link>` in a hand-painted skin is the thing this replaces, not an alternative
  to it.
- **The button migration is finished, and what is still a raw `<button>` is a decision.**
  65 hand-rolled buttons became Charcuterie components over 2026-08-21/22, and the skins
  went with them — `.primary`, `.accent`, `.ghost`, `.tagbtn`, four modal-footer skins and
  five element selectors are all deleted. **Eight** raw `<button>`s are left, and each is
  deliberate, so do not "finish the migration" by converting them:
  - **`Modal`'s `.modalx`** — the app's `Modal` is hand-rolled (a `<form>` plus the
    `busy.openModals` guard), and its round scrim ✕ is part of that shape. Converting the
    MODAL is the change; the close button is not separable from it.
  - **`PosterTile`'s `.tileplay`, `.remove`, `.check` and `.lanebtn`** — chrome positioned
    ON the artwork: a play circle, a ✕, a selection mark and a lane action. These are not
    control shapes the library expresses.
  - **`QueuesView`'s two `.scroll` arrows** — a 44px full-height gradient over the strip's
    edge, revealed on hover. A fade, not a button.
  - **`LandingFilterBar`'s `#peopleedit`** — the only one of these blocked on the LIBRARY
    rather than settled. It is a chip-shaped button in a row of chip-shaped `<Link>`s, and
    `BadgeButton` would split the row. It needs a `BadgeLink`, which does not exist yet.
    (`GroupBar` was this file's name for that component until 2026-08-26.)

  Everything pill-shaped and pressable is a **`BadgeButton`** (`@charcuterie/ui@3.10.0`),
  built for this app's setting tags, the outline pencil Edit pill, two start chips and a
  pool's Exclude. It shares `Badge`'s paint through one hook upstream, so a tag you can
  press and a tag you cannot are now the same pill; they were different sizes before.
  **✕ and ✓ share one trailing stack** (✕ on top); Edit sits with the labels, not next to ✕
  ([decision](docs/decisions/2026-08-25-checkmark-under-x-edit-by-the-labels.md)).
- **A card you can press is `ActionTiles`; a card that stays chosen is `RadioGroup
  itemShape="tile"`. This app has both, on purpose — do not unify them.** Ask what a press
  does. Tonight's activity and queue choosers HOLD a value that the Go button reads, so they
  are radios. The "Queue type" modal's *Picks* / *Rules* cards OPEN THE NEXT STEP and then
  cease to exist, so they are `ActionTiles`. Both draw the same box, from one
  `tileStyles.ts` upstream. ⚠️ **Never reach for a `Button` with `height: auto` to get a
  wrapping card** — a `Button` is sized by `h-(--control-height-md)` and carries **only
  `px-*`**, so removing the height leaves `padding: 0` down the block axis and the title
  lands flush against the top border. That is exactly how this modal shipped, and nothing
  here could report it: the class really was in the DOM, tsc never reads the CSS, and
  unstyled markup passes axe
  ([decision](docs/decisions/2026-09-01-the-queue-type-chooser-is-an-actiontiles-not-two-buttons.md)).
- **`.subhint` is scoped to a modal or view id — every single rule for it.** A new modal's
  hint paragraph needs `#<id> .subhint` added to the matching rule, or the class paints
  nothing and Tailwind preflight leaves the paragraph at `margin: 0`, flat against whatever
  is below it. The queue-type chooser shipped that way. This is the `.subhint` instance of
  [a class name is not a style](docs/decisions/2026-08-21-a-class-name-is-not-a-style.md).
- Pickers go through **`SelectListbox`** (`web/src/components/SelectListbox.tsx`), a thin
  adapter over `@charcuterie/ui`'s `Picker`, so a call site is one element with
  `options`/`value`/`onChange`. Two things in it are this app's and must survive any
  refactor: **`data-value` inside every option label** (how `e2e/pick.ts` picks) and the
  **`id` → `data-testid` swap** (how the browser suites find a trigger)
  ([decision](docs/decisions/2026-08-13-selectlistbox-adopts-the-shared-charcuterie-picker.md)).
- The trigger is `Picker`'s default **`appearance="outline"`** — a form control standing
  where a `<select>` used to, so it wears a border and the page surface. Solid neutral reads
  as a filled button, which is obvious in light mode. Don't override it.
- **Key a picker on its second writer, never on its value.** `selectedValue` is a *seed*, so
  a value changed from outside (the router, a reset, a server round-trip) needs a remount to
  keep the panel's checkmark true — but keying on the value itself remounts the control under
  the user's own focus
  ([decision](docs/decisions/2026-08-02-uncontrolled-components-are-keyed-on-their-second-writer.md)).
  The `#chchannel` / `#chprofile` pair in `ChannelsView.tsx` is the worked example.
- **The picker rule is machine-enforced, by Biome and by ESLint.** The root `biome.json`
  extends **both** `@charcuterie/biome-config` and `@charcuterie/biome-config/app`; the
  second is a delta that bans a raw `<select>`, a `<Select>` and the `Select` import via
  `noRestrictedElements` + `noRestrictedImports`. The root `eslint.config.mjs` is the
  fleet preset, `createAppConfig` from `@charcuterie/eslint-config`, which adds
  `charcuterie/no-raw-select` and `charcuterie/prefer-listbox-over-select` over `web/`.

  **Both entries, and the order matters.** Biome does not resolve a nested `extends` inside
  an extended config, so a lone `/app` would give you the picker rules and silently revert
  the entire house style — 60 columns, no semicolons, the Tailwind CSS parser — to Biome's
  stock defaults, with no error at all.

- **Lint covers `web/`, `server/`, `shared/` and `e2e/`, from the root: `pnpm run lint`.** It
  runs `biome check` and then `eslint .` in check mode, and CI runs the same script; `pnpm run
  lint:fix` writes. Both configs are adopted whole from Charcuterie, and a house rule that
  belongs to the fleet is changed there, never turned off here. `.mjs`, because the root
  declares no module `type`. Every ESLint rule and every Biome rule is at the preset's level;
  `biome.json` lowers none
  ([decision](docs/decisions/2026-11-14-every-biome-rule-is-at-the-preset-level.md)).
  **A warning fails the run like an error**: `lint` is `biome check --error-on-warnings && eslint . --max-warnings 0`
  ([decision](docs/decisions/2026-11-14-lint-warnings-fail-ci.md)). An unused `eslint-disable`
  comment is an error. Fix a finding in the code: `defined()` (`shared/defined.ts`, which
  `server/src/defined.ts` re-exports) or a guard instead of a `!`, an Effect Event (`useEffectEvent`, or
  `web/src/hooks/useEffectOnChange.ts`) instead of a hook dependency that would make an
  effect run at new times. A `biome-ignore` is for the same boundary shapes as below, with
  the contract in its reason. A name that something
  outside TypeScript fixes (an HTTP, YAML, SQLite, MQTT, Plex or Kavita field, or one an
  untyped e2e stub reads) keeps its name, with an `eslint-disable-next-line` and a reason on
  that line; never rename one of those to satisfy the linter. Biome does not sort imports in `e2e/`, because there the import order is the
  order modules run
  ([decision](docs/decisions/2026-11-14-every-lint-rule-is-at-the-preset-level.md)).
- **In `web/src/styles/app.css`, the first rule that ends in a selector must be the least
  specific one.** Biome's `noDescendingSpecificity` remembers the FIRST rule for each last
  compound selector (`p`, `h1`, `.field`, `.libs`, `a:hover`), across `@media` blocks too, and
  reports every later rule that is less specific. A new rule may follow a more specific one only
  when a less specific rule with the same ending already comes first. Otherwise move the least
  specific rule up, with a comment that says why (search the file for "Here, ahead of").
  Moving a less specific rule earlier never changes which of the two wins. Check that the move
  does not pass a rule of the SAME specificity that styles the same element
  ([decision](docs/decisions/2026-11-14-every-biome-rule-is-at-the-preset-level.md)).

## Routing

**A react-router `<Routes>` table in `web/src/App.tsx` decides which page renders. There is no
parsed pathname any more** ([decision](docs/decisions/2026-08-27-the-route-table-is-react-router-not-a-parsed-pathname.md)).

- **The paths are constants in `web/src/lib/routePaths.ts`**, and the table renders those
  constants. `web/src/lib/routePaths.test.ts` runs react-router's own `matchRoutes` over the
  same constants, so the pure test and the app cannot disagree. Add a route in both places at
  once: the constant, and the `<Route>` that uses it.
- **A view mounts only on its own route.** Until 2026-08-27 every view was mounted at all
  times and toggled the `hidden` attribute, which is what the vanilla app did — nine `<main>`
  elements on every page, eight of them empty. If you are reading a comment that says a view
  is "permanently mounted", it is stale; say so and fix it.
  - A consequence worth knowing: **an e2e suite may no longer read a page it has navigated
    away from.** `routing-test.ts` did, and it now reads the link before clicking it.
  - The `#id:not([hidden])` selectors seventeen suites use still work — an element with no
    `hidden` attribute matches `:not([hidden])`.
- **Each work page states its own chrome.** `components/Page.tsx` takes the heading, sub-line,
  back target, document title and body classes as props. It composes Charcuterie `Shell`,
  `Header`, `Rail`, `Nav` and `Main`, then renders `NowPlayingBar` with the view. The task home
  draws no work-page shell, so it calls `usePageChrome` on its own.
  There is no `computeChrome()` switch — that was the hand-rolled router wearing a different
  hat.
- **`AppFrame` is the pathless layout route** and holds what outlives a page: the store load,
  the live subscription, the selection bar and the seven lazy overlays. It is also the one
  place `trackRouteOrigin` is called, because the back button's target is the page you came
  FROM and react-router does not expose that.
- **A moved address keeps working.** `/admin`, `/g/<id>`, `/queues`, `/collection` and `/tonight` each have a
  LEGACY route that paints the page they moved to and rewrites the URL underneath
  (`replace`, never a push). A `<Navigate>` would blank the screen for a frame, and these are
  addresses people bookmarked.
- The server's SPA fallback (`hasSpaFallback: true`) is half of this and lives in another
  package. `e2e/routing-test.ts` pins the two halves together and runs on every PR.

## The store

**`/config/queuepilot.sqlite` is the book of record.** Sets, queues, entries, groups, pending
and the lead cooldowns are ROWS as of WP-2
([storage](docs/decisions/2026-08-23-sqlite-is-the-book-of-record-and-cache-sqlite-stays-derived.md),
[driver](docs/decisions/2026-08-23-the-data-layer-is-node-sqlite-not-better-sqlite3.md),
[the fold](docs/decisions/2026-08-23-promote-sqlite-folds-into-the-book-of-record.md)). Six
things bite here and each has already cost something:

- **The derived cache validates on Plex's `updatedAt`, NOT on a clock — do not "adopt" a TTL
  over it.** `@charcuterie/server/http` (0.4.0) offers `createHttpCache` + `createThrottle`,
  and four other apps in the fleet are candidates. This one is **partial at best**: the two
  tables that cache a Plex read — `leaves` and `collection_children` — prove a row current
  with `LeavesValidator` / `CollectionValidator` — an identity test on `updatedAt` and `viewedLeafCount`, with `?? -1`
  so an absent field fails instead of matching a 0. That is a stronger freshness signal than
  any lifetime, because Plex tells us the item did not change. The library has **no validator
  hook**, so adopting the lifetime policy here would trade a correct answer for a timer. Wait
  for the hook. The smaller tables could adopt today, which is churn for very little.
- **`/config/cache.sqlite` is a DIFFERENT FILE and stays deletable.** Two files, never one.
  Merging them makes the deletable file undeletable — a schema bump would delete the
  household's queues without asking. `server/src/cache.ts` is untouched by WP-2 and should stay
  that way. `/config/promote.sqlite` no longer exists; do not reintroduce a third durable file.
- **A wire id is the primary key TEXT and is migrated verbatim.** `sets.id`, `queues.set_id`
  and `groups.id` are what an NFC card carries and what Home Assistant puts in
  `{"set": "<id>"}`. A surrogate INTEGER key would put a translation table between a piece of
  cardboard and the queue it plays. Never rename, trim, case-fold or re-slug one, and prove a
  migration by asserting the EXACT strings — a count of twenty passes even if all twenty were
  replaced.
- **YAML is a bridge for one release.** `STORE_BACKEND=sqlite` (default) reads rows;
  `STORE_BACKEND=yaml` is the rollback and is WP-1's implementation, untouched.
  `STORE_YAML_MIRROR` (default on) is what makes that rollback real — the SQLite store writes
  the four files on every mutation, each through `mirrorWrite()` in `store/migrate/yaml.ts`. The
  rows are newer than the file until that write ends, so a read must not import it before then,
  and a write records its own file only. When the mirror goes, so does the rollback, `sse.ts`'s
  watcher and the SMB hand-edit path.
- **A row keeps its whole mapping as JSON in `data`; the queryable columns are
  `GENERATED ALWAYS … VIRTUAL` over it.** They are real columns — index them, filter on them —
  and they cannot drift from the payload. Do NOT add a hand-maintained duplicate column, and do
  not promote a field into a stored column until its shape is settled (that is WP-3's and
  WP-5's job). ⚠️ `PRAGMA table_info` **omits** a generated column; it is `table_xinfo` that
  lists them, and reading the wrong one makes `addMissingColumns()` re-add every generated
  column and throw `duplicate column name` on the second boot.
- **Every write goes through `prepareChecked`.** node:sqlite binds NULL for a named parameter
  the caller FORGOT, where better-sqlite3 throws (WP-4a driver difference #6). An UNKNOWN key
  still throws, so a typo is caught; an omission is silent data loss. Do not call
  `db.prepare(...)` directly for a write under `store/db/`.
- **`store/schema.sql` is the reviewable artifact and `schema.generated.ts` is its compiled
  twin.** Run `node server/scripts/generate-schema.mjs` after every schema edit;
  `store/schema.test.ts` fails when it is stale. The production image ships only
  `server/dist/index.js`, so a schema read off disk at boot works everywhere except the
  container.

Undo/redo still works and did not need a redesign: `readRawSnapshot()` serializes the store's
own rows to their YAML projection, so `history.ts` is unchanged — and the projection is
**byte-identical** to the file it came from, measured on the live 309-line `sets.yaml` and
782-line `queues.yaml`. That is what the `presentation` column on each row buys: a comment
attached to a key inside a mapping, a blank line between two queues, a hand-typed
`- {title: "X"}` still flow, a quote mark. **So the cutover reformats nothing.** If you add a
field to a row and the YAML starts churning on save, that column is where to look.

## The collection

Board Game Picker's fifteen tables absorbed into the book of record in WP-4b. **Twelve of them
are here under a `board_game_` prefix; `players`, `groups` and `group_players` are not** — they
merged into `people` / `groups` / `group_people` rather than arriving as a second identity
system. There is exactly one people table and one groups table, and there is no
`STORE_BACKEND=yaml` half of this: the absorb skips that backend entirely.

Same public/private split as everywhere else in this file. The schema, the algorithm and the
queries are here; the collection, the rulings and the play log are in App-Configs. Five things
bite, and four of them bite silently.

- **The grouping rules are ROWS, not source**
  ([decision](docs/decisions/2026-08-23-the-collections-grouping-rules-are-rows-not-source.md)).
  The absorbed app kept a hand-curated table of the owner's rulings about his own shelf inside
  `import/grouping.ts`. They are answers about one household, so they are data: they seed from
  `<config>/board-game-grouping-seed.yaml` and the Merge editor on each Collection card writes
  the rest. The shape
  is documented by `server/src/store/migrate/board-game-grouping-seed.example.yaml`, whose
  titles are invented. **Do not vendor the real table into this repo**, and do not add a
  `reason` column — each ruling has a dated decision record in the private workspace repo, and
  a column would be a second, worse copy of the argument.
- **A merge is written in ONE place, `store/db/boardgameMerge.ts`, and it must stay reversible**
  ([decision](docs/decisions/2026-12-22-a-merge-remembers-what-each-title-brought.md)).
  `board_game_merged_titles` records what each merged title brought, and a split reads it to give
  the plays, claims, tags, links, and ways to play back. **A new table that hangs off
  `board_games` must be added to `FACT_TABLES` or moved by hand there**, or `ON DELETE CASCADE`
  deletes its rows at the next merge with no error. A game id from outside (a queue entry, a URL)
  can be a merged title's: read it through `getBoardGame()` and write with `game.id`.
- **An import never deletes a game that has records**
  ([decision](docs/decisions/2026-12-23-an-import-never-deletes-a-game-that-has-records.md)).
  A box on the shelf keeps its game (`GroupingRules.currentGames`); only a new box is matched by its
  name. **A new table that hangs off `board_games` also needs a line in `deleteEmptyTitles()`** in
  `store/db/boardgameImport.ts`, the one place that deletes a game after an import.
- **A running game is a play that is not over, and only a person ends it**
  ([decision](docs/decisions/2026-12-23-a-running-game-is-timed-on-the-server-and-ends-only-when-somebody-says-so.md)).
  `store/db/boardgameRunning.ts` is its one writer. `board_game_running.id` becomes the play's id, and
  a merge and a split move both through `PLAY_TABLES`. No timer, sync, or second Start may end it or
  log it. `duration_seconds` is NULL for a play that nobody timed; never write zero for that.
  `GET /api/board-games/plays/running` and the live event `board-game` are read by other apps:
  [the fields](docs/running-game-api.md) are only added to.
- **A `prefix` is a LITERAL and the store never compiles a pattern out of a text column.** The
  seed reader REFUSES a prefix carrying regular-expression punctuation, because a rule that
  looks like a pattern is a rule somebody expected to be executed. The match is a word boundary
  so a one-word rule does not swallow a longer word that starts the same way.
- **`is_excluded_source` is the column the whole migration was shaped around.** `'owner'` means
  a human took the title off the shelf; `'sync'` means an upstream refresh removed it. A sync
  may take back its own removal and must never take back the owner's. It is **present in the
  live database and absent from the source repo's `schema.sql`**, so the copy was built from
  `PRAGMA table_xinfo` rather than from the file — and every table was, because the class of
  bug matters more than the one instance. Losing it merges 22 hand-excluded titles with 116
  sync-removed ones and the next sync re-offers all 22.
- **`board_game_known_how` and `board_game_play_people` hold the SOURCE app's player ids until
  the gated people import re-keys them**, and that is deliberate. Neither has a foreign key,
  for the reason `group_people.group_id` has none: a constraint would refuse every row until
  the gate opens, turning "not yet re-keyed" into "lost". `unresolvedPersonIds()` reports them,
  the way `orphanGroupIds()` does — a thing to look at, never a thing to delete. Absorb-first
  and confirm-first both converge, because the absorb also resolves through `people.source_id`.
  A known-how row is the one that must not be mis-attributed: it is a claim a person STATES,
  which a play may renew and must never invent, and it **appears on no screen attached to a
  name**, so a wrong one is never noticed.
- **A play with NOBODY at the table is normal, and the migration carries it across as it found
  it.** Every play in the live collection arrived through the anonymous landing — the one
  another app hands you when you are already standing at a table — so `board_game_play_people`
  is EMPTY while `board_game_plays` is not. **Do not invent a participant row to make the data
  look consistent, and never back-fill one from the roster, the known-how table or the previous
  play.** A play may RENEW a known-how claim and must never CREATE one; a claim on the wrong
  person shows up beside no name and is therefore never caught. The empty table is the correct
  result, and `boardgames.test.ts` pins it as one.
- **✅ THERE IS ONE BOOK OF RECORD, AND IT IS THIS ONE. The absorb is a ONE-WAY DOOR (WP-4d).**
  It used to REPLACE all twelve tables whenever the source file's fingerprint changed, which was
  safe only while nothing here wrote them. WP-4d landed the writers, so
  `store_meta('boardgames','retired_at')` latches at the end of the boot hook once `board_games`
  holds rows, `importBoardGames()` then refuses — **including under `force`** — and
  `board-game-picker-import.sqlite` is renamed to `.retired-<timestamp>`. Do not add a flag that
  re-opens it. Getting back is two manual steps with the app stopped: rename the file back AND
  delete the meta row.
  ([decision](docs/decisions/2026-08-25-the-collection-absorb-is-a-one-way-door-and-the-source-file-is-retired.md))
- **The grouping SEED is NOT retired with the source file, and the two are not the same kind of
  thing.** The source file carried rows that REPLACED ours; every seed insert is
  `ON CONFLICT DO NOTHING` and can only ADD. `seedGroupingRules()` keeps reading
  `board-game-grouping-seed.yaml` on every start, gated on its own fingerprint. An `owner` row
  wins over every seeded one, so a changed seed cannot reverse what the Merge editor wrote.
- **⚠️ RETIRING THE SOURCE FILE IS NOT RETIRING THE APP.** The sibling app, its host, its
  Homepage tile and its repo are all still running. That transfer is WP-10 and it is behind an
  explicit owner gate. Nothing in this repo may redirect, archive or stop it.
- **THE MQTT TOPICS ARE THE SIBLING APP'S AND DID NOT MOVE.** `board-game-picker/cmd/sync` in,
  `board-game-picker/resp/sync` out, `board-game-picker/status` retained. Home Assistant
  publishes that tick on a schedule and templates `isOk` off that response to decide whether to
  notify, so the handler moved and the contract did not. The base reads wrong and is right;
  changing it means editing the HA package in the same change, and that is WP-10's, never a
  tidy-up. `e2e/board-game-sync-mqtt-test.ts` gates it against a real broker, because every part
  of that contract is a string or a key name that nothing else in this repo reads — rename one
  and typecheck, the unit tests, the build and the startup log all stay happy while the nightly
  silently stops.
- **HA owns the board-game sync schedule and there is no TrueNAS cron. Do not add one, not even
  as a side effect.** QueuePilot's five-minute session top-up and fifteen-minute pull-list
  maintenance are the application-lifecycle exception: the app owns those timers and publishes
  each result on `queuepilot/resp/topup`
  ([decision](docs/decisions/2026-08-28-queuepilot-owns-its-top-up-timer.md)).
- **The writers are `store/db/boardgameImport.ts`, `boardgameSync.ts` and `boardgameEnrich.ts`,
  and they run as four MQTT-triggered jobs.** `boardgames/jobs/` holds them —
  `sync-bgg`, `enrich`, `link-rulebooks`, `link-videos`, in that order, and deliberately NOT
  `&&`-chained so an upstream outage does not skip the night's rulebook links. Three judgements
  in them are load-bearing: `sync-bgg` **refuses an empty collection** rather than marking every
  title removed; `link-videos` writes an **explicit empty list** for a title with no teach video,
  which is what removes a dead link; and `enrich` skips edition matching when the title's own
  upstream id is not any owned box's, because a family listing is not a box and matching against
  it picks art for a different game. A terminal runs one step through
  `server/src/tools/board-game-sync.ts`.
- **The provider is fully in process — the write came home in WP-4d.** WP-4e swapped
  `providers/board-game-picker-client.ts` onto `store/db/boardgames.ts`;
  `providers/board-game-picker.ts` did not change, which is the proof the seam was in the right
  place. `logPlay()` was the one call left on the wire and is not any more, because the bullet
  above stopped being true; `boardGamesRepositoryClient` builds no HTTP client at all.
  ⚠️ **A play logged from a TILE records `personIds: []`, stated rather than defaulted, and that
  is correct** — whoever pressed it is not filling in a form, and a play may RENEW a known-how
  claim but must never INVENT one. The screen that asks who was at the table is the Collection
  screen, through `POST /api/board-games/plays`. Do not "improve" the tile path by guessing the
  roster. Covers come off `board-game-images/`, whose directory is `imagesDirectory()` — ONE
  definition, shared by the writer and all three readers, because the enrichment made
  `BOARD_GAME_IMAGES_PATH` load-bearing. `BOARD_GAME_TRANSPORT=http` puts the reads AND the write
  back on the wire the way `STORE_BACKEND=yaml` puts the store back on the files, and keeping the
  HTTP client runnable is what lets `e2e/board-game-transport-parity-test.ts` compare the two on
  every CI run rather than once
  ([decision](docs/decisions/2026-08-25-the-board-game-provider-reads-rows-and-still-posts-a-play-over-http.md)).

Staging the source file is `server/src/tools/stage-board-game-collection.ts`, dry run by
default. **Use it rather than `cp`.** The sibling app runs in WAL mode, so copying the
`.sqlite` alone leaves whatever happened most recently in a `-wal` beside it and produces a
file that opens, queries and is quietly out of date — and plays and known-how are exactly the
tables that get the newest writes. The tool copies the three files together, checkpoints the
COPY (never the live file, which another process owns), leaves the copy out of WAL mode so the
artifact is one file, and prints the row count of all fifteen tables on both sides. **A
disagreement means the copy was torn and nothing is staged.**

⚠️ **The staging tool is SPENT on the live system, and that is not a bug.** It writes
`board-game-picker-import.sqlite`, which the absorb no longer reads once `retired_at` is
latched — so a stage that "works" now changes nothing at all. It is still the right tool for a
FRESH container that has never held a collection, and it is still how the one-time cutover was
done. On a store that already holds the collection, staging again is a no-op and re-absorbing it
is the data loss the latch exists to prevent.

## queues.yaml

**Every entry is a MAPPING** — `{ratingKey, title}` for a home-server item,
`{ratingKey, title, plex_server}` for a shared-server item, `{collection: "<name>"}` for a
collection, `{title: "<text>"}` for a title with no key yet. A bare string (`- "Duel (1971)"`,
`- 12345`, `- "Collection: X"`) is the pre-2026-08-21 form: `loadEntries()` refuses it BY ENTRY
and logs the mapping to write, so that one line stops playing and the rest of the queue does not
([decision](docs/decisions/2026-08-21-a-queue-entry-is-an-object-and-carries-its-rating-key.md)).

Four things follow, and each has cost something already:

- **`entryKey()` names ONE LINE, and it still keys a scalar.** `id:<opaque>` when the mapping
  carries an id, else `server:<plex_server>:rk:<n>` for a shared Plex item, else `rk:<n>`, else
  `title:<text>`. A Plex rating key is unique only inside one server; the server scope is part
  of item identity, not a duplicate-line escape hatch. Roughly sixty call sites, both SQLite
  primary keys (`queue_entry_history`, `lead_cooldown`) and every `?only=<key>` URL are written
  against one-key-one-line, so **do not widen it to mean "the same item"** — the looser item
  test is a separate check (`entryIdentity.findDuplicateItem`). Two of the three reasons this
  file used to give for the pin were **false at HEAD** and are gone: there is no Python second
  writer (`queue_builder/` was deleted in `7bf01e0`), and `e2e/fixtures/golden/` records **no**
  entry key — none of `curated.json`, `engine.json`, `passthrough.json` or `routing.json`
  contains an `rk:` or a `title:`. What the goldens pin is the play list, not entry identity.
- **A queue can hold the same file twice, and the optional `id` is how.** `entryKey()` reads it
  FIRST, `addItem` mints one ONLY for an add that would otherwise be refused as a duplicate, and
  an entry with no id keys byte-for-byte as it always did — which is why every pinned entry-key
  string in `e2e/` passed unmodified. A hand-written duplicate key with no id is refused BY
  ENTRY by `loadEntries()`, like a legacy scalar
  ([decision](docs/decisions/2026-09-01-an-entry-can-carry-an-id-so-one-file-can-hold-two-lines.md)).
  ⚠️ **Both copies of `entryKey()` change together** — `server/src/queues.ts` (write side) and
  `server/src/engine/resolve.ts` (read side); `e2e/play-one-entry-test.ts` is what notices when
  they disagree.
- **No writer may emit a scalar.** `queues.toEntryObject()` normalizes at the write boundary
  (the HTTP API still accepts a bare title — only the disk shape changed), and `entryNode()` no
  longer collapses an entry back to a string when its last override is cleared.
- **A fixture with a bare string fails the gate that reads it.** They were all rewritten; a new
  one must be written as a mapping.

### A section window: `start.position_ms` and `end.position_ms`

An entry can say WHERE INSIDE its first played unit playback begins and where it stops. One
mechanism, two independent keys on the entry mapping, and all four combinations are valid — the
pair with neither is today's behaviour unchanged
([decision](docs/decisions/2026-09-01-a-start-point-carries-a-position-and-end-is-its-mirror.md),
design `docs/clip-playback-design.md`). **The window PLAYS as of 2026-09-02** — the head starts
on playMedia's offset, every other unit is seeked after the player advances, the end mark fires
Companion `skipNext`, and the lineup moves on. What is still missing is the **editor control**.

Four things bite, and the first one already did.

- ⚠️ **A MOVIE SECTION HAS NO SERIES AND NO EPISODE.** `normalizeStart()`'s first line used to
  be `if (!hasSeries && src.episode == null) return null` — correct while a start could only
  pick a UNIT, and a silent discard of every film section the day a position joined it. It reads
  all three fields now. `e2e/yaml-roundtrip-test.ts` and `server/src/sectionWindow.test.ts` both
  pin the movie case for that reason.
- **THE PAIR RULE LIVES ON THE WRITERS, not on the route.** `end` must be **strictly after**
  `start`; equal is refused BY NAME and never swapped, because a swap hides the typo that made
  it. Both `setStart` and `setEnd` ask, because either one can be the second of two
  individually-valid writes that together invert the window — set `end: 90s`, then set
  `start: 120s`. A route-level check reads one side off the request and the other off a file it
  has not locked, so it cannot close that. `rewriteEntry`'s mutator returns `false` to refuse,
  which leaves the file exactly as it was found; the caller gets `{ok: false, error}`, and a
  plain `{ok: false}` still means "no such entry".
- **The sparse rule, and `hasSection` must agree with it.** An absent, blank, negative,
  non-numeric or `null` position DROPS its key; a `start` left with none of its three fields is
  `null`, never `{}`. `entryFormat.toPositionMs()` is the ONE coercion, and `hasSection()` —
  which decides an add is deliberate and mints an `id` — calls it rather than testing
  `Number(...)` itself. It used to: `Number(null)` is `0`, so a CLEARED window read as a section
  at offset zero. Zero is a real value, so every test is `!= null`, never truthiness.
- **Playing a section is a PROVIDER CAPABILITY, and it is Plex alone.** `Provider.playsSections`
  on the instance, `PLAYS_SECTIONS` in `providers/config.ts` keyed by KIND so the API answers
  with no token and no instantiation, surfaced as `plays_sections` on `ProviderPublicView`. Same
  shape as `stampsQueuedAt` and `DELIVERY`, and the same rule as
  [the watch-history capability](docs/decisions/2026-08-30-the-watch-history-source-is-a-provider-capability-and-queuepilot-is-the-fallback.md):
  a backend that cannot serve a section offers **no control** rather than accepting one and
  playing the item in full.

### Playing a section: two plans, one watcher, and an index for a key

`server/src/section.ts` holds the windows; `resume.ts`'s watcher drives both plans off one
`/status/sessions` read. Five things here have already been got wrong once, on paper or in the
tree, and each is cheap to get wrong again.

- ⚠️ **THE SECTION PLAN IS KEYED BY PLAYQUEUE INDEX. Never re-key it by ratingKey.** One queue
  can hold the same file twice since #300, and a `Map<ratingKey, ms>` physically cannot hold two
  windows for one file — the second would overwrite the first, and `resume.ts`'s
  `seen: Set<string>` would answer `already considered` for the second occurrence and never
  seek it at all. `readPlayQueue().selectedOffset` is the only signal that says which
  OCCURRENCE is playing, it is READ rather than assumed (Plex reorders, drops what a token
  cannot see, and a top-up inserts mid-queue), and an ambiguous reading DECLINES. A section
  seek on the wrong occurrence is worse than no section.
- **ONE watcher, not two.** Both plans answer the same event, so they share one read and one
  loop. Two timers would double the reads of one endpoint and let two decisions race over one
  item. The precedence is a single `if`, and it is the rule the feature turns on: **an AUTHORED
  section outranks an INFERRED resume marker** — the provider's viewOffset AND the queue's own
  ledger position. A `SectionDecision.isSpent` keeps that true for a whole item rather than one
  read; without it the read after a start seek falls through and a resume marker drags the
  viewer back out of the section that was just set up.
- ⚠️ **Do NOT apply the resume filters to a section.** `RESUME_MIN_MS` (30 s) would drop a
  section starting at 0:12, `RESUME_MAX_FRACTION` (0.95) would drop a closing-gag section, and
  `viewCount >= 1` would drop a section of any film already watched. All three are correct for
  an inferred marker and wrong for an authored one.
- **The advance is `playback.transport('next')` — never `advanceSession()`**, which rebuilds
  the whole playQueue and restarts playback (`topup.ts` names that as the thing to avoid). The
  read before the mark BOOKS the read at it (the `mark` trigger) rather than polling up to it.
  Measured overshoot past the mark: **475 ms mean, 900 ms worst**, of which 50 ms is the two
  round trips and the rest is Plex's ~1 s position grain — see `docs/clip-playback-design.md`
  § Measured, from `e2e/resume-latency-test.ts`.
- ⚠️ **A SECTION BOUNDARY IS NOT AN ABANDONED PLAY, and `finished.ts` cannot tell from the
  position.** A section entry stops at 40% by design, which is exactly what walking out looks
  like. So `section.ts` records a boundary when the watcher ITSELF issues the `skipNext`, and
  `finished.ts` claims it: on `watch_history: queue` the line is recorded COMPLETE, and on
  `watch_history: provider` nothing is written and Plex judges (so a windowed entry on provider
  history replays every sitting — deliberate, per the decision record). A windowed item also
  saves NO live position: that writer matches by ratingKey, so while the second section played
  it addressed the first section's ledger row, and `savePosition` clears `is_completed`.

### Watch history is queue-defaulted and entry-overridden

**Provider history is the product default.** A curated set may store
`watch_history: queue`; an entry may store `watch_history: provider|queue`, and absence on the
entry means follow the set. The first implementation nested this choice under `start.history`;
that location is read-compatible only. A related entry write promotes it to the top level, and a
new writer never puts it back. Do not tie the source to a start point again: movies have no start
picker, and clearing a floor must not change an entry's progress source
([decision](docs/decisions/2026-08-30-provider-watch-history-is-the-default-and-entries-can-opt-out.md)).

Queue-owned progress is keyed by `(set_id, entry_key, item_key)` in `queue_entry_history`. It
owns both completion and position. Plex still JUDGES whether a play completed: capture the play
count before handoff or manual adoption, then compare it after the item leaves the player. A
provider view offset must never revive a queue-owned completed item, and a queue position must
win when the random pool chooses its in-progress head. A play started directly in Plex has no
queue identity; the entry sheet's **Track the current Plex play here** action supplies it. The
same sheet can mark the next item complete and undo the latest completion.

⚠️ **EVERY provider-history read uses the profile the queue plays as, including the Completed
badge and the playback-end reconcile.** A gated curated queue carries only a
`requires_profile` name, so `routing.loadSets()` must leave its synthetic binding EMPTY and
`Provider.profileBinding()` must fill it before `finished.watchedFor()` or
`finished.reconcileQueue()` reads history. An ungated queue keeps the historical admin binding.
Do not restore the old hardcoded admin identity on the gated branch: it looks explicit to the
provider, so the join returns early and the owner's watches silently mark a kid queue complete.
The live view-state batch in `tagFinishedMovies()` uses the same profile token too. Gate:
`e2e/finished-live-test.ts` plus `e2e/curated-queue-profile-test.ts`'s loaded-config assertions.

The one-shot upgrade is `server/src/tools/migrate-entry-objects.ts` — dry run by default, backup
first, idempotent. **It runs BEFORE the new code deploys**, never after.

### A queue can clear its own watched state on a date each year

`reset_watched_on: "MM-DD"` on a curated set. On the first play after that date passes, every
completion the queue owns is cleared and it plays from the start again — the Halloween queue's
answer to "next October"
([decision](docs/decisions/2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year.md)).
Six things bite, and four of them bite silently.

- ⚠️ **IT IS EVALUATED ON A READ. THERE IS NO TIMER ANYWHERE IN THE FEATURE, and that is the
  decision, not an omission.** No `setInterval`, no cron, no scheduler.
  `session.startSession()` asks `watchedReset.applySeasonalReset()` on the play path, which is
  the same read that already consumes `promote_window`. A timer that does not fire is
  invisible until somebody notices a repeat; a comparison against the date cannot silently not
  happen. A missed day corrects itself — nobody plays it until December, it resets in December.
  `e2e/seasonal-reset-test.ts` §6b greps the three modules for a timer.
- ⚠️ **THE CHECK RUNS ABOVE THE LINEUP BUILD, and a version below it passes every other
  assertion.** The reset clears the `done` flags the resolver is about to read, so a call
  placed after `provider.buckets()` clears the same three things and the November queue still
  plays its last October item once more — only the sitting AFTER that starts over. Gated by
  §3d, which marks an unwatched movie `done`, plays, and asserts that movie reached the
  delivery layer on that same scan.
- **A RESET CLEARS THREE THINGS and only the first is obvious.** The `done` / `done_at` flags;
  every `queue_entry_history` row for the set, which is where the completions live on
  `watch_history: queue`; and the `lead_cooldown` rows, so an entry that led last season can
  lead again. Clearing only the flags leaves a partly watched series stuck at the episode it
  reached with no badge to explain why. The history clear is **whole-set**
  (`queueEntryHistory.clearSet`), never a loop over the current entries — a line re-keyed since
  it played leaves rows no current key answers to.
- ⚠️ **A RESET NEVER WRITES TO A PROVIDER**, in either direction. `watchedReset.ts` imports
  none and may import none; §6a asserts it. This is not a courtesy — the household server holds
  other people's watch state in the same Plex profile, and a queue clearing its own rows is the
  only version of this that is safe there.
- ⚠️ **`queue_watched_reset.settled_at` IS NOT "WHEN IT LAST RESET".** It means *no occurrence
  at or before this moment owes this queue a reset*, and the difference is what stops the
  feature wiping a season the day it is switched on. A queue with a date and no row has just
  been GIVEN one, and the most recent occurrence of any date is in the past — so the literal
  reading fires immediately. The first read therefore **ADOPTS**: it settles the occurrence
  already passed, clears nothing, writes `reason: 'adopted'`, and the reset fires on the NEXT
  one. Somebody who wants it now has the Actions menu, which names the count first
  ([decision](docs/decisions/2026-09-08-adopting-a-reset-date-settles-the-past-occurrence-and-clears-nothing.md),
  which also records why the date is validated on write and why the months are named).
- ⚠️ **`remove_completed_after` DEFEATS this, silently.** That setting DELETES a finished entry
  rather than tagging it, so a seasonal queue with a TTL has nothing left to reset when the
  date arrives — the live Halloween queue was found carrying `24h`. The Set editor's hint says
  so where the two sit, and `applySeasonalReset` logs it. Nothing can fix it in code: the
  entries are gone.

Three doors onto **one** function, and there is no second implementation
([decision](docs/decisions/2026-09-08-the-reset-is-exposed-on-the-api-and-mqtt-without-a-home-assistant-automation.md)):
the Actions menu, `POST /api/queues/:set/reset-watched`, and the MQTT command
`queuepilot/cmd/queue/reset-watched` (`{"set": "<id>"}`), answered on
`queuepilot/resp/reset-watched`. **This repo ships no Home Assistant automation and no Home
Assistant dependency** — the topic is a seam, the repo is public, and the household's own case
needs nothing to publish on it. Both server doors refuse a set that is not a curated queue
rather than reporting three zeros as a success.

There is a FOURTH caller, and it is not a door: `exhaustion.ts` calls the same function with
`reason: 'exhausted'` when a `restart_when_exhausted` queue runs out. That is the seam the
completion-mode section describes, filled — do not add a fifth clear.

The date is stored `MM-DD` and is **validated on write** (`sets.normalizeResetWatchedOnForWrite`
throws), unlike `promote_window`, which is stored verbatim — a value nobody looks at again for a
year cannot be left to fall back at the consumer. It is read TOLERANTLY, so a hand-edited typo
loads the queue with the feature off. The Set editor uses two `SelectListbox`es (named months,
never numbers: "11" is 1 November here and 11 January in half the world), and the DAY picker is
keyed on the MONTH — the month is the day's second writer, because choosing February clamps 31.

Gates: `server/src/seasonalReset.test.ts` (the date arithmetic, with every `now` injected) and
`e2e/seasonal-reset-test.ts` (the reset, the read-time firing, the fire-once, adoption, an off
queue, and the two greps above). `reset_watched_on` is in `e2e/set-passthrough-parity.ts`'s
`POST_PYTHON`, per the loader contract.

### Plays made outside QueuePilot can count toward a queue's own history

`watch_history_profiles: [<name>, …]` on a `watch_history: queue` set: an INCLUSIVE list of
Plex Home profiles whose plays made in Plex directly count as completions in the queue's
ledger
([decision](docs/decisions/2026-12-21-a-queue-can-count-plays-made-outside-queuepilot-by-chosen-profiles.md)).
`server/src/outsidePlays.ts` is the whole feature; `historyPeriod.ts` is its pure date rule.
Six things bite.

- ⚠️ **IT RUNS AFTER THE RESET AND BEFORE THE DRAW, on the same reads.** `session.startSession`,
  the three `nativeTv` reads that call `applySeasonalReset`, and `finished.reconcileQueue`.
  Placed before the reset, a due reset clears what it just wrote, and the plays are already
  settled, so they never count again; that is why it also refuses to run while a
  reset is owed. Placed after `buckets()`, the sitting offers the film that was just watched.
- **The period starts at the LATEST of the last `reset_watched_on`, the last `season_start`, and
  the last manual or exhausted clear.** A seasonal reset's own `settled_at` is NOT a boundary —
  it is the first read after the date, often weeks late — and neither is `adopted`. A queue
  with none of the three adopts its first read (`queue_outside_play_since`).
- **Plays are SETTLED per entry and item, up to a moment** (`queue_outside_play`), so "Mark
  unwatched" sticks. `queueEntryHistory`'s `clearItem`, `undoLatestCompleted` and
  `clearCompleted` settle inside themselves, as does a `savePosition` that reopens a finished
  item; a new way to clear an item must too. `resetQueueWatchedState` clears the ledger, stamps
  the reset and forgets the settled plays with NO `await` between, because a count may be
  running. Do not
  "simplify" this to the ids of counted rows: Plex also keeps a row for a play QueuePilot
  made, and one nobody had read yet undid the owner's unwatch in the same request. A play
  nothing owns settles nothing, so a title added later in the season still counts.
- ⚠️ **Collections are read per COLLECTION, never per play** (`Provider.collectionMembers`). A
  played item may be gone from Plex, and that 404 once stopped the whole queue's count; an
  episode does not carry its show's collections, so none of them matched.
- **Names, not account ids, and the provider joins them.** `Provider.outsidePlays` gets names;
  Plex resolves them through `profileUser` exactly as `requires_profile` does (owner by
  username, managed profile by title). Only the named accounts are read, so an account outside
  the Plex Home can never count. An unknown name counts nothing — never the owner.
- **It never writes to a provider**, and the `done` flag still comes only from the ordinary
  write side after the ledger moves. Gates: `historyPeriod.test.ts`, `outsidePlays.test.ts`,
  `providers/plexOutsidePlays.test.ts`, `e2e/set-passthrough-parity.ts` (`outside_plays`),
  `e2e/history-profiles-ui-test.ts`.

### The manual door is an Actions menu, and the confirm names the number

The queue page's first door onto that reset is **one `Menu` on the queue toolbar**, and
`Remove all completed` **moved into it** rather than being copied — the toolbar loses a button
on the day it gains a menu
([decision](docs/decisions/2026-09-08-a-destructive-queue-action-lives-in-an-actions-menu-behind-a-confirm.md)).
`web/src/components/QueueActionsMenu.tsx` is the whole control. Five things bite, and three of
them bite silently.

- **It is a `Menu`, not a `Picker`, and no linter can tell.** Both rows DO something and hold
  no value, so the picker rule does not reach this control
  ([menu vs picker](docs/decisions/2026-08-21-an-add-to-menu-is-a-menu-not-a-picker.md)). The
  ban in `@charcuterie/biome-config/app` looks for a native `<select>`; a `<div>` full of
  `<button>`s trips nothing.
- ⚠️ **The panel PORTALS to `<body>`.** A selector scoped under the view — `#queue .qactionsmenu`
  — is wrong by construction and answers zero with no error. Read
  `.qactionsmenu [role="menuitem"]` **document-wide**, the way the two Add-to menus are read
  through `.addtomenu`. `.qactionsmenu` is a DOM handle carrying no rule, like `.playbtn`; it
  does not raise `borrowed-class-audit.ts`'s count, because the panel only exists while the
  menu is open and that audit never opens one.
- **The confirm NAMES THE COUNT and the QUEUE** — *Clear 2 completions in Bob — Movies?*, never
  "Are you sure?". The count comes from the entries the page already holds, because the route
  can only answer after it has cleared them; the status line afterwards **reconciles** the two
  and says so when they disagree. The queue is named through `queueTitle`, never `label`, which
  falls back to the id.
- ⚠️ **The affordance reads `allItems`, and the flag is `done`.** A view filter narrows what is
  on screen and changes nothing about what either endpoint acts on, so counting the visible
  entries names a number the server will not honour — the button this replaced read the
  filtered list and could be hidden by a filter while the file still held completions.
  `done` and **not** `isCompleted`: a live-finished entry gets its flag from the next reconcile
  (`finished.ts`), seconds after playback, and acting on it earlier would do nothing.
- **The confirm is a Charcuterie `Dialog`, never `window.confirm`,** and it is
  `isDismissable={false}` — a destructive confirm is the one case the library names for that.
  Cancel is a footer button, so there is still a way out that is not the action. Three
  `window.confirm` call sites remain elsewhere in the app (`PendingView`, `SetModal`,
  `DynModal`); they are out of this change's scope, not endorsed by it.

Gate: `e2e/actions-menu-test.ts` (browser, no Plex, spawns its own server; 16 checks). Its
most valuable assertion is a NEGATIVE — choosing a row writes nothing until the confirm's own
button is pressed — and its last two are source greps: the menu never mentions `isCompleted`,
and exactly one file under `web/src` calls `/reset-watched`.

## The two lanes inside a Picks queue

A Picks queue is ONE membership list with a **Priority queue** and a **Random pool**
([decision](docs/decisions/2026-08-23-kind-is-picks-or-rules.md) §2/§4, implemented
2026-08-26). The Priority lane plays first, in file order; the pool fills the rest of the
sitting through the existing shuffle/weight path.

- **`add_as` on the SET is the default lane; `placement` on the ENTRY overrides it.**
  `placement` is SPARSE — a queue nobody has promoted anything in stores none at all, and is
  entirely one lane. **That is the property to protect on any edit to `nextQueue`'s
  assembly**: single-lane is not a special case in there, it is the old code path with a
  filter that matches everything. An Ordered Queue is `add_as: priority`, so every one of its
  entries is Priority *by inheritance*.
- **`lead` defaults by HOW the entry got into the lane** — inherited ⇒ `always`, promoted ⇒
  `once`. Read the ADR's "sparse → once" literally and every ordered queue reshuffles its own
  head on the second sitting of the day
  ([decision](docs/decisions/2026-08-26-the-lead-window-belongs-to-a-promote-not-to-an-ordered-queue.md)).
  `kind.normalizeLead()` is the one place that decides it.
- **The engine never touches the lead ledger.** `nextQueue` takes an injected
  `resolve.LeadGate` and REPORTS `led` / `ledItems` / `suppressed`; a lineup that never plays
  keeps its promise
  ([decision](docs/decisions/2026-08-26-the-lead-window-is-stamped-when-playback-starts.md)).
- **A HANDOFF IS NOT A PLAY, so it spends no window yet.** `session.startSession` records a
  `pending_lead` row with the handed-off ratingKeys; the gate (`promote.canLeadAfterSettling`)
  stamps the window AS OF THE DISPATCH on a later scan, once a handed-off item no longer
  resolves. While every one still resolves, the entry keeps its rank, and the row stays — do
  not delete it on an undelivered read, or a scan before Plex writes progress erases a sitting
  that is playing. A section entry and a shuffled entry have no `ledItems` (for them, "still
  resolves" says nothing about "was watched") and are stamped at the handoff
  ([decision](docs/decisions/2026-12-02-a-lead-window-is-spent-when-the-next-scan-sees-the-dispatch-watched.md)).
  Keep `engine/` free of `promote.ts` — the duration parser lives in `leadWindow.ts` for
  exactly that reason, and `promote.ts` re-exports it.
- **ELIGIBLE is not `led`.** Priority must supply the lineup head, and a `lead: once` batch
  must contribute inside the playback cap before its key reaches `QueueResult.led`. Since
  2026-09-11 a non-empty Priority lane supplies the head by construction, so the cap is the
  test that still bites; the empty-lane guard stays. Every path that removes an entry from a
  set clears that set's cooldown after the queue write — direct / bulk remove, completed-entry
  remove / sweep, and direct / bulk move
  ([decision](docs/decisions/2026-09-08-a-priority-cooldown-is-spent-only-when-priority-leads.md)).
- **A HALF-WATCHED PRIORITY ENTRY KEEPS ITS RANK and is asked no gate.** It reports in neither
  `suppressed` nor `led`, and spends nothing — a window means the entry has had its turn, and
  somebody part way through a film has not. The dinner case is the one to remember: Rank 1 leads
  at 18:00, spends its 16h window, and the rescan at 20:00 used to hand the head to Rank 2.
  ⚠️ **Systematic on a `length: 1` queue** — only the head contributes, so only the head ever
  spends a window, so the second entry's window is permanently fresh. That is all three
  household movie queues
  ([decision](docs/decisions/2026-09-11-a-half-watched-priority-entry-keeps-its-rank.md)).
- **PRIORITY OUTRANKS AN IN-PROGRESS RESUME, and it did not until 2026-09-11.** The full order is
  Priority in RANK order, then `resuming` pool members, then the shuffled rest. ADR §4.4 said the opposite, and a card scan
  opened on two half-watched pool shows with both promoted entries at 4 and 5 — which reads as
  the promote having silently failed. ⚠️ **The in-progress hoist is NOT gone**: it orders the
  POOL, so a queue with nothing promoted is bit-for-bit what it was, and a half-watched member
  still leads the shuffled rest. An ordered queue has an empty pool and never reached it
  ([decision](docs/decisions/2026-09-11-priority-leads-a-sitting-ahead-of-an-in-progress-resume.md)).
- **The lead window is entry > queue > the 16h product default, and BOTH set-level knobs
  reach the engine through `engine/routing.ts loadSets()`.** That loader is the only reader of
  `sets.yaml` on the scan path, and it copies a fixed list of fields — a knob it forgets reads
  `undefined` at the consumer and silently disables itself. It forgot `promote_window` and
  `add_as` until 2026-09-07: a queue on `20h` held a promoted entry back at 23h23m against the
  old 24h default, and five `add_as: priority` sets ran as a shuffled pool
  ([decision](docs/decisions/2026-09-07-the-set-loader-carries-every-field-the-engine-reads.md)).
  **Adding a set-level knob means editing the loader AND `e2e/set-passthrough-parity.ts` in the
  same change** — every other test of these two hands the engine a cfg directly and cannot see
  the loader at all. The default is 16h and no queue overrides it
  ([decision](docs/decisions/2026-09-07-the-default-lead-window-is-16h-and-every-queue-uses-it.md)).
- Gate: `e2e/priority-lane-test.ts`. Half of it is not about the feature — cases 1, 2, 5 and
  7 pin that an un-promoted queue comes out exactly as it did before the lanes existed. It
  proves the PRECEDENCE, not the plumbing; `e2e/set-passthrough-parity.ts` is the loader half.

### The page is two lanes, and `#grid` is the container

`QueueView` draws a **Priority queue** above a **Random pool**
([decision](docs/decisions/2026-08-26-the-queue-page-is-two-lanes-and-the-drag-is-the-promote.md)).
Four things to know before touching it:

- **`#grid` is the WRAPPER, not a `<ul>`.** The lanes are `#grid-priority` and `#grid-pool`,
  both `ul.grid[data-lane]`. `#grid li.tile` therefore still means "every tile in this
  queue", which is what a dozen harnesses and `body.gdrag #grid li.tile` (the drag settle
  transition) have always meant by it. Scope that id to one lane and the other lane's tiles
  stop gliding during a promote.
- **`data-lane` is load-bearing, not a style hook.** `useGridDrag` finds the lanes with it
  and reads the landed lane back off it at pointerup.
- **The empty lane renders an `li.dropstrip`.** It must render something with height or the
  first promote has nothing to aim at.
- **The pool saves no order.** A drag that starts and ends in `random` writes nothing —
  deliberate, because the pool is shuffled at playback.
- **Recently added means `queued_at`, the time the entry joined THIS queue.** Every
  `queues.addItem()` stamps it. It is not Plex's library `addedAt`, and old unstamped entries
  stay unknown rather than receiving an invented migration date. An explicit view sort is
  preserved inside both lanes; without one, Priority keeps playback order and Random stays
  alphabetical.
- **Priority numbers are the stored order.** Every Priority tile shows a one-based number.
  Editing it calls `setPriorityPosition`, whose optimistic order comes from
  `orderAtPriorityPosition`. The number and its maximum come from the complete queue, not a
  filtered display, so a hidden neighbour never changes what a visible number means.
- **Checked entries move lanes as one ordered group.** The selection bar offers direct
  Priority and Random pool actions. `orderAfterLaneMove` preserves the selected entries'
  file order and appends that group to the destination lane. Do not restore a separate lane
  picker or a generic Apply button for this operation.

Gate: `e2e/lane-drag-test.ts` (spawns its own server; browser, no Plex). ⚠️ **Run it with
`PLEX_TOKEN=` blank.** It drives the DEGRADED path on purpose, and a workspace shell that has
sourced the root `.env` gives its server a live Plex — the tiles then resolve, the layout
moves, and every drag in the file lands somewhere other than where it aimed. That reads as
six hard failures and is an environment difference, not a regression. `splitLanes` in
`state/queueView.ts` is the pure half and has unit tests.

### The Picks PAGE lists both lanes' queues, in one strip each

**Which screen a queue is on comes from `source`, never from `add_as`**
([decision](docs/decisions/2026-08-26-a-picks-queue-lives-on-the-picks-screen-whichever-lane-it-defaults-to.md)).
`/queues` (**Picks**) lists every `source: queue` set; `/channels` (**Rules**) lists every
`source: rotation` set. Nothing appears on both. The two `add_as` selectors that used to
split them — `queueIds` and `channelSetIds` — are **gone**; there is one, `curatedIds`, and a
new filter on `add_as` in a screen list is a regression, not a feature.

- **A shelf is ONE `.strip` with two RUNS in it**, never two `<ul>`s like `/q/<id>`.
  `useHomeDrags` hit-tests one `.strip` per shelf and rebuilds the queue's file order from
  `strip.querySelectorAll("li.tile")`, so a second list would PATCH an order carrying half
  the keys. The divider between the runs is an `li.lanesplit` — deliberately not a `li.tile`,
  so every one of those queries steps over it.
- **A shelf drag REORDERS; the tile's arrow PROMOTES.** There is no drag-across-the-divider
  here (see above), so a tile dropped in the other run returns to its own lane on the next
  render. `onLane` is offered on every shelf tile because it is the only promote on this page.
- **The heading says the lane in words** — `3 priority · 9 pool`, or `priority queue` /
  `random pool` when a queue is entirely one. The one-lane clause is the contract, not
  decoration: a divider needs two runs to exist between, so without it an all-pooled queue
  and an ordered one are the same row of posters.
- ⚠️ **`/api/shelves` carries `placement`, and must keep carrying it.** The skeleton exists to
  paint at final geometry before `/api/queues` resolves against Plex; the geometry now
  includes the lane split. Drop the field and every entry falls into the set's default lane
  on first paint, so the divider and the tiles either side of it move when the resolved
  payload lands — the exact shift that endpoint was added to prevent. It costs one property
  read and no Plex call. Gate: `e2e/api-v2-test.ts`, always-on.

### A rules row names its ACCOUNT, and the gate is the LABEL

*"Shows" and "Shows & Shorts" are the same words until you know one is Younger Kids and the
other Older Kids.* `channelAccountLabel` is the one place that decides it — the rules picker's
chips, the Play landing card's meta line, and nothing else needs a fourth copy.

⚠️ **Do not gate it on `has_explicit_profiles`.** `PlayView` did, on the belief that a legacy
flat set's SYNTHESIZED binding reports the channel's own label. It does not — the synthesized
binding carries the real `plex_user`, and `/api/sets` says so:
`younger | Shows & Shorts | explicit: false | profiles: ["Younger Kids"]`. That belief reads as
true against the live `sets.yaml` only because those two pools are named after the accounts
they play as. The gate is a comparison with the row's own label, which is the check the flag
was reaching for.

**"Plays as `<account>`" is gone from the Rules header** — the picker beside it says the
account on every row, so the sentence said it twice. The 2026-08-17 rule stands: the account
is a fact, not a choice, and must never wear a chevron of its own.

**A chip on a picker TRIGGER shrinks; a chip on a list ROW does not.** `.optionbadge` is
`flex: none` for a row (as wide as the panel) and `flex: 0 1 auto` on `.qppicker > span >`,
and the option's text lives in `.optionlabel` so it can ellipsise beside it — a bare text node
next to a `Badge` becomes an anonymous flex item, which takes no `min-width: 0`. Skip either
half and the Rules header scrolls sideways at 390px. `narrow-scroll-test` is the gate.

### Rules queues share direct include and exclude controls

Shows and Movies Rules queues both render `ChannelMembers` and both put an exclusion search
inside Eligibility filters
([decision](docs/decisions/2026-08-30-rules-queues-share-manual-includes-and-exclude-search.md)).
The storage stays behavior-specific: Shows write the set's `blocklist`; Movies write the
active binding's `movie_excludes`. A movie search result must be a direct movie leaf. A show
result names its parent while the rewatch engine excludes the one playable episode, so storing
that parent key makes an exclusion that never matches.

Movie members are not display-only. `engine/rotation.ts mergeManualMoviesIntoRewatch()` adds
them to the rewatch candidate maps, preserves a real history count when present, and removes
their keys from the exclusion set because a manual include wins. Do not restore the
`isShown={!isMovies}` gate, and do not expose movie members without preserving that playback
merge.

### A list of queues names its PEOPLE

A queue's displayed name is its ACTIVITY
(see [A queue is people plus an activity](#a-queue-is-people-plus-an-activity)), so any control
that lists queues by name reads "Movies & Shows", "Movies & Shows 2", "Movies & Shows 3" and
names nothing. Shelves and landing cards answer that with `PeopleRow`; a **menu row or a
picker option** cannot hold a row of faces, so it gets `queuePeopleLabel` instead — as a
`SelectListbox` option `badge`, or as `<QueuePeopleBadge>` inside a `MenuItem`'s `label`.
Three call sites today: both Add-to menus (`Toolbar`, `PendingView`) and the selection bar's
Move-to picker. **Add a fourth list of queues and it gets the chip too** — fixing one of three
is how a rule becomes folklore. Required members only, three names then `+n`, `Anybody` for a
queue nobody has filed. The `/queues` shelf heading uses the same `PeopleRow` avatar badges and
names as the landing cards, omits the provider label and audience chevron, and baseline-aligns
the queue name and people badges. The collapse button is vertically centred on the queue-name
row; it does not span the full three-row heading in Narrow View.

### The tile menu, and the long press that opens it

Two rules, both settled 2026-08-26 after the owner met them on a tablet
([menu](docs/decisions/2026-08-26-the-tile-menu-carries-what-the-card-cannot.md),
[long press](docs/decisions/2026-08-26-a-long-press-is-the-menu-or-the-drag-never-both.md)):

- **The menu carries only what the CARD cannot.** Play this next, the two lane moves, the
  manual start point, Skip. **Never Remove** — every editable grid puts a ✕ on the tile, so
  a Remove row repeats a control six pixels away. The test for a new row is not "is this
  useful", it is "can the card already do it". An entry with no rows opens **no menu**:
  `openTileMenu` no-ops (`hasTileMenuActions`) rather than painting an empty box.
- **A long press is the menu OR the drag, never both.** The 200 ms hold timer only ARMS the
  gesture; `beginDrag()` runs on the first move past the threshold. Move a `beginDrag()`
  back into that timer and the tile is picked up under a stationary finger, the browser's
  own long-press menu opens on top of it, and the card it came from is left empty. The
  grid's `contextmenu` handler **ends the press**, which is also what stops the `pointerup`
  behind it settling as a tap and opening the entry sheet under the menu.
- Two smaller rules in the same gesture: `onPointerDown` takes the **primary button only**
  (a right-click used to open a press whose `pointerup` opened the entry sheet), and
  `TileMenu` closes on a scroll that **moves the page**, not on the zero-delta `scroll`
  Chromium fires in the frame the menu opens.
- A promote from the menu, the selection bar **or the tile's arrow** lands at the **end** of
  its new lane (`state/queueView.orderAfterLaneMove`, unit-tested) — one function for all
  three, so they cannot drift. `moveEntryLane` is a toggle wrapper over `setEntryLane` and
  computes nothing; `promotedOrder` is deleted, and a second order helper is a regression.
- **Every lane change writes `placement` and THEN the order**, the demote included. The file
  is one sequence, so an entry that leaves the Priority queue has to leave the priority run of
  the file with it — and the next promote would re-sequence it anyway, since
  `orderAfterLaneMove` rebuilds priority-then-random from the placements it reads. The arrow
  used to skip the order on a demote, which is what let the two gates assert opposite things
  about one operation (decision
  `2026-08-27-a-lane-change-writes-the-order-too-because-the-file-is-one-sequence`).

Gate: `e2e/tile-menu-test.ts` (spawns its own server; browser, no Plex).

## A queue can be out of season

A set may carry a **season window** — `season_start` and `season_end`, both `MM-DD`,
repeating every year. Out of season the queue is unavailable
([decision](docs/decisions/2026-09-08-a-season-window-gates-the-existing-enabled-flag.md)).
Six things bite, and the first two are what a re-implementation gets wrong.

- **`season.isSetAvailable(cfg, now)` is THE answer to "is this queue available right now",
  and it is the only one.** `enabled !== false` AND today inside the window. The six places
  that used to ask `cfg.enabled === false` on their own all ask it now —
  `tonight/pick.ts:166`, `session.ts:251`, `providers/launcher.ts:41`, `topup.ts:273`,
  `pending.ts:262`, `finished.ts:149`. `SeasonGated` is **structural**, which is what lets the
  engine cfg and the web registry entry share one predicate without either importing the
  other. A seventh gate with its own calendar rule is the regression; `e2e/season-window-test.ts`
  is what notices.
- ⚠️ **NOTHING WRITES `enabled`, and nothing may learn to.** The window is a SECOND gate over
  the stored flag. Fold one into the other and the owner's manual toggle and the calendar
  fight over one value, and whichever ran last wins silently. `is_in_season` is reported
  BESIDE `enabled` on `/api/sets` for the same reason — the shelf has to tell "he switched it
  off" from "it is June", and only the second gets the "returns 1 Oct" mark.
- **Evaluated on a READ. There is no timer, no cron and no `setInterval.`** Every entry point
  takes `now`, and `sets.ts normalize()` computes `is_in_season` on the read that produced the
  row. A cached boolean is a timer wearing a different hat.
- ⚠️ **A season boundary CLEARS NOTHING and MARKS NOTHING** — no `done` flag, no
  `queue_entry_history` row, no `lead_cooldown` row. Resetting watched state is a **separate
  setting** with its own record
  ([reset](docs/decisions/2026-09-08-a-queue-can-clear-its-own-watched-state-on-a-date-each-year.md)),
  and the owner split them on purpose: *"Option 3 is more of a display one, not a 'reset the
  queue' one."* A queue can be seasonal and never reset, or reset annually and be available
  all year.
- **The window WRAPS the new year, and the pair rule lives on the WRITER.** `12-01` → `01-06`
  is Advent, and a `start <= today && today <= end` test is false every day of its own season.
  There is deliberately **no ordering check** — refusing it, or "helpfully" swapping the two,
  makes every winter season unexpressible. Both ends or neither: a half-written pair is
  refused BY NAME by `sets.normalizeSeasonForWrite`, never guessed into an open end, and two
  blanks clear it.
- **A FILTERED VIEW inherits the window, and its `enabled` is still its own.** `season_start`
  and `season_end` are not in `filteredQueues.NEVER_INHERITED`, which is the right pair: the
  switch is per view, the calendar belongs to the queue it views. Adding them to that list is
  a one-line change that quietly makes every view of a seasonal queue available all year;
  `e2e/season-window-test.ts` §1c is what notices.

Both fields are set-level knobs, so they are in `engine/routing.ts loadSets()` **and** in
`e2e/set-passthrough-parity.ts`'s `POST_PYTHON`
([loader](docs/decisions/2026-09-07-the-set-loader-carries-every-field-the-engine-reads.md)).
Dropped, they read `undefined`, which means "no window" — so every seasonal queue plays all
year with nothing in the log to say so.

Gate: `e2e/season-window-test.ts` (offline; 26 checks). ⚠️ **Its fixture's dates are computed
from TODAY**, because the six call sites read the clock with no injected `now` and adding one
to six production signatures to satisfy a test would be the test designing the code. Its first
two checks prove the arithmetic on whatever day it runs, including the ~40 days a year when
the closed window crosses 31 December and reads as a wrapping pair.

## The calendar is a SECOND editor for both date settings

`/calendar` lists every queue that carries a season window or a reset date and lets those
dates be changed there. It EDITS — a read-only summary was rejected, because a screen that
shows a wrong date and cannot fix it sends the reader somewhere else to fix it
([decision](docs/decisions/2026-09-08-a-calendar-view-is-a-second-editor-for-date-based-queue-settings.md)).
Seven things bite, and five of them are product rules rather than plumbing.

- **NEITHER SURFACE OWNS THE VALUE.** The set is the single source of truth; the Set editor
  and this view both `PATCH /api/sets/:id` with the same keys. There is **no calendar-only
  field and no second store** — `CalendarView.tsx` holds draft state for a row being edited
  and nothing else. Adding a stored "schedule" of its own is the regression.
- **A QUEUE WITH NO DATES DOES NOT APPEAR**, and the Add control at the top is the answer to
  what that costs: without it a queue could only get its FIRST date from the Set editor. A
  queue picked there, or a row whose dates are cleared, stays listed until the page is left —
  session state, never a stored field.
- ⚠️ **ONE COLUMN AT EVERY WIDTH, and it is the narrowed grid rule rather than an exception
  to it.** A row is a queue's name, its dates and what happens on them, which is prose, and
  prose is scanned down a column (`agentic:docs/decisions/2026-08-25-a-text-heavy-row-list-is-one-column-narrowing-the-grid-rule.md`
  — a sibling workspace repo, so it is named rather than linked). **Do not "fix" it into a
  grid of cards, and do not build a month-grid wall calendar.** `calendar-view-test.ts` asks
  the browser for the computed `grid-template-columns` at 1400px and at 390px.
- **A ROTATION POOL GETS THE SEASON WINDOW AND NOT THE RESET DATE.** `reset_watched_on` is
  refused on a rotation set by `updateSet` — a pool owns no `done` flags, no
  `queue_entry_history` and no `lead_cooldown`, which is all three of the things a reset
  clears — so offering the control would be offering a value the API refuses.
- **HALF a season window is refused before the request.** `seasonDayValue` answers `""` for a
  month with no day, so a half-filled pair would otherwise reach the API as two blanks and
  CLEAR the window silently. The pair rule itself still lives on the server writer; this is
  about what the browser would send on the way.
- **The row is KEYED on the stored dates**, which only the server changes — its own save, an
  undo, a live update, a hand edit over SMB. The pickers are seeded controls, so a value
  replaced underneath them has to remount; keying on the value being edited would remount the
  control under the user's own focus. Same rule as `#chchannel`/`#chprofile`.
- ⚠️ **NO TIMER, and the toast comes AFTER `load()`.** Both settings are evaluated on a read,
  so a poll here would be a timer wearing a different hat; the gate greps the view for
  `setInterval(` / `setTimeout(` / `requestAnimationFrame(`. And `store.load()` opens with its
  own "Loading…" status and closes with "Ready", so a message set BEFORE it is overwritten
  before anybody reads it.

The month and day options for all three date controls — this view, the Set editor's reset row
and its season row — are **one source**, `web/src/lib/monthDay.ts`. Named months never
numbers, and the day list built from the month so 31 February cannot be expressed.
`SeasonMark` is likewise one component (`web/src/components/SeasonMark.tsx`), drawn by both
`/queues` shelves and every calendar row.

Gate: `e2e/calendar-view-test.ts` (browser, no Plex; spawns its own server over
`e2e/fixtures/calendar.sets.yaml`, the one fixture holding every combination of the two
settings). ⚠️ **It asserts the server is ITS OWN before touching anything** — a port a sibling
worktree already holds answers `/api/sets` with a 200, and a suite that trusts the status code
reports another branch's result as this one's. That happened once while it was being written.

## Reading the log when a queue plays the wrong thing

`[lineup]` (every curated scan) names the lane split, the head, the first ten titles in
order, and anything a lead window held back. `[play]` names the keys sent, then **reads the
playQueue back** and WARNs when Plex leads with a different item or keeps fewer than it was
given ([decision](docs/decisions/2026-08-26-a-scan-logs-the-lineup-it-built.md)). Those two
groups exist to separate three failures that used to look identical in the log: a lineup
built wrong, a lineup Plex reordered, and something else already on screen. Both are
unconditional — a scan is a button press, and the report always arrives the morning after a
redeploy has thrown the evidence away.

Plex queue creation always sends `continuous=0`: QueuePilot owns selection and refill,
including single-episode and infinite sittings. See [the episode expansion decision](docs/decisions/2026-11-01-plex-does-not-expand-selected-episodes.md).

A Plex playQueue can interleave home-server and shared-server items. Each stored shared item
carries `plex_server`, and playback hosts the playQueue on the first item's server before it
appends consecutive source runs. Never strip the server identity down to a bare rating key in
the resolver, session queue or top-up path; the same numeric key may name a different item on
each server
([decision](docs/decisions/2026-09-25-a-plex-queue-can-mix-items-from-several-servers.md)).

## adb calls are asynchronous, and the device lock keeps them in order

`run()` is async (`execFile`), so a ~1.9 s dump no longer stalls HTTP, SSE, and MQTT
([decision](docs/decisions/2026-12-15-adb-runs-asynchronously-and-one-device-runs-one-command-at-a-time.md)).
`server/src/adbLock.ts` keeps what `spawnSync` gave for free: a public adb function holds its
device's lock from start to end, so no other request's key press lands between a guard read and
the press it guards. Two things bite:

- **Sleep with `pauseAdbLock`, never a bare `setTimeout`, inside an adb operation.** A bare
  sleep holds the lock, and every other request for that TV waits for it. Wait on anything that
  is not adb (a plex.tv read) inside `outsideAdbLock` for the same reason.
- **A new public function that reads and then presses wraps its body in `withAdbLock`.**
  Without it, each `run()` takes the lock alone, and another request can press between them.

## The profile gate, and why it has failed three times

A gated queue must play as the account it is bound to, or it writes somebody else's watch
history. This has gone wrong three times and each fix closed a different hole, so read all of
it before touching `driver.ts`, `playback.ts` or `profiles.ts`.

**The rule that unifies them: NOTHING on the device can prove which profile Plex signed into.**
Non-root ADB cannot read Plex's app data and `uiautomator` only sees the picker, so every
answer comes from Plex — `/status/sessions` — and that answer only exists while something is
playing.

Four pieces of evidence, in descending authority:

| Evidence | Proves | When it is available |
| --- | --- | --- |
| A live `/status/sessions` row for the target player | The account Plex will scrobble to | Only while a session is live |
| `adb.profileScreen().picker` | The picker is up, so NOBODY is signed in | Always (~50 ms) |
| `profiles.LAST_SEEN` with `isObserved` **and fresh** | The account at the moment it was read | Within `PROFILE_OBSERVATION_TTL_SECONDS` |
| `adb.switchTo()` returning ok | That CENTER was pressed on the right tile | Always, and it has been wrong on the TV |

⚠️ **An ADB success is a CLAIM, never an observation.** Write it with
`profiles.recordProfileClaim()`, which clears `isObserved` *and* `observedAt`. Reading a claim
back as proof is a cache confirming its own last guess, and it is how a kids' pool played under
the owner's account on 2026-08-18
([decision](docs/decisions/2026-08-21-the-profile-gate-verifies-the-account-plex-is-playing-as.md)).

⚠️ **THE SCREEN AND THE CLOCK BOTH OUTRANK THE MEMORY.** A remembered observation can be
correct and still wrong to act on: the picker may be up over it (2026-09-23), or a person may
have changed the profile at the TV since (2026-09-12, three hours of two kids' queues under the
owner). Nothing on this deployment reports a profile picked at the TV, so the only defence is
the TTL
([screen](docs/decisions/2026-09-23-the-screen-outranks-the-observation-and-a-session-proves-the-play.md),
[clock](docs/decisions/2026-10-12-a-profile-observation-expires-and-a-gated-push-is-audited.md)).

⚠️ **ABSTENTION IS A PASS, AND THAT IS DELIBERATE — so do not treat the live audit as the last
line.** `verifyAccount()` reports `isMismatch` and `hasSession` separately, and only a POSITIVE
mismatch stops playback. Failing a play because Plex was slow is a worse household outcome than
a mis-filed row, on a device whose session can take 25 s to appear. The net under it is the
`gated_push` log plus `accountAudit.auditAttribution()`, which is why the push row is written
**on the no-opinion path too**.

⚠️ **The attribution audit matches on RATING KEYS, never on libraries.** Several queues
legitimately draw from one library on different accounts — a family queue bound to the owner
and a kids' queue bound to a child both play Shows. A library-scoped check fires on its first
run, gets switched off, and then the real failure goes unseen again. Only an item THAT PUSH
sent counts.

⚠️ **A failed history read is not a clean run.** `AttributionReport.unreadable` is separate
from `findings`, and the MQTT reply's `ok` describes the REQUEST while `findings` describes the
ANSWER. Folding them is how a broken check reads as a passing one for a month.

The audit is `GET /api/account-audit` and `queuepilot/cmd/queue/account-audit`, **evaluated on
a read with no timer**, and this repo publishes on neither — same posture as the seasonal reset
([decision](docs/decisions/2026-09-08-the-reset-is-exposed-on-the-api-and-mqtt-without-a-home-assistant-automation.md)).

⚠️ **A start names its queue; `set: "auto"` and a missing `set` are refused.** They used to pick
a queue from the profile Plex was signed into, which nothing here can read while the player is
idle: the Shield's requests reach PMS through the reverse proxy's address. The refusal comes
first, so it cancels nothing and touches no player. Do not bring it back by pointing the
regular expression at the proxy — that address is shared with QueuePilot's own managed-token
calls, so the detector would confirm whatever the gate just asked for
([decision](docs/decisions/2026-12-22-a-start-names-its-queue-and-set-auto-is-refused.md)).

## People on a queue

A queue's audience is one vertical list with three sections — **Must be here**, **Nice to have**,
**Everyone else** — stored in `queue_people` and drawn by `PeopleTrays`
(see [A queue is people plus an activity](#a-queue-is-people-plus-an-activity)).

**Both kinds carry them.** A `source: rotation` pool (Rules) has the same audience sections a
`source: queue` queue (Picks) has, in the same component, written by the same endpoint —
`#dyn-people` in `DynModal` beside `#set-people` in `SetModal`
([decision](docs/decisions/2026-08-26-a-rules-queue-carries-people-too.md)). Three things
follow:

- **The server has no kind check and must not grow one.** `PUT /api/sets/:id/people` and
  `store/migrate/queuePeople.ts` have never consulted a set's kind; `e2e/queue-people-test.ts`
  gates a rotation pool through both so neither learns to.
- **The audience is EDIT ONLY, in both editors.** `queue_people` is keyed on the set id and a
  set being created has not got one. A new queue is created, then filed.
- **A pool's provider ACCOUNT is not its audience.** The account in the card's meta line is
  which Plex profile the Shield signs in as; the faces beside it are who the pool is for. Both
  belong on the card, and folding either into the other is what made the Rules pools
  unreachable from every people-shaped control in the app.
- **The audience control is a Charcuterie `SegmentedControl`.** Its three choices are visible on
  every row in both editors. In the Narrow View the row stacks the control below its identity;
  the modal does not gain horizontal scrolling. Do not replace it with a drag-only affordance or
  a native `<select>`.

## A queue's name

**Optional.** A queue with a name is called that everywhere; a queue without one is called
after its **activity** — "Movies & Shows", numbered only when two nameless ones would read
identically — and the faces beside it say which one it is
([decision](docs/decisions/2026-08-26-a-queue-name-is-optional-and-the-activity-fills-in.md)).
`queueTitle(set, number)` is the one function that answers this, and the Admin grid, the Picks
and Rules shelves, What to Watch/Play and the **native TV catalog** all call it.

⚠️ **It lives in `shared/queueTitle.ts`, and both workspaces import it by relative path** —
with `queueNumbers`, `queueListNumbers` (the Queues page's numbering: Picks nested, then
non-superseded Rules) and the activity labels. Do not write a second copy on either side: the
server's own copy printed "Movies & Shows · 2" for every Plex queue on the TV, named or not,
while the web printed "Anime"
([decision](docs/decisions/2026-10-22-a-queue-title-is-one-shared-rule-for-the-web-and-the-tv.md)).
`shared/` is not a workspace and imports nothing — not even a type — because two different
programs compile it. A NAMED queue takes no duplicate number and uses none up.

Four traps, each of which has a comment at its site:

- **Read `has_explicit_label`, never `label`.** The registry makes `label` printable by
  falling back to the **id**, so a nameless queue's `label` is `movies_shows`. Trusting it
  puts a slug on the card, and it is why the flag exists at all (same shape as
  `has_explicit_profiles`).
- **The Name input seeds from the TYPED name only.** Seeding from `label` pre-fills a nameless
  queue's field with its id, and the next Save stores that slug as a name.
- **The id is still slugged at create, from the ACTIVITY when nothing is typed.** It is a WIRE
  ID an NFC card carries. It is NOT derived from the provider there — the body is a half-built
  set, and a wrong id is permanent in a way a wrong display is not.
- **Clearing a name DELETES the `label:` line**, never stores a blank. `PATCH /api/sets/:id`
  with `label: ""` is a legitimate edit; it used to be a 400.

Gate: `e2e/queue-name-test.ts`, 18 assertions, in CI.

## The task home, navigation and compatibility overview

`/` is the task home: What to Watch/Play, Open a queue, then the five focused management
destinations. Work pages use one primary navigation list in this order: Watch/Play, Queues,
Collection, Unqueued, People, Calendar. Charcuterie's `useNavLayout` renders that list as a
rail, an icon rail, or one Narrow View menu; do not copy it into width-specific trees.
**Calendar was APPENDED on 2026-09-08 rather than inserted**, and that is not a style choice:
`NAVIGATION_CATEGORICAL` pins each destination's hue by its POSITION in the list, so inserting
one re-colours every destination below it.

`/admin` is a legacy address that paints `/` and replaces the URL. `/g/<id>` now lands on
`/people`. `/overview` is an unlinked compatibility surface for the former Admin card wall
while its remaining card interactions move to focused pages. It is not a navigation
destination. The compatibility overview still filters by **people** and by **provider**, both
in the QUERY STRING
(`?people=ada,grace&only=kavita`), and every chip is a real `<a href>` that keeps the other
filter as it changes its own
([decision](docs/decisions/2026-08-26-the-landing-filters-by-people-and-the-group-chips-go.md)).
Four things that look like leftovers and are not:

- **There is no group chip, no Groups editor, and no new group UI.** Existing group data
  remains a compatibility object because it holds "at least one of the kids", it is what a
  Must-be-here tray points at, and it resolves the one provider profile a queue signs in as.
  `/g/<id>` remains a legacy redirect to `/people`. Retiring the data model needs a separate
  migration that preserves those queue and provider semantics.
- **`membersMatchPeople` has TWO callers and must keep exactly one implementation.** This
  page and What to Watch/Play ask the same question of the same rows; a second copy drifts,
  and the way it drifts is that one screen offers a queue the other hides. It mirrors
  `server/src/queuePeople.ts queueMatchesSelection` statement for statement, and
  `tonight-routing-test.ts` §5 is what stops THAT pair drifting.
- **Two empties, both load-bearing.** Nobody ticked is no filter at all; a queue nobody is
  filed on is never filtered out. Either branch removed makes most of the app unreachable
  from one tick.
- **A chip's count is "with this person INCLUDED", not "what you get if you click".** The
  two agree on an unticked chip and disagree on a ticked one, because clicking a ticked chip
  REMOVES that person — which put the unfiltered total on the one chip doing the filtering.

Nothing about the landing is remembered in `localStorage`. `state/group.ts` did remember the
last group, because a group was a PLACE; a remembered filter is a search field that comes
back pre-typed.

## Skipping one item

A **queue** set (`source: queue` — both pool kinds) carries `skipped:` in `sets.yaml`: a flat
list of LEAF ids it never plays. It is the curated twin of a filtered pool's `blocklist`
([decision](docs/decisions/2026-08-22-a-curated-queue-skips-items-the-way-a-filtered-pool-blocks-them.md)).
Four things to know before touching it:

- **It addresses the LEAF, never the member.** One episode of a show entry; one child of a
  `{collection: X}` entry. A MOVIE entry is its own leaf and is deliberately NOT skippable —
  Remove is its answer, and `resolveMember`'s movie branch says so at the top. Do not
  "finish the feature" by making it skippable.
- **A skipped item COUNTS as dealt with, so the entry can complete.** Watch a show's first
  nine episodes and skip the tenth and the show is over; the entry is marked done. The rule is
  "nothing left", not "something was skipped" — an entry with E3/E4 still to play is not
  completed by skipping E2. The first cut of this feature carved an exception here and it was
  **reversed the next day**
  ([decision](docs/decisions/2026-08-23-a-skipped-item-counts-as-dealt-with-so-the-entry-can-complete.md)):
  it protected an undo that `nextQueue`'s stale-done revival already provided, and in exchange
  created an entry that could never complete and never leave the queue. Do not reintroduce it.
  ⚠️ On a queue with `remove_completed_after` the line IS deleted once the window passes, and
  Restore then has nothing to bring back — the same thing that TTL already means for every
  other completion there. `e2e/skipped-items-test.ts` gates the rule, the control and the
  Restore round trip.
- **The filter runs BEFORE `applyBatch`**, so an `episodes: 2` entry with E2 skipped queues
  E3 + E4 rather than E3 alone. Also gated.
- **The keys are the PROVIDER's**, not universally Plex ratingKeys — safe only because a queue
  draws from exactly one provider. This is why `GET /api/sets/:id/skipped` does not Plex-resolve
  a PULL set's keys: the id spaces overlap, and that lookup would sometimes succeed and name a
  completely unrelated film. Plex and Kavita both honour the list; board games, Steam and MiSTer
  have no shared leaf id, so their tiles carry no `nextEp.ratingKey` and the menu row is
  not offered.

`PATCH /api/sets/:id` rejects `skipped` on a rotation channel: `blocklist` is the same feature
there, and one set never carries two exclude lists.

### Selectively including specials

A normal Plex show lists regular Season-0 leaves under **Specials** in its **What plays**
editor. They are unticked by default. Ticking one writes its leaf id to the curated set's
`included_specials:` list; it does NOT remove a synthetic key from `skipped:`. Normal episodes
keep the opposite default: absent from `skipped:` means playable
([decision](docs/decisions/2026-08-28-specials-are-skipped-by-default-and-selected-one-at-a-time.md)).

- The legacy `include_specials: true` switch stays readable and means every regular special.
  The UI writes only `included_specials:`.
- A specials-only title needs no inclusion. Its Season 0 is the title's real run.
- The Season-0 200–399 range, Plex clips and `extraType` rows remain extras and never appear in
  the chooser.
- A selected special with `originallyAvailableAt` is inserted after the last normal episode on
  or before that date. An undated one follows the normal run. Do not fall back to Plex's raw
  Season-0-first order.
- The Start editor still asks for the playable list. Only the member editor sends
  `?specials=choices`, through the provider's `listUnits` seam.
- The dynamic Rules pool keeps its existing membership. Selective inclusion needs the stable
  curated / explicit show entry that owns the **What plays** editor.

Gate: `e2e/specials-count-test.ts` plus `web/src/lib/skipList.test.ts`.

## Completion is ONE question with four answers

The Set editor asks it once, as a Charcuterie `Picker`
([decision](docs/decisions/2026-09-08-completion-behaviour-is-one-picker-not-two-checkboxes.md)).
It replaced `Playlist mode` and `Demo reel` as CHECKBOXES, where ticking the second forced the
first on and disabled it — a four-state control drawn as two two-state ones.

| Mode | Marks an entry done | Plays the whole lineup each scan | When everything is done |
| --- | --- | --- | --- |
| **Consume** — the default | Yes | No | The queue runs dry |
| **Start over when exhausted** | Yes | No | Clears, and a new round starts |
| **Playlist mode** (`keep_completed`) | No | No | Never happens |
| **Demo reel** (`reel`) | No | Yes | Never happens |

Four things bite here.

- **STORAGE DID NOT CHANGE, and that is the point.** `keep_completed` and `reel` are still the
  keys on disk; `restart_when_exhausted` is ONE MORE BOOLEAN beside them, never a `mode:`
  string. So nothing migrated, a hand-edited `sets.yaml` keeps working, and a key nobody
  promoted was not dropped. `web/src/lib/completionMode.ts` is the whole translation, both
  ways. **Do not "tidy" the three booleans into one enum** — that is the migration this design
  exists to avoid.
- **`restart_when_exhausted` is a THIRD AXIS, not a rename.** `keep_completed` and `reel` both
  work by never marking anything done (`finished.ts applyQueueWriteSide()`: a `reel` returns
  before writing anything, a `keep_completed` set still revives and sweeps but never marks).
  This one MARKS, so nothing repeats while anything is unwatched. Neither existing flag can
  express it.
- **An illegal combination is RESOLVED, never refused.** The precedence is
  `reel` > `keep_completed` > `restart_when_exhausted`, and it is the engine's own: a set that
  never marks an entry done can never run out of them. `sets.ts normalize()`,
  `engine/routing.ts loadSets()` and `completionMode.ts completionModeOf()` all report the same
  EFFECTIVE triple, which is what stops the editor and the engine disagreeing about a
  contradictory file. `e2e/set-passthrough-parity.ts` pins it — this knob is read by
  `applyQueueWriteSide` and by nothing else, so a loader that forgot it would read `undefined`
  there and the queue would silently never start a new round.
- ⚠️ **CLEARING THE WATCHED STATE IS A SEAM, AND THERE IS EXACTLY ONE IMPLEMENTATION.**
  `server/src/exhaustion.ts` decides WHEN (every entry of the queue is done) and calls the
  reset; the reset is the seasonal reset's `watchedReset.resetQueueWatchedState(setId)`, which
  owns all three stores — the `done`/`done_at` flags, the `queue_entry_history` rows and the
  `lead_cooldown` rows. Two features, one clear. The weaker `queues.clearDone`-only default is
  **deleted**. ⚠️ **That function is the module DEFAULT, not a boot-time injection, and do not
  "move the wiring to `index.ts`."** Every offline session harness imports `session.js`
  directly and never reaches `index.ts`, so a boot-only call would be live in production and
  absent from every gate — a second implementation again. `setQueueWatchedStateReset` survives
  for one purpose: `e2e/completion-mode-test.ts` swaps in a recorder to prove the exhaustion
  rule decides WHEN and nothing else. The restart passes `reason: 'exhausted'`, so it also
  settles `queue_watched_reset` — correct, because after a restart no past occurrence has
  anything left to clear, and a seasonal reset owed on the same play already ran first
  (`session.startSession` before `provider.buckets()`, against the write side after it).
  **A new round is only genuinely playable on a queue that owns its history**
  (`watch_history: queue`) — a queue on PROVIDER history is still watched in Plex, and neither
  this nor the seasonal reset can change that. Gate: `e2e/completion-mode-test.ts`.

## The page loads from CACHE, and phase 3 re-reads the providers

**`GET /api/queues` makes no provider call.** Every entry resolves out of three tables —
`item_meta`, `section_collections`, `kavita_item` — and they have **no TTL**: a row is served
whatever its age. The browser is what re-reads. `store.load()` ends with `revalidate()`, which
asks for **`/api/queues?fresh=1`** and swaps the answer in, with a thin indeterminate
`ProgressBar` on the header's bottom edge for as long as it runs
([decision](docs/decisions/2026-08-26-a-provider-read-is-cached-and-the-page-revalidates-after-it-paints.md)).

Six things to know before touching any of it:

- **`kavita_item` and `_memo` are keyed by PROVIDER id first.** Two Kavita providers are two
  accounts, and `pagesRead` belongs to the account. The kind-wide env key (`KAVITA_API_KEY`)
  is also the built-in provider's alone; a second one uses its own token or is NOT CONFIGURED
  ([decision](docs/decisions/2026-12-27-a-second-provider-of-one-kind-is-a-second-account.md)).
- **A new provider read belongs in a cache.** A warm page load was **566 calls and 5.1 s**, and
  339 of them were one `/library/metadata/<rk>` per queue entry. It is now about 0.1 s. Adding
  an uncached per-entry read puts it straight back.
- **`isFresh` rides on `AccountScope` and on `ProviderTileOpts`**, so it reaches the four levels
  between the route and the provider without a new parameter at each one. Only `?fresh=1` sets
  it.
- **The revalidation pass must never 304.** The ETag is two file revisions plus the cache
  generation, and none of them move when a PROVIDER's data changes — which is the whole thing
  the pass exists to notice. The `if-none-match` short-circuit is skipped when `isFresh`.
- ⚠️ **Do NOT skip the leaves validator on the cached read.** It is one Plex call per show and
  it looks like free money. It was tried on 2026-08-26 and reverted within the hour: the
  browser's first paint and the ENGINE building a lineup read through `allLeaves` with the same
  flag, and there a stale episode is queued and PLAYED rather than merely displayed
  ([2026-08-07](docs/decisions/2026-08-07-leaves-cache-revalidates-on-read.md) still stands).
  `e2e/leaves-revalidate-test.ts` fails if you do.
- **`_memo` in `providers/kavita.ts` is load-bearing.** A `series-detail` DTO is the whole
  series; reading 188 of them back out of SQLite cost **17 s of cumulative blocking time**,
  while the walk they feed costs 2 ms. `DatabaseSync` blocks the event loop, so those reads
  never overlap. Delete the memo and the page goes back to 2 s.

**Measure with `plexGet`, never with `globalThis.fetch`.** `plex.ts` uses `undici.request`, so
a `fetch` wrapper reports **zero** Plex traffic on a page making 377 Plex calls. That false
reading is what sent the first pass at this after a CPU cost that did not exist.
`e2e/provider-cache-test.ts` gates the behaviour by COUNTING calls; a wall-clock assertion in
CI would only be a flake.

## A collection's ORDER is Plex's, and a re-order has no signal

**The order is `collectionSort`, read straight off `/library/collections/<rk>/children`. The
app does not sort it and does not let you re-order it**
([decision](docs/decisions/2026-08-26-a-collection-entry-plays-in-plexs-order-and-a-local-override-is-deferred.md)).
A per-entry `order:` override is **deferred at low priority** — do not build it as part of
another task, and do not "fix" a collection by sorting its members here.

⚠️ **A re-order is the one library change nothing reports, so it needs an explicit re-read.**
All three freshness tests miss it, and each one looks like it should work until you check:

- the `(updatedAt, childCount)` validator is **dead code** for this table — `/children` answers
  with a container carrying `size` and NOTHING else, so the stored `updated_at` is always `0`
  and can never equal a real one;
- the collection's OWN `updatedAt` does not move for a re-order (read live: over a year older
  than the change);
- `childCount` is identical on both sides, because a re-order adds and removes nothing.

That leaves the 24 h TTL, and a clock misses it too: the cached copy is not old, it is wrong.
So **opening "What plays" re-reads Plex** — cached rows paint first, `?fresh=1` corrects them,
and a **Checking Plex… / Updated from Plex** chip says so, because a list that silently
re-orders itself under somebody mid-edit is worse than a slow one. A changed order also bumps
the cache generation, since the tile names the next member BY POSITION
([decision](docs/decisions/2026-08-26-a-collection-re-order-is-invisible-so-the-panel-re-reads.md)).
`cache.dropCollectionChildren` is the `dropLeaves` twin and is the only thing that can bust
this table. `e2e/collection-reorder-test.ts` gates it.

## Gates

Everything CI runs is in [`.github/workflows/ci.yml`](.github/workflows/ci.yml), and it is
the source of truth. The fast loop, from the repo root (pnpm 12.9.1, frozen workspace lock —
`npm`/`npx` are denied fleet-wide):

```sh
pnpm install --frozen-lockfile
pnpm run lint   # Biome + ESLint over web/, server/, shared/ and e2e/; a warning fails it
pnpm --filter queuepilot-web run typecheck && pnpm --filter queuepilot-web run test
pnpm --filter queuepilot-server run typecheck && pnpm --filter queuepilot-e2e run typecheck
pnpm --filter queuepilot-web run build && pnpm --filter queuepilot-server run build
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers-queuepilot pnpm test:smoke  # every route, four windows
server/node_modules/.bin/tsx e2e/priority-lane-test.ts   # the Priority queue / Random pool lanes
server/node_modules/.bin/tsx e2e/season-window-test.ts  # the season window, at all six `enabled` call sites
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/lane-drag-test.ts     # dragging across the lane divider
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/tile-menu-test.ts     # the tile menu + the long press
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/moved-tile-stays-test.ts  # a move survives an early question's late answer
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/pending-dismiss-test.ts # Dismiss removes the card now and after reload
server/node_modules/.bin/tsx e2e/pick-contract-test.ts   # the picker contract
server/node_modules/.bin/tsx e2e/skipped-items-test.ts   # the curated skip rule
server/node_modules/.bin/tsx e2e/completion-mode-test.ts  # the four completion modes + the reset seam
server/node_modules/.bin/tsx e2e/seasonal-reset-test.ts  # a queue clears its watched state on a date, on a READ
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/actions-menu-test.ts   # the Actions menu + its confirm
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/calendar-view-test.ts # the calendar view — the SECOND editor for both date settings
server/node_modules/.bin/tsx e2e/resume-on-advance-test.ts  # which queued items get seeked, and once each
server/node_modules/.bin/tsx e2e/resume-latency-test.ts  # the seek latency budget, before and after
server/node_modules/.bin/tsx e2e/companion-target-cache-test.ts  # the plex.tv target cache + the command id
server/node_modules/.bin/tsx e2e/section-playback-test.ts  # start at a mark, stop at a mark, advance — incl. two sections of one file
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/section-ui-test.ts    # the section tag, panel row, modal and write
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/tile-lane-test.ts     # the tile's three controls
server/node_modules/.bin/tsx e2e/collection-reorder-test.ts  # a re-ordered collection reaches the panel
server/node_modules/.bin/tsx e2e/rewatch-members-test.ts  # Movies Rules manual members reach playback
server/node_modules/.bin/tsx e2e/member-start-test.ts  # a rules queue member keeps its start point
server/node_modules/.bin/tsx e2e/provider-cache-test.ts  # a warm page makes no provider call
server/node_modules/.bin/tsx e2e/store-backend-parity-test.ts  # both store backends agree
server/node_modules/.bin/tsx e2e/people-test.ts          # the people confirmation gate
server/node_modules/.bin/tsx e2e/tonight-routing-test.ts  # the activity → backend map
server/node_modules/.bin/tsx e2e/board-game-absorb-test.ts  # the collection absorb
server/node_modules/.bin/tsx e2e/queue-people-test.ts    # a queue is people plus an activity
server/node_modules/.bin/tsx e2e/roster-editor-test.ts   # add / rename / remove a person
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/person-bedtime-ui-test.ts  # set, change, clear a bedtime in the people editor
server/node_modules/.bin/tsx e2e/board-game-transport-parity-test.ts  # both board-game transports agree
server/node_modules/.bin/tsx e2e/board-game-sync-mqtt-test.ts  # the nightly's MQTT topic contract
server/node_modules/.bin/tsx e2e/nfc-wire-contract-test.ts  # the cards' set ids, over a real broker
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/native-now-playing-test.ts  # the Now playing bar for a QueuePilot TV sitting on a second player
PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  server/node_modules/.bin/tsx e2e/tonight-preset-test.ts  # a preset card lands on the result card
```

**Each browser script whose claim does not depend on the window runs in all four windows.** It
opens `testWindow.page` (`e2e/testWindow.ts`), `E2E_WINDOW` picks the window, and
`server/node_modules/.bin/tsx e2e/four-windows.ts <script>…` runs a script in all of them. CI does
it in the `windows` job, one runner per window; the other gates are the `gates` job, and `ci` is
the one result that branch protection and the deploy read. A new script goes into the `windows`
job and into the list in [`docs/browser-test-windows.md`](docs/browser-test-windows.md), which also
says why a few scripts keep a size of their own. ⚠️ **Never pin a script to one window to make it
pass.** Fix the page, or make the script do the step the way a person does in that window
([decision](docs/decisions/2026-12-22-browser-scripts-run-in-four-windows-on-four-runners.md)).

The three browser gates that need a SHARED SERVER (`narrow-scroll`, `drag-stability`,
`routing`) start their own in `ci.yml` with their own `WEB_PORT` and fixture paths. Run them by
hand the same way — a bare `tsx e2e/narrow-scroll-test.ts` answers `ERR_CONNECTION_REFUSED`,
which reads exactly like a regression and is not one. Start the server with `setsid` and stop it
with `kill -- -$SRV`; see "Working here" for why `kill $SRV` does not.

⚠️ **`pnpm --filter queuepilot-web run build` is not optional before the offline e2e gates.**
Without `web/dist` the server has no SPA fallback, so every deep link answers **404** — and a
gate that compares a status code before against after passes on two 404s while proving nothing.
`people-test.ts` pins the 200 and fails loudly; `board-game-absorb-test.ts` now pins it too, for
exactly this reason.

**No browser script may need a real Plex.** CI has no `PLEX_TOKEN`, and a step that waits for one
is skipped without a red check: three scripts broke that way and nobody saw it. Give a new claim a
stub Plex (`e2e/pages-harness.ts` starts a server, a small stub library, and a browser page). The
browser gates that always run:

| Gate | What it pins |
| --- | --- |
| `narrow-scroll-test.ts` | the Narrow View never scrolls horizontally |
| `drag-stability-test.ts` | a drag's PATH, not its result — reversals, re-inserts, style writes |
| `queues-page-test.ts` | the Queues page — shelves, toolbar, a queue from New to Delete, the queue's own page |
| `rules-page-test.ts` | the Rules page — saved values drawn on load, Save writes one binding, the preview's failure |
| `shelf-tile-drag-test.ts` | a tile dragged along its shelf and onto another shelf, read again after a reload |
| `kbd-undo-test.ts` | the search by keys alone, and Undo and Redo of an add |
| `sse-test.ts` | a file changed behind the page reaches the open page |
| `lane-drag-test.ts` | dragging across the lane divider — the promote and the demote |
| `tile-lane-test.ts` | the tile's three controls: the select mark PAINTS when checked, and the lane button promotes / demotes |
| `shared-plex-search-ui-test.ts` | switching to a shared Plex server reruns search; the settings accordion saves a shared-library scope, reopens checked, and the default Add search combines the home server with checked shared libraries under a synthetic grant |
| `actions-menu-test.ts` | the Actions menu — the toolbar lost a button, the confirm names the count, and only the confirm writes |
| `pending-dismiss-test.ts` | Pending Dismiss removes the pressed card immediately and keeps it absent after reload |
| `calendar-view-test.ts` | the calendar view — which queues are listed, one column, and a date that reaches the SET |
| `section-ui-test.ts` | the section tag, its row in the entry sheet, the modal, and the write |
| `routing-test.ts` | the client router and the server's SPA fallback, together |
| `pick-contract-test.ts` | the `pick.ts` ↔ `SelectListbox` contract |
| `pool-editor-keeps-blocked-test.ts` | a pool edit does not drop Blocked |
| `verify-member-optimistic.ts` | a member added to or removed from a rule-based queue stays that way while its save is on its way, and two quick removes delete those two |
| `collection-reorder-test.ts` | a collection RE-ORDERED in Plex reaches the "What plays" panel |
| `provider-cache-test.ts` | a warm `/api/queues` makes no provider call, and `?fresh=1` is what re-reads |
| `shelf-remove-test.ts` | the shelf's remove ✕ |
| `play-reorder-test.ts` | the play landing's reorder |
| `tonight-test.ts` | the Tonight surface — the settled tiles, defaults and steps |
| `board-game-play-test.ts` | a logged play records WHO played, never invents a known-how claim, and no card title paints over the page header |
| `merge-editor-test.ts` | the Merge editor: a merged game brings its play, a split gives it back, and nothing is written before Save |
| `running-game-test.ts` | the game timer: start with people, the same time after a reload, on a second page, and after a server restart, pause, a corrected end, a forgotten game, and cancel |

Three of them — `drag-stability`, `lane-drag` and `shelf-remove` — were missing from this
list while running in CI the whole time. A gate this file does not name is a gate nobody
re-runs by hand before claiming a change is safe.

**Visual regression is the `vrt` job, and its shots come from `e2e/vrt-capture.ts`** — not a
Storybook; this repo has none
([decision](docs/decisions/2026-09-25-vrt-shoots-the-main-screens-from-the-e2e-harness.md)).
Twelve routes over the committed fixtures, Wide and Narrow View, light and dark: 48 PNGs into
`$VRT_ACTUAL_DIR`. The job runs the shared `shared-vrt.yml@workflows-v1` on the repo's LAN
runner, and a red `vrt` is diagnosed in its own pull request by opening the images, never
re-run into green. Run it by hand after `pnpm --filter queuepilot-web run build`:
`PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers-queuepilot VRT_ACTUAL_DIR=/tmp/qp-vrt server/node_modules/.bin/tsx e2e/vrt-capture.ts`
(about five minutes — the no-Plex `/api/queues` retries for eleven seconds on every page load).
⚠️ **A new screen needs a ready marker that proves its DATA painted**, and the capture fails when
one never appears; do not loosen that to a `.catch()`, or a spinner becomes the baseline. The
server clock is pinned by `e2e/stubs/fixed-clock.mjs`, so a shot never depends on the day.

**Browser tests run in four windows — the smoke is `pnpm test:smoke`.** Every top-level route,
in the fleet's four named windows (`narrow` 384x824 at 3.75 DPR with `isMobile`, `tall`
1080x1920, `wide` 1920x1080, `ultrawide` 3440x1440), through `@charcuterie/playwright-config`
([decision](https://github.com/Sawtaytoes/charcuterie/blob/master/docs/decisions/2026-10-04-every-browser-test-runs-in-four-named-windows.md)).
It is the repo's only `@playwright/test` suite: `e2e/playwright.config.ts`, `testDir`
`e2e/smoke/`, and `e2e/smoke/serve.ts` as its `webServer` — the same four fixture servers VRT
shoots from (`e2e/fixture-server.ts`, the Tonight harness, the board-game harness). Build
`web/` first, then
`PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers-queuepilot pnpm test:smoke` (about two minutes
locally; `QUEUEPILOT_SMOKE_PORT` moves its four ports off 18961-18964). Each route asserts its
data painted, no page error, `expectNoHorizontalOverflow`, a layout viewport equal to the
window, and **no clipping or scrolling box wider inside than outside**. That last check is the
one that can fail here: Charcuterie's `Shell` makes `<main>` the scroll region with
`overflow-x: hidden`, so the document never overflows and the shared helper passes a 600px box
in a 384px window. `.strip` (the poster carousel) and `text-overflow: ellipsis` are the two
deliberate exceptions. A full-page screenshot per route and window is attached to the report
(CI uploads it as `playwright-smoke-report`), compared against nothing. ⚠️ `@playwright/test` is
pinned `~1.62.1` to the SAME Playwright as the harnesses, so the two never want different
browser revisions — bump them together.

`group-create-test.ts` is **deleted**, not forgotten. It pinned "a new queue joins the group
on screen", and there is no group on screen any more — the landing filters by PEOPLE and a
group is not an address ([decision](docs/decisions/2026-08-26-the-landing-filters-by-people-and-the-group-chips-go.md)).
`groups-test.ts` still pins the WRITE it sat beside, so what is gone with it is a browser
assertion about a control that no longer exists.

**Every `tsx` browser harness runs with CSS animations frozen.** `e2e/playwright.ts` wraps
`chromium.launch`, so each page and context it opens gets a stylesheet that zeroes every CSS
`animation-duration` and `animation-delay`. Since `@charcuterie/ui` 4.28.0 a closing `Modal`,
`Menu` or `Picker` panel stays in the page for its exit animation, and a harness that counted a
selector right after a close, or clicked an option while its panel was still growing, raced the
animation and lost on a busy CI runner. Charcuterie measures that exit by `animation-duration`,
so at zero the panel leaves at once. **Transitions are deliberately NOT frozen**: the drag
reorder moves its siblings with a CSS `transition: transform` (`web/src/lib/flip.ts`), and the
drag gates must keep exercising it. Do not widen the freeze to transitions, and do not remove
it to "test the real thing"; overlay motion belongs to the VRT and to a person's review.

> ### The browser gates will not launch in an agent sandbox — that is the container
>
> Every gate in the table above launches a real chromium through `e2e/playwright.ts`. The
> agent container ships browsers for its **own** globally-installed Playwright at a root-owned
> `/opt/pw-browsers` and points `PLAYWRIGHT_BROWSERS_PATH` there. `e2e/package.json` pins its
> own Playwright, which wants a **different** revision, and that directory is not writable by
> the agent user. The launch dies naming a build number that is not there.
>
> Install this repo's build somewhere writable and point the run at it:
>
> ```sh
> PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers pnpm --filter queuepilot-e2e run playwright install chromium
> PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers server/node_modules/.bin/tsx e2e/narrow-scroll-test.ts
> ```
>
> Full `chromium`, not `chromium-headless-shell` — these harnesses drive a real browser.
> `--dry-run` on the install prints the exact revision and path without downloading.
>
> ⚠️ **Do not run `pnpm install-playwright-browser` in the container.** It passes
> `--with-deps`, which needs root to apt-install system libraries, and the agent has no
> `sudo` — it stalls rather than failing. That is the same `--with-deps` call that stalled CI
> for six hours on 2026-08-19. It is for CI; run `playwright install` directly, as above.
>
> ⚠️ **Never fix this by changing the repo.** Bumping `playwright` in `e2e/package.json` to
> match the container changes what this repo tests against for a reason that has nothing to do
> with the product — and that pin exists precisely so the version stops moving on its own.
>
> ⚠️ **Never report a browser gate as unrunnable because of it.** A gate that passed under the
> override is a passing gate — say that you used the override. A gate nobody can run is worse
> than a gate this file does not name.

## Tonight: one activity, one backend

The Tonight surface asks two different questions with the same word, and exactly one file on
each side of the wire is allowed to know both answers:

- A **tile** is a kind of evening. **Six** of them, the row is settled, Surprise Me is last.
- A **queue activity** is what WP-5 stores on a set. **Four** of them, and "Movies & Shows" is
  deliberately ONE.

The map between them is `server/src/tonight/routing.ts` and `web/src/lib/tonightRouting.ts`.
Four things about it are load-bearing:

- **It is written TWICE and neither workspace can import the other.**
  `e2e/tonight-routing-test.ts` compares the two tables field by field, and it is the only
  thing that can notice the day they disagree. Change one and the gate fails until you change
  the other.
- **`watching` covers BOTH the Movies tile and the Shows tile, and that is the open question,
  not a defect.** The queue model refuses a finer content list on the owner's own evidence —
  *"the Older Kids queue would show up under both Shows and Shorts, but I don't think of it
  like that in my head"* — while the tile row separates a film night from a series night.
  `tileForSet()` holds the whole residue in one function and splits `watching` on
  `behavior: "rewatch"`, the only marker a set carries. **Do not add a second guess elsewhere
  to compensate.** Settle the content-type question and give that function a column to read.
- **Nothing may derive an activity from a `provider_kind` again.** WP-6 had a browser-side
  bridge that did, and it is deleted. A second derivation is a second opinion that can
  disagree with the server's.
- **One session talks to one backend.** An activity may be served by two (Video Games is Steam
  and MiSTer), so the draw binds a backend FIRST and then draws inside it; a reroll sends
  `boundBackend` back. A mixed queue is never a candidate — `launchDescriptor` refuses one with
  a 501, so a card drawn off it would carry a Go that cannot work.

**Pick draws a QUEUE, not an item**, for Movies, Shows, Reading and Video Games. The queue's own
engine chooses the item when it starts and is the only thing that already knows what is left; a
second opinion here could disagree with it. Board Games is the exception and keeps its own door
(`POST /api/board-games/pick`), because a board game is on a shelf and not in a queue.
**Surprise Me narrows to Media / Games / Reading**, settled 2026-08-28. Media is Movies +
Shows (+ YouTube when built); Games is Video Games + Board Games; Reading is Reading. The
browser chooses an activity uniformly inside the scope, then delegates to that activity's
existing engine — no third picker. An activity with no eligible answer falls through to the
next one in that scope. A bare Surprise Me preset remains refused because a fixed card cannot
answer the second-screen question
([decision](docs/decisions/2026-08-28-surprise-me-narrows-to-media-games-or-reading.md)).

## The cardboard: NFC cards and the MQTT wire

**A set id is a piece of plastic on a wall.** `automation.plex_nfc_scanner` maps a tag to
`{plex_action, kind, set, profile}`, `script.control_plex` publishes
`{"set": "<id>", "kind": …, "profile": …, "via": "ha"}` on `queuepilot/cmd/session/start`, and
this app looks the id up in the registry. **Nothing in that chain reports a miss to a person.**
The card is tapped, the theater does not start, and the only evidence is a container log line
nobody is reading. Four rules:

- **`e2e/nfc-wire-contract-test.ts` is the gate, and it drives a REAL broker.** Calling
  `session.startSession()` directly would skip the subscribe, the payload parse, the topic
  constants and the discovery publish — which is most of what a card depends on. The topics are
  read off the broker's own `subscribe` event, not off `env.ts`: reading the constant back
  would be the app agreeing with itself, and a renamed topic constant typechecks perfectly
  while taking every card with it.
- **The fixture does NOT name the live ids, and that is deliberate.**
  `e2e/fixtures/wire-contract.sets.yaml` mirrors the live registry's SHAPE — twenty ids,
  sixteen queues, the same profile gates, an underscore, a trailing digit, a three-word id —
  under the placeholder cast. Five of the live twenty carry household first names and the
  2026-08-17 history rewrite exists because they were once here. Verifying the live twenty is a
  run against the live book of record, and its result belongs in the private workspace
  ([decision](docs/decisions/2026-08-25-the-wire-ids-are-a-contract-and-the-gate-drives-the-broker.md)).
- **A queue's LABEL is authoritative; its id is only where it started.** The live registry has
  two ids whose words disagree with their labels, and the fixture reproduces the disagreement
  on purpose. **Never rename an id to agree with a label** — that breaks the cardboard, and it
  is settled in the workspace root's
  `2026-08-25-a-queues-label-is-authoritative-its-id-is-historical`.
- **A start that names no queue is refused, and the state topic says so.** That is `set: "auto"`,
  an empty `set`, and no `set` at all (`server/src/namedSet.ts`). A rotation set carrying
  `superseded_by` is still reachable by name.

**A room that goes off cancels the start on its way to it.** The house publishes
`{"target": "<device id>", "older_than_seconds": 2}` on `queuepilot/cmd/session/cancel`. It
stops a start still being prepared, in Plex or QueuePilot TV, and never what already plays. A
start younger than `older_than_seconds` stays: it was made after the room went off
([decision](docs/decisions/2026-12-27-a-room-that-goes-off-cancels-the-start-on-its-way-to-it.md)).

**A preset card is an ADDRESS**, not a form: `/tonight/go?activity=…&people=…&guests=…`. It
runs the same draw the Go button runs (`web/src/lib/tonightDraw.ts` — one function, two
callers) and replaces itself with `/result`. Two things there are rules rather than gaps:
**a card that names nobody is REFUSED** (a card cannot see who walked in, and a shelf pick is
chosen by table size, so the helpful default would pick for a table nobody stated), and
**nothing invents a filter value** — an unknown one falls back to that filter's own default,
because a card is written once and read for years
([decision](docs/decisions/2026-08-25-a-preset-card-is-an-address-and-a-card-that-names-nobody-is-refused.md)).

## Working here

- **Commit small, push often**, and never leave a dirty tree behind.
- Work in your own `git worktree` — other agents share this checkout.
- **`/config` has a LIVE WRITER, so never diff against a baseline you took earlier.** The
  production app appends to `queues.yaml` on its own — a top-up, a completion sweep, a
  `done:` flag — with nobody at a keyboard. So "copy the App-Configs files, run the app over
  the copies, diff against the originals" reports a change the app under test never made, as
  soon as the real one writes in between. It cost an hour during WP-1 and read exactly like a
  regression: a queue entry that appeared from nowhere, twice, and would not reproduce.
  **Take the baseline and the working copy from the same `cp`, in one command**, and diff the
  working copy against THAT — never against the live file, and never against a snapshot from
  earlier in the session. If the two must be taken separately, `md5sum` the live file at both
  ends and treat any difference as "start over", not as a finding.
- **`kill $SRV` does not stop a server you started with `tsx`.** `tsx` is a wrapper: it spawns
  the real `node` as a CHILD, so killing the wrapper leaves a live server holding your
  `QUEUES_PATH` / `SETS_PATH` and still watching their directory. `ci.yml` and the e2e
  harnesses use that pattern and are right to — a CI runner is thrown away after the job. A
  shared agent sandbox is not: five orphaned `server/src/index.ts` processes from four
  different worktrees were found running during WP-1, the oldest for 43 hours. Start with
  `setsid` and stop with `kill -- -$SRV` (the whole process group), and kill only your OWN —
  the rest belong to sessions that are still live.
- Screenshots go in `__screenshots__/` (gitignored, scratch). Anything meant to survive a
  merge — a PR's before/after — is committed under `docs/images/` and linked by SHA-pinned
  raw URL.

## Independent adversarial review

Before integrating any change in this repository, including an authorized direct push
to the default branch, obtain review from at least one other agent that did not author
the changes. This includes code, tests, dependencies,
configuration, CI, and documentation; scale review depth to the risk. For risky designs,
seek an early challenge as well as review of the final diff. Give the reviewer the
requirements, applicable instructions, base/head SHAs, full diff, and test evidence.
Ask it to find correctness defects, regressions, edge cases, security problems, and
missing verification; a no-findings result is valid. Reviewers inspect and report;
they do not edit, merge, or deploy.

Resolve findings with evidence, fix confirmed defects, and re-run affected checks.
Unresolved material concerns block integration. Re-review substantive changes after fixes
or rebases so the final head is covered. Record reviewer identity, reviewed SHAs,
findings (or none), resolutions, and verification on the PR; for a direct-push workflow,
use a tracked review note instead. Self-review and passing
CI do not replace independent review. If the reviewer is unavailable, retry or use
another authorized agent; report the gate instead of silently waiving it. Only an
explicit owner instruction can waive the review, with its scope recorded in the same
review evidence.
Existing required checks, merge rules, and deployment verification still apply.
