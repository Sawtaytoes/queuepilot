import type { CategoricalIndex } from "@charcuterie/tokens"
import {
  CATEGORICAL_INDEX_COUNT,
  CATEGORICAL_SEQUENCE,
} from "@charcuterie/tokens"
import type { NavRailItem } from "@charcuterie/ui"
import {
  Calendar,
  CircleAlert,
  CirclePlay,
  Library,
  ListVideo,
  Settings,
  Users,
} from "lucide-react"

import {
  ROUTE_PATHS,
  WATCH_PLAY_PATH,
} from "../lib/routePaths"

/** The app owns the destinations and glyphs. Charcuterie owns every layout they take. */
export const PRIMARY_NAVIGATION_ITEMS: readonly NavRailItem[] =
  [
    {
      href: WATCH_PLAY_PATH,
      icon: (
        <CirclePlay
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Watch/Play",
    },
    {
      href: ROUTE_PATHS.queues.replace("/*", ""),
      icon: (
        <ListVideo
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Queues",
    },
    {
      href: ROUTE_PATHS.collection,
      icon: (
        <Library
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Collection",
    },
    {
      href: ROUTE_PATHS.pending.replace("/*", ""),
      icon: (
        <CircleAlert
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Unqueued",
    },
    {
      href: ROUTE_PATHS.people,
      icon: (
        <Users
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "People",
    },
    {
      /**
       * THE CALENDAR — the second editor for the two date-based queue settings.
       *
       * Appended rather than inserted: the list's order is settled, and the four destinations
       * above it keep the positions (and therefore the categorical hues) they have had. A
       * route the owner cannot reach is not "another mechanism for maintaining it"
       * (decision `2026-09-08-a-calendar-view-is-a-second-editor-for-date-based-queue-settings`).
       */
      href: ROUTE_PATHS.calendar,
      icon: (
        <Calendar
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Calendar",
    },
    {
      /**
       * SETTINGS — the household QueuePilot TV PIN. Appended for the Calendar's reason: the
       * destinations above keep their positions and their hues.
       */
      href: ROUTE_PATHS.settings,
      icon: (
        <Settings
          aria-hidden="true"
          size={20}
          strokeWidth={2}
        />
      ),
      label: "Settings",
    },
  ]

/**
 * One hue per DESTINATION, named rather than taken by position.
 *
 * The mode landing draws the same destination twice — "Open a queue" is one of the two
 * primary actions, and Queues is also the first management link. An `ActionTiles` set
 * walks the palette from its own index 0, so the two sets would have coloured the one
 * destination two different ways and told the eye they were two places.
 *
 * Keyed by `href` because that is the identity a destination actually has here; the
 * label is prose and has already been rewritten twice.
 */
export const NAVIGATION_CATEGORICAL: Readonly<
  Record<string, CategoricalIndex>
> = Object.fromEntries(
  // `CATEGORICAL_SEQUENCE`, not `CATEGORICAL_INDEXES`. The ring is hue-ordered for the
  // swatch picker's sake, so walking it in order gives the first two destinations red
  // and orange — the two closest hues the palette has. Pinning from the ring here also
  // opted this app out of the library's own fix: `ActionTiles` walks the sequence now,
  // but a tile that names its `categorical` keeps what it was given, so the landing
  // stayed red-beside-orange after the bump to `@charcuterie/ui@4.3.0` while every
  // other app changed. The sequence holds each neighbour 105 degrees or more apart.
  //
  // Read out of the tuple rather than computed from the position. THE PALETTE IS
  // 1-BASED — `1..10`, not `0..9` — and the first draft handed `ActionTiles` a 0 for
  // the very first destination. Every lookup inside the library is a plain
  // `Record<CategoricalIndex, …>`, so a 0 is `undefined` and the tile died reading
  // `.ghost` off it, taking the whole landing to a blank page.
  //
  // Nothing reported it. `index as CategoricalIndex` is an assertion, so tsc believed
  // the claim instead of checking it, and lint has no opinion about arithmetic. Taking
  // the value out of the tuple makes the type honest and needs no cast at all.
  PRIMARY_NAVIGATION_ITEMS.map((item, position) => [
    item.href,
    CATEGORICAL_SEQUENCE[
      position % CATEGORICAL_INDEX_COUNT
    ],
  ]),
)
