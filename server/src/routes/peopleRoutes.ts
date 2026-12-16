// The PEOPLE surface — the roster, a group's membership rule, and a queue's trays.
//
// WP-3 landed people as rows and served none of them. WP-5 is what puts them on a screen, so
// this is the first route file that reads the `people` table.
//
// ── Two things it refuses, and why each one is a refusal rather than a repair ────────────
//
//   1. **A member that names nobody.** A person id or group id that is not in the store is a
//      400, not a silently dropped row. The trays send back what they were given; an id the
//      server has never heard of means the two disagree about the household, and writing the
//      rest of the list would hide that.
//   2. **A group that cannot resolve to ONE provider profile.** This is the constraint the
//      whole group model exists to protect: a queue keyed on Older Kids signs into the Older
//      Kids Plex profile no matter which of the kids turned up. A group whose accounts offer
//      two answers would sign into whichever sorted first, so it is refused at the edge with
//      both candidates named — `queuePeople.ts groupPlayProfile()`.
//
// ── Personal data ────────────────────────────────────────────────────────────────────────
//
// Code here, names in `/config/queuepilot.sqlite`. Nothing in this file spells a household
// member.
//
// ⚠️ **`/people` PROJECTS, and widening it is a deliberate act.** The stored `Person` also
// carries provider accounts, a birth year, a maximum game weight and a beginner flag. None of
// those paints a checklist or a tray, and a birth year is household data with no business
// crossing the wire to do it. Five fields go out — id, display name, roster position, the
// photo VERSION, and the bedtime — which is WP-6's rule plus the one thing a face needs and
// the one thing the people editor edits beside the name. A tray needs a NAME and
// a FACE; the face is the person's own photo when they have one and a color hashed from the
// id otherwise. The version is a hash, not the picture: the bytes are a separate,
// cacheable `GET /api/people/:id/photo` and never ride on a list read. The bedtime is a
// wall-clock `HH:MM` or null; it is shown on the TV guide anyway, so serving it adds nothing a
// screen does not already show (decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time).
import { type Context, Hono } from "hono"
import { bodyLimit } from "hono/body-limit"

import { normalizeBedtime } from "../bedtime.js"
import { errMessage } from "../errors.js"
import { slugify, storedGroups } from "../groups.js"
import {
  MAX_PHOTO_UPLOAD_BYTES,
  normalizePersonPhoto,
  PhotoRejected,
} from "../personPhoto.js"
import { syncPersonPhotos } from "../personPhotoSync.js"
import {
  type GroupMembership,
  type GroupRosterMember,
  groupPlayProfile,
  isMemberKind,
  isMemberRole,
  type MemberRole,
  membershipProblems,
  type QueueMember,
} from "../queuePeople.js"
import * as sets from "../sets.js"
import { bookOfRecord } from "../store/db/open.js"
import {
  bumpPeopleVersion,
  deletePerson,
  getPerson,
  groupMembership,
  listPeople,
  minPresentByGroup,
  rosterMembersByGroup,
  setGroupMinPresent,
  setGroupPeople,
  upsertPerson,
} from "../store/db/people.js"
import {
  deletePersonPhoto,
  deletePersonPhotoSyncTag,
  photoVersionsByPerson,
  readPersonPhoto,
  writePersonPhoto,
} from "../store/db/personPhotos.js"
import {
  bumpQueuePeopleVersion,
  membersByQueue,
  orphanQueueMembers,
  queueMembers,
  setQueueMembers,
} from "../store/db/queuePeople.js"
import { photoResponse } from "./photoResponse.js"
import { readBody } from "./readBody.js"

/**
 * The roster and every group's rule, in one call — what the Tonight checklist and the queue
 * editor's audience list is built from. Two endpoints would let the list paint a person
 * the rules no longer know about.
 *
 * `people` keeps the shape WP-6 shipped, so both screens hold one contract; WP-5 adds `groups`
 * and `orphans` beside it. `listPeople()` already answers in `position, id` order and THE ARRAY
 * ORDER IS THE CONTRACT — a roster order is somebody's decision, and re-sorting it in the
 * browser throws that away.
 *
 * Under `STORE_BACKEND=yaml` every table here is empty by design, so this answers empty lists
 * rather than failing. An empty roster is a real state on a fresh install too: the import is
 * gated and may simply not have been run.
 */
export function peopleRoutes(): Hono {
  const app = new Hono()

  app.get("/people", (context) => {
    try {
      const rosters = rosterMembersByGroup()
      const minimums = minPresentByGroup()
      const photos = photoVersionsByPerson()
      return context.json({
        // A GROUP is a saved set of people, so it rides along here rather than in a second
        // call: the trays show people and groups side by side, as one pool of cards.
        groups: storedGroups().map((group) => ({
          id: group.id,
          label: group.label,
          minPresent: minimums.get(group.id) ?? null,
          roster: rosters.get(group.id) ?? [],
        })),
        // THE PROJECTION — see the header. Five fields, and no accounts, birth year, weight
        // ceiling or beginner flag. `photoVersion` is null for somebody with no photo, which is
        // what tells a face to draw initials WITHOUT first asking for a picture that 404s.
        people: listPeople().map((person) => ({
          bedtime: person.bedtime,
          displayName: person.displayName,
          id: person.id,
          photoVersion: photos.get(person.id) ?? null,
          position: person.position,
        })),
        // Members naming somebody who is gone. Reported, never deleted — the table carries no
        // foreign key on purpose and this is the report that stands in for it.
        orphans: orphanQueueMembers(),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /** Every queue's trays at once, so the shelf list paints faces without one call per shelf. */
  app.get("/queue-people", async (context) => {
    try {
      const byQueue = membersByQueue()
      // A FILTERED queue is a view of its parent, so it is for the SAME people. It has no rows
      // of its own in `queue_people` and never will — the audience is a property of the queue,
      // not of the window onto it — so the parent's are aliased onto its id here. Without this
      // a filtered queue reads as "Anybody" and drops out of the people filter on the Queues
      // page while the queue it views stays. (`filteredQueues.ts`)
      for (const set of (await sets.getRegistry()).sets) {
        if (!set.filtered_from) continue
        const parent = byQueue.get(set.filtered_from)
        if (parent) byQueue.set(set.id, parent)
      }
      return context.json({
        queues: Object.fromEntries(byQueue),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  app.get("/sets/:id/people", (context) => {
    try {
      return context.json({
        members: queueMembers(context.req.param("id")),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * Replace one queue's trays. Body: `{members: [{kind, id, role}]}`.
   *
   * All-or-nothing, and `[]` is a legitimate body meaning "everybody back to Everyone else".
   * That is the only way the editor can express an empty audience, so it must not be confused
   * with a missing field — a body with no `members` key is a 400.
   */
  app.put("/sets/:id/people", async (context) => {
    const setId = context.req.param("id")
    try {
      const body = await readBody(context)
      if (!Array.isArray(body.members))
        return context.json(
          { error: "members[] required" },
          400,
        )

      const members = body.members.map((raw, index) =>
        toMember(raw, index),
      )
      const problems = await memberProblems(members)
      if (problems.length)
        return context.json(
          { error: problems.join("; "), problems },
          400,
        )

      const db = bookOfRecord()
      db.withTransaction(() => {
        setQueueMembers(setId, members, db)
        bumpQueuePeopleVersion(db)
      })
      return context.json({
        members: queueMembers(setId),
        ok: true,
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  /**
   * ADD a person. Body: `{displayName}`.
   *
   * Until this route the roster could only arrive through `store/migrate/people.ts` — the
   * owner-confirmed mapping file in `/config` — so adding somebody meant editing YAML on the
   * appliance and restarting the app. That is the same complaint the groups editor was built
   * to answer: *"All those configs are managed by you, not inside the app."*
   *
   * The mapping file KEEPS working and is not touched here. It owns only the rows it names
   * (`store/migrate/people.ts`: "a person in the database the file has never heard of is
   * untouched"), which is precisely what makes a hand-added person safe beside it.
   *
   * ⚠️ **The id is generated once from the name and is immutable after.** A person id is a
   * WIRE ID — `queue_people` and `group_people` both store it — so it follows `slugify`'s
   * contract, not the display name's. Renaming somebody never moves their id, which is also
   * what keeps their colour: `PersonFace` hashes the ID into a hue exactly so a rename does
   * not repaint them.
   */
  app.post("/people", async (context) => {
    try {
      const displayName = String(
        (await readBody(context)).displayName ?? "",
      ).trim()
      if (!displayName)
        return context.json(
          { error: "a person needs a name" },
          400,
        )

      const base = slugify(displayName)
      if (!base)
        return context.json(
          {
            error: `'${displayName}' has no letters or digits to make an id from`,
          },
          400,
        )

      const roster = listPeople()
      const taken = new Set(
        roster.map((person) => person.id),
      )
      // Two people may legitimately share a name, so the ID de-duplicates rather than the save
      // failing — the same answer `createGroup` gives, and for the same reason.
      let id = base
      for (let iteration = 2; taken.has(id); iteration++)
        id = `${base}-${iteration}`

      const db = bookOfRecord()
      db.withTransaction(() => {
        upsertPerson(
          {
            displayName,
            id,
            // Appended, never inserted. `listPeople()` answers in `position, id` order and
            // THAT ORDER IS THE CONTRACT the trays and the checklist paint in, so a new
            // person goes on the end rather than renumbering everybody who was already there.
            position:
              roster.reduce(
                (max, person) =>
                  Math.max(max, person.position),
                -1,
              ) + 1,
            source: "app",
          },
          db,
        )
        bumpPeopleVersion(db)
      })

      return context.json(
        { ok: true, person: projected(id) },
        201,
      )
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  /**
   * RENAME a person, or set or clear their bedtime. Body: `{displayName?, bedtime?}`, at least
   * one of the two.
   *
   * `bedtime` is `"HH:MM"` (24-hour, `8:30` is read as `08:30`) in the server's time zone, or
   * `null` to clear it. A key that is absent leaves that field alone, so a rename never clears
   * a bedtime and a bedtime never renames.
   *
   * Nothing else. The stored `Person` also carries provider accounts, a birth
   * year, a maximum game weight and a beginner flag; none of those is projected out of
   * `/people` (see the header), so a route that accepted them would be writing household data
   * this surface has deliberately never shown. Those belong to the mapping file and to the
   * board-game picker, which is where they are read.
   */
  app.patch("/people/:id", async (context) => {
    const id = context.req.param("id")
    try {
      if (!getPerson(id))
        return context.json(
          { error: `no such person '${id}'` },
          404,
        )

      const body = await readBody(context)
      const hasName = "displayName" in body
      const hasBedtime = "bedtime" in body
      if (!hasName && !hasBedtime)
        return context.json(
          { error: "displayName or bedtime required" },
          400,
        )

      const displayName = hasName
        ? String(body.displayName ?? "").trim()
        : undefined
      // Not a repair. `display_name` is NOT NULL with a `''` default, and a blank one paints a
      // nameless card with a "?" for a face — so it is refused here rather than allowed to
      // become a row nobody can identify on any screen.
      if (hasName && !displayName)
        return context.json(
          { error: "a person needs a name" },
          400,
        )

      // `null` (or an empty string, which is what a cleared form field sends) clears it. Any
      // other value must be a time of day; a value that is not one is refused, never stored
      // as "no bedtime", because that would quietly drop what the owner typed.
      let bedtime: string | null | undefined
      if (hasBedtime) {
        const raw = body.bedtime
        if (raw == null || raw === "") bedtime = null
        else {
          bedtime = normalizeBedtime(raw)
          if (bedtime == null)
            return context.json(
              {
                error: `a bedtime is a time of day such as "20:30", not ${JSON.stringify(raw)}`,
              },
              400,
            )
        }
      }

      const db = bookOfRecord()
      db.withTransaction(() => {
        upsertPerson(
          {
            id,
            ...(displayName === undefined
              ? {}
              : { displayName }),
            ...(bedtime === undefined ? {} : { bedtime }),
          },
          db,
        )
        bumpPeopleVersion(db)
      })

      return context.json({
        ok: true,
        person: projected(id),
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  /**
   * REMOVE a person, and every tray and roster that names them.
   *
   * `deletePerson()` already cascades all three tables — `person_accounts` and `group_people`
   * by foreign key, `queue_people` through its own `forgetMember` — so this is one call and
   * not a repair loop. The answer NAMES what went with them, because that is the part the
   * caller cannot see: removing somebody from the roster silently changes which queues come
   * up, and a bare `{ok: true}` would not say so.
   *
   * The un-filing is counted BEFORE the delete. Afterwards the rows are gone and the same
   * scan would answer "nothing", which is true and useless.
   */
  app.delete("/people/:id", (context) => {
    const id = context.req.param("id")
    try {
      if (!getPerson(id))
        return context.json(
          { error: `no such person '${id}'` },
          404,
        )

      const queues = [...membersByQueue()]
        .filter(([, members]) =>
          members.some(
            (member) =>
              member.kind === "person" && member.id === id,
          ),
        )
        .map(([setId]) => setId)
      const groups = [...rosterMembersByGroup()]
        .filter(([, roster]) =>
          roster.some((member) => member.personId === id),
        )
        .map(([groupId]) => groupId)

      const db = bookOfRecord()
      db.withTransaction(() => {
        deletePerson(id, db)
        bumpPeopleVersion(db)
        // `queue_people` rows went too, so the trays payload changed and every shelf and
        // landing card reading it has to be told.
        bumpQueuePeopleVersion(db)
      })

      return context.json({
        ok: true,
        unfiled: { groups, queues },
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  // ── A person's photo ────────────────────────────────────────────────────────────────── //
  //
  // decision 2026-10-22-a-person-photo-is-a-row-in-the-book-of-record. QueuePilot's OWN photo,
  // stored as a re-encoded 512 x 512 WebP in `person_photos`. Same door as the other roster
  // writes above: no route here has a guard the others lack, and none is weaker.

  /**
   * The photo's bytes. 404 when the person has none (or does not exist), so an `<img>` falls
   * back to the initials.
   *
   * CACHING. The ETag is the content hash, so a revalidation is a 304 with no body. A request
   * that names the CURRENT version in `?v=` — which is how the web builds the URL, from
   * `/api/people`'s `photoVersion` — is immutable for a year, because a new photo is a new
   * version and therefore a new URL. Anything else (the TV, a bare curl) gets `no-cache` and
   * revalidates every time, so a replaced photo is never shown stale.
   */
  app.get("/people/:id/photo", (context) => {
    try {
      const photo = readPersonPhoto(context.req.param("id"))
      if (!photo)
        return context.json({ error: "no photo" }, 404)
      return photoResponse(context, photo)
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * Set or replace a person's photo.
   *
   * Body: the image itself (`Content-Type: image/jpeg` / `image/png` / `image/webp`, or
   * `application/octet-stream`) OR `multipart/form-data` with the file in a `photo` field.
   * The TYPE is read from the bytes, never from the header (`personPhoto.ts`): JPEG, PNG and
   * WebP only, at most 15 MiB, and at most 100 MP decoded. Whatever arrives is re-encoded to a
   * center-cropped 512 x 512 WebP with every byte of metadata — EXIF, GPS — gone.
   *
   * 404 no such person · 413 too large · 415 not one of the three types · 400 unreadable.
   */
  app.put(
    "/people/:id/photo",
    bodyLimit({
      // Headroom over the image cap for multipart framing; `normalizePersonPhoto` enforces the
      // exact cap on the FILE. This limit is what stops a stream from being read without end.
      maxSize: MAX_PHOTO_UPLOAD_BYTES + 256 * 1024,
      onError: (context) =>
        context.json(
          {
            error: `a photo may be at most ${MAX_PHOTO_UPLOAD_BYTES / 1024 / 1024} MB`,
          },
          413,
        ),
    }),
    async (context) => {
      const id = context.req.param("id")
      try {
        if (!getPerson(id))
          return context.json(
            { error: `no such person '${id}'` },
            404,
          )

        const upload = await uploadedBytes(context)
        if (!upload)
          return context.json(
            {
              error:
                'a multipart upload needs the image in a "photo" field',
            },
            400,
          )

        const photo = await normalizePersonPhoto(upload)
        const db = bookOfRecord()
        db.withTransaction(() => {
          writePersonPhoto(
            {
              bytes: photo.bytes,
              height: photo.height,
              mime: photo.mime,
              personId: id,
              version: photo.version,
              width: photo.width,
            },
            db,
          )
          // Clear any external sync watermark so an upstream removal never deletes a locally
          // uploaded portrait.
          deletePersonPhotoSyncTag(id, db)
          // The roster's projection changed (`photoVersion`), so every screen reading it has
          // to hear about it — same counter a rename moves.
          bumpPeopleVersion(db)
        })

        return context.json({
          ok: true,
          photo: {
            bytes: photo.bytes.byteLength,
            height: photo.height,
            mime: photo.mime,
            url: `/api/people/${encodeURIComponent(id)}/photo?v=${photo.version}`,
            version: photo.version,
            width: photo.width,
          },
        })
      } catch (error) {
        if (error instanceof PhotoRejected)
          return context.json(
            { error: error.message },
            error.status,
          )
        return context.json(
          { error: errMessage(error) },
          400,
        )
      }
    },
  )

  /** Remove a person's photo; their face goes back to initials. Idempotent — removing a photo
   *  that is not there answers `removed: false`, not an error. */
  app.delete("/people/:id/photo", (context) => {
    const id = context.req.param("id")
    try {
      if (!getPerson(id))
        return context.json(
          { error: `no such person '${id}'` },
          404,
        )
      const db = bookOfRecord()
      let isRemoved = false
      db.withTransaction(() => {
        isRemoved = deletePersonPhoto(id, db)
        deletePersonPhotoSyncTag(id, db)
        if (isRemoved) bumpPeopleVersion(db)
      })
      return context.json({ ok: true, removed: isRemoved })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  /** Trigger an immediate pull from `QUEUEPILOT_AVATAR_BASE_URL` into `person_photos`. */
  app.post("/people/sync-photos", async (context) => {
    try {
      const summary = await syncPersonPhotos()
      if (!summary.isConfigured) {
        return context.json(
          {
            error:
              "QUEUEPILOT_AVATAR_BASE_URL is not configured",
          },
          400,
        )
      }
      return context.json({ ok: true, ...summary })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 500)
    }
  })

  /**
   * One group's membership RULE. Body: `{minPresent, roster: [{personId, role}]}`.
   *
   * `minPresent: null` clears it back to "all of them"; omitting the key leaves it alone. The
   * two are different answers and this route keeps them different.
   */
  app.put("/groups/:id/membership", async (context) => {
    const groupId = context.req.param("id")
    try {
      const body = await readBody(context)
      const known = new Set(
        storedGroups().map((group) => group.id),
      )
      if (!known.has(groupId))
        return context.json(
          { error: `no such group '${groupId}'` },
          404,
        )

      const roster: GroupRosterMember[] | null =
        Array.isArray(body.roster)
          ? body.roster.map((raw, position) => ({
              personId: String(
                (raw as { personId?: unknown })?.personId ??
                  "",
              ).trim(),
              position,
              role: roleOf(raw),
            }))
          : null

      const next: GroupMembership = {
        groupId,
        minPresent:
          "minPresent" in body
            ? body.minPresent == null
              ? null
              : Number(body.minPresent)
            : groupMembership(groupId).minPresent,
        roster: roster ?? groupMembership(groupId).roster,
      }

      const problems = membershipProblems(next)
      if (problems.length)
        return context.json(
          { error: problems.join("; "), problems },
          400,
        )

      const db = bookOfRecord()
      db.withTransaction(() => {
        if (roster) setGroupPeople(groupId, roster, db)
        // Written AFTER the roster, always: `min_present` is validated against the required
        // half, so setting the number first and the people second could commit a rule that
        // needs three people over a roster of two.
        if ("minPresent" in body)
          setGroupMinPresent(groupId, next.minPresent, db)
        bumpPeopleVersion(db)
      })

      return context.json({
        membership: groupMembership(groupId),
        ok: true,
      })
    } catch (error) {
      return context.json({ error: errMessage(error) }, 400)
    }
  })

  return app
}

/** One person in the shape `/people` projects, so a write answers with exactly what a read
 *  would have said. Widening this widens the read too; see the file header. */
function projected(id: string): {
  bedtime: string | null
  displayName: string
  id: string
  photoVersion: string | null
  position: number
} | null {
  const person = getPerson(id)
  return person
    ? {
        bedtime: person.bedtime,
        displayName: person.displayName,
        id: person.id,
        photoVersion: readPersonPhoto(id)?.version ?? null,
        position: person.position,
      }
    : null
}

/**
 * The uploaded image's bytes — the raw body, or the `photo` field of a multipart form. Null for
 * a multipart form with no file in it.
 */
async function uploadedBytes(
  context: Context,
): Promise<Uint8Array | null> {
  const type = (
    context.req.header("content-type") ?? ""
  ).toLowerCase()
  if (type.startsWith("multipart/form-data")) {
    const form = await context.req.parseBody({ all: true })
    const field = form.photo
    const file = (
      Array.isArray(field) ? field[0] : field
    ) as unknown
    if (!(file instanceof File)) return null
    return new Uint8Array(await file.arrayBuffer())
  }
  return new Uint8Array(await context.req.arrayBuffer())
}

const roleOf = (raw: unknown): MemberRole => {
  const role = (raw as { role?: unknown })?.role
  return isMemberRole(role) ? role : "required"
}

function toMember(
  raw: unknown,
  position: number,
): QueueMember {
  const value = (raw ?? {}) as {
    id?: unknown
    kind?: unknown
  }
  const kind = value.kind
  return {
    id: String(value.id ?? "").trim(),
    kind: isMemberKind(kind) ? kind : "person",
    position,
    role: roleOf(raw),
  }
}

/**
 * Everything wrong with a proposed member list, in the order found.
 *
 * The whole list rather than the first one, because the editor shows a person all of it at
 * once and an API that reports one problem per save makes fixing two mistakes two round trips.
 * Same shape `membershipProblems()` returns and `validateMapping()` returns.
 */
async function memberProblems(
  members: readonly QueueMember[],
): Promise<string[]> {
  const problems: string[] = []
  const peopleIds = new Set(
    listPeople().map((person) => person.id),
  )
  const groups = new Map(
    storedGroups().map((group) => [group.id, group]),
  )
  const roster = new Map(
    listPeople().map((person) => [person.id, person]),
  )
  const rosters = rosterMembersByGroup()

  // Which provider kinds a group has to be unambiguous FOR. Only the kinds actually in play,
  // so a group with two Kavita accounts does not block a Plex queue that never asks.
  let kinds: string[] = []
  try {
    const registry = await sets.getRegistry()
    kinds = [
      ...new Set(
        registry.sets
          .map((set) => set.provider_kind)
          .filter(Boolean),
      ),
    ]
  } catch {
    // The registry is unreadable — Plex down, a bad file. Refusing the save would make a
    // people edit depend on a provider being up, which it does not.
    kinds = []
  }

  const seen = new Set<string>()
  for (const member of members) {
    const where = `${member.kind} '${member.id}'`
    if (!member.id) {
      problems.push("a member has no id")
      continue
    }
    const key = `${member.kind}:${member.id}`
    if (seen.has(key))
      problems.push(`${where} is listed twice`)
    seen.add(key)

    if (member.kind === "person") {
      if (!peopleIds.has(member.id))
        problems.push(`${where}: no such person`)
      continue
    }

    const group = groups.get(member.id)
    if (!group) {
      problems.push(`${where}: no such group`)
      continue
    }

    // THE CONSTRAINT. A group on a queue must name exactly one account per provider kind, or
    // `requires_profile` has nothing deterministic to sign in as.
    const people = (rosters.get(group.id) ?? [])
      .map((entry) => roster.get(entry.personId))
      .filter(
        (person): person is NonNullable<typeof person> =>
          person != null,
      )
    for (const kind of kinds) {
      const profile = groupPlayProfile(
        kind,
        group.accounts,
        people,
      )
      if (profile.status === "ambiguous") {
        problems.push(
          `${where}: it offers ${profile.accounts.length} ${kind} profiles (${profile.accounts.join(", ")}) — ` +
            `a queue signs in as exactly one, so name it on the group`,
        )
      }
    }
  }

  return problems
}
